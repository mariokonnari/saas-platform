import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { AuditErasureError, eraseInviteeSnapshots } from "../src/audit-erasure.js";
import { withOrganization, withUser, type Database } from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { address, invitationKit } from "./support/invitation-kit.js";
import { runOps } from "./support/ops-cli.js";
import { openDatabase } from "./support/seed.js";

// Erasure by address (ADR 0014 D8; ADR 0010's erasure path; register rows 1 and 30; orgs-and-invites stop 4b): an invitee who never had an
// account has audit snapshots with NO user id, holding the address the writer copied from the invitation row. `eraseInviteeSnapshots`
// and `ops erasure --email-stdin` find them by address and delete them one organization at a time, as the REAL erasure role. Rows that
// name a user (an actor, or an invitee who later joined: its own snapshots carry a user id) and rows of other addresses stay. The address
// is read from standard input only and appears in no output.

const SLOW = { timeout: 180_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let kit: ReturnType<typeof invitationKit>;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 3);
  database = opened.database;
  closeDatabase = opened.close;
  kit = invitationKit(owner, () => database);
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

/** The target snapshots holding this address, by organization: [organizationId, with a user id?]. */
const snapshots = async (email: string) =>
  (
    await owner.query<{ organization_id: string; has_user: boolean }>(
      `SELECT organization_id::text, subject_user_id IS NOT NULL AS has_user FROM audit.audit_subjects
        WHERE lower(email) = lower($1) ORDER BY organization_id, has_user`,
      [email],
    )
  ).rows.map((row) => [row.organization_id, row.has_user]);

describe("eraseInviteeSnapshots, the real erasure role", () => {
  it(
    "deletes the address's no-user-id snapshots in every organization, one organization at a time; another address's and user-linked rows stay",
    SLOW,
    async () => {
      const a = await kit.team();
      const b = await kit.team();
      const email = address("erase-me");
      const kept = address("keep-me");
      // invite.created and invite.revoked in A (two snapshots), invite.created in B, all for `email`; one for `kept` in A.
      const inA = await kit.pending(a.owner, email);
      await withOrganization(database, a.owner, (scope) => scope.invitations.revoke(inA.id, AUDIT));
      await kit.pending(b.owner, email.toUpperCase());
      await kit.pending(a.owner, kept);
      // The same address as a verified user who joins C: its acceptance snapshot of the invitation has no user id; its actor row does.
      const c = await kit.team();
      const inC = await kit.pending(c.owner, address("joined"));
      const { rows } = await owner.query<{ id: string }>(
        "INSERT INTO users (email, name, email_verified_at) VALUES ($1, 'Joined', now()) RETURNING id",
        [inC.email],
      );
      expect(
        (await withUser(database, rows[0]!.id, (s) => s.invitations.accept(inC.hash, AUDIT))).ok,
      ).toBe(true);

      const statements: string[] = [];
      const report = await eraseInviteeSnapshots({
        connectionString: clone.url.erasure,
        email: `  ${email}  `,
        onStatement: (text) => statements.push(text),
      });
      expect(report.organizations).toBe(2);
      expect(report.deletedRows).toBe(3);
      expect([...report.deletedPerOrganization].sort()).toEqual([1, 2]);
      expect(await snapshots(email)).toEqual([]);
      expect(await snapshots(kept)).toEqual([[a.organizationId, false]]);
      // The joined invitee's user-linked actor rows are untouched by an address erasure of another address, and its own address is kept.
      expect((await snapshots(inC.email)).length).toBeGreaterThan(0);
      // One organization per transaction: a DELETE per organization, each between its own BEGIN and COMMIT, after a read-only lookup.
      const deletes = statements.filter((text) => text.startsWith("DELETE"));
      expect(deletes).toHaveLength(2);
      for (const text of deletes)
        expect(text).toContain("organization_id = $1::uuid AND subject_user_id IS NULL");
      expect(statements.filter((text) => text === "BEGIN READ ONLY")).toHaveLength(1);
      expect(statements.filter((text) => text === "BEGIN")).toHaveLength(2);
      // No statement text holds the address: it is a bound parameter.
      expect(statements.join("\n")).not.toContain(email);
    },
  );

  it("never touches a row that names a user, even at the same address", SLOW, async () => {
    const t = await kit.team();
    // The address of a member: their actor snapshots carry a user id and the address. An address erasure must leave them.
    const email = t.adminUser.email;
    await kit.pending(t.admin, address("someone"));
    const before = await snapshots(email);
    expect(before.some(([, hasUser]) => hasUser === true)).toBe(true);
    const report = await eraseInviteeSnapshots({ connectionString: clone.url.erasure, email });
    expect(report.deletedRows).toBe(0);
    expect(await snapshots(email)).toEqual(before);
  });

  it(
    "refuses a malformed address before connecting, and a role that is not the erasure role",
    SLOW,
    async () => {
      await expect(
        eraseInviteeSnapshots({ connectionString: clone.url.erasure, email: "a b@example.test" }),
      ).rejects.toBeInstanceOf(AuditErasureError);
      await expect(
        eraseInviteeSnapshots({ connectionString: clone.url.migration, email: address() }),
      ).rejects.toThrow(/must use the user saas_erasure/);
    },
  );
});

describe("ops erasure --email-stdin, the real command as a child process", () => {
  it(
    "reads the address from standard input, erases, prints counts only; a second run reports 0; the address as an argument is refused (64) and changes nothing",
    SLOW,
    async () => {
      const t = await kit.team();
      const email = address("stdin");
      await kit.pending(t.owner, email);
      expect(await snapshots(email)).toEqual([[t.organizationId, false]]);

      const onArgv = await runOps(["erasure", "--email-stdin", email], {
        ERASURE_DATABASE_URL: clone.url.erasure,
      });
      expect(onArgv.code).toBe(64);
      expect(await snapshots(email)).toEqual([[t.organizationId, false]]);

      const first = await runOps(
        ["erasure", "--email-stdin"],
        { ERASURE_DATABASE_URL: clone.url.erasure },
        120_000,
        `${email}\n`,
      );
      expect(first.stderr).toBe("");
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(
        "deleted 1 audit_subjects row(s) of this invitee (no user id) in 1 organization(s) (1).",
      );
      expect(await snapshots(email)).toEqual([]);
      const second = await runOps(
        ["erasure", "--email-stdin"],
        { ERASURE_DATABASE_URL: clone.url.erasure },
        120_000,
        email,
      );
      expect(second.code).toBe(0);
      expect(second.stdout).toContain(
        "deleted 0 audit_subjects row(s) of this invitee (no user id) in 0 organization(s).",
      );
      for (const output of [onArgv, first, second]) {
        expect(output.stdout + output.stderr).not.toContain(email);
      }
    },
  );
});
