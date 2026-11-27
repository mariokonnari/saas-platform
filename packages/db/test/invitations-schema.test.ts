import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The invitations table (orgs-and-invites stop 2; ADR 0014; migrations 0006 and 0007), written as the attacker would try it.
// Every constraint and every grant: the refusal with the SQLSTATE the migration promises and the constraint it names, the
// whole table read back unchanged afterwards ("no row changed"), and a control (the same statement in an allowed form, or as
// the table owner, the migration role), which shows that the protection is that constraint or that grant and nothing else.
// As each role: RUNTIME (the application), ERASURE (which must reach nothing here) and MIGRATION (the owner, the control).
// Time is the database's: nothing fakes a clock. Addresses, ids and digests are made at run time (CLAUDE.md rule 15).

const SLOW = { timeout: 300_000 };
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const FOREIGN_KEY_VIOLATION = "23503";

const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let runtime: pg.Client;
let erasure: pg.Client;
let orgA: string;
let orgB: string;
let inviterA: string;
let inviterB: string;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  runtime = await clone.connect("runtime");
  erasure = await clone.connect("erasure");
  orgA = await newOrganization();
  orgB = await newOrganization();
  inviterA = await newUser();
  inviterB = await newUser();
}, SLOW.timeout);
afterAll(async () => {
  await erasure?.end();
  await runtime?.end();
  await owner?.end();
  await clones.finish();
}, 120_000);

const address = () => `invitee-${randomUUID().slice(0, 12)}@example.com`;
const digest = (bytes = 32) =>
  createHash("sha256").update(randomBytes(16)).digest().subarray(0, bytes);
const longDigest = () => Buffer.concat([digest(), randomBytes(1)]);

async function newOrganization(): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
    [`Org ${randomUUID().slice(0, 8)}`],
  );
  return rows[0]!.id;
}
async function newUser(): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'An inviter') RETURNING id",
    [`inviter-${randomUUID().slice(0, 12)}@example.com`],
  );
  return rows[0]!.id;
}

/** Inserts an invitation as the RUNTIME role, with the four columns it is granted. Returns its id. */
async function invite(
  organizationId = orgA,
  email = address(),
  role = "member",
  invitedBy = organizationId === orgB ? inviterB : inviterA,
): Promise<string> {
  const { rows } = await runtime.query<{ id: string }>(
    "INSERT INTO invitations (organization_id, email, role, invited_by_user_id) VALUES ($1, $2, $3, $4) RETURNING id",
    [organizationId, email, role, invitedBy],
  );
  return rows[0]!.id;
}

/** The whole table as the owner sees it, as text, in a fixed order: equal before and after a refusal means no row changed. */
async function everyRow(): Promise<string> {
  const { rows } = await owner.query(
    `SELECT id, organization_id, email, role, encode(token_hash, 'hex') AS token_hash, invited_by_user_id,
            created_at::text, expires_at::text
       FROM invitations ORDER BY id`,
  );
  return JSON.stringify(rows);
}

/** Runs a statement that must be refused: returns the failure, and checks that no row of the table changed. */
async function refusedUnchanged(run: () => Promise<unknown>) {
  const before = await everyRow();
  const failure = await refused(run);
  expect(await everyRow()).toBe(before);
  return failure;
}

describe(
  "the columns a new invitation is given, and the ones it is not (migration 0007)",
  SLOW,
  () => {
    it("the runtime role inserts the four granted columns; id, created_at and expires_at come from their defaults, token_hash is NULL", async () => {
      const id = await invite();
      const { rows } = await owner.query(
        `SELECT token_hash, (expires_at - created_at) = interval '7 days' AS seven_days, created_at <= now() AS by_now
         FROM invitations WHERE id = $1`,
        [id],
      );
      expect(rows[0]).toEqual({ token_hash: null, seven_days: true, by_now: true });
    });

    it.each([
      ["expires_at", "now() + interval '1 year'"],
      ["created_at", "now() - interval '1 year'"],
      ["id", "gen_random_uuid()"],
      ["token_hash", "decode(repeat('ab', 32), 'hex')"],
    ])("the runtime role cannot choose %s: 42501, no row changed", async (column, value) => {
      const failure = await refusedUnchanged(() =>
        runtime.query(
          `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, ${column})
           VALUES ($1, $2, 'member', $3, ${value})`,
          [orgA, address(), inviterA],
        ),
      );
      expect(failure.code).toBe(PERMISSION_DENIED);
    });

    it("control: the owner CAN choose an expiry, so the refusal above is the grant, and the expiry CHECK still holds for the owner", async () => {
      const { rowCount } = await owner.query(
        `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at)
       VALUES ($1, $2, 'member', $3, now() + interval '1 day')`,
        [orgA, address(), inviterA],
      );
      expect(rowCount).toBe(1);
      const failure = await refusedUnchanged(() =>
        owner.query(
          `INSERT INTO invitations (organization_id, email, role, invited_by_user_id, expires_at)
         VALUES ($1, $2, 'member', $3, now() - interval '1 second')`,
          [orgA, address(), inviterA],
        ),
      );
      expect(failure.code).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("invitations_expires_after_created_check");
    });
  },
);

describe(
  "the email CHECK, as users.email (no whitespace or control character, 3 to 254)",
  SLOW,
  () => {
    const local = () => randomUUID().slice(0, 8);
    it.each([
      ["a space", () => `${local()} x@example.com`],
      ["a newline (header injection)", () => `${local()}@example.com\nBcc: x@example.com`],
      ["a tab", () => `${local()}\t@example.com`],
      ["a control character", () => `${local()}\u0007@example.com`],
      ["too short", () => "a@"],
      ["too long (255)", () => `${"a".repeat(243)}@example.com`],
    ])("%s is refused: 23514 invitations_email_check, no row changed", async (_case, make) => {
      const failure = await refusedUnchanged(() => invite(orgA, make()));
      expect(failure.code).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("invitations_email_check");
    });

    it("control: 3 and 254 characters are accepted", async () => {
      await expect(invite(orgA, `${"a".repeat(242)}@example.com`)).resolves.toBeTruthy();
      await expect(invite(orgA, "a@b")).resolves.toBeTruthy();
    });
  },
);

describe("one live invitation per organization and address, without regard to case", SLOW, () => {
  it("the same address twice in one organization, in another case, is refused: 23505, no row changed", async () => {
    const email = address();
    await invite(orgA, email);
    const failure = await refusedUnchanged(() => invite(orgA, email.toUpperCase()));
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("invitations_organization_id_email_lower_unique");
  });

  it("control: the same address in another organization is accepted", async () => {
    const email = address();
    await invite(orgA, email);
    await expect(invite(orgB, email)).resolves.toBeTruthy();
  });
});

describe("the role CHECK: every role but the owner (ADR 0014 D4)", SLOW, () => {
  it.each(["owner", "superuser", "Admin", ""])(
    "the role %j is refused: 23514 invitations_role_check, no row changed",
    async (role) => {
      const failure = await refusedUnchanged(() => invite(orgA, address(), role));
      expect(failure.code).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("invitations_role_check");
    },
  );

  it.each(["admin", "member", "viewer"])("control: %s is accepted", async (role) => {
    await expect(invite(orgA, address(), role)).resolves.toBeTruthy();
  });

  it("control: owner IS a role a membership may have, so the refusal is this CHECK and not the role list", async () => {
    const userId = await newUser();
    const { rowCount } = await owner.query(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')",
      [orgA, userId],
    );
    expect(rowCount).toBe(1);
  });
});

describe("the token hash: 32 bytes, unique, set only by UPDATE", SLOW, () => {
  it.each([
    ["31 bytes", () => digest(31)],
    ["33 bytes", () => longDigest()],
  ])("%s is refused: 23514 invitations_token_hash_check, no row changed", async (_case, make) => {
    const id = await invite();
    const failure = await refusedUnchanged(() =>
      runtime.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [id, make()]),
    );
    expect(failure.code).toBe(CHECK_VIOLATION);
    expect(failure.message).toContain("invitations_token_hash_check");
  });

  it("one hash on two invitations is refused: 23505 invitations_token_hash_unique, no row changed", async () => {
    const hash = digest();
    const first = await invite();
    const second = await invite();
    await runtime.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [first, hash]);
    const failure = await refusedUnchanged(() =>
      runtime.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [second, hash]),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("invitations_token_hash_unique");
  });

  it("control: a 32-byte digest is accepted, and a retry replaces it (the column UPDATE of migration 0007)", async () => {
    const id = await invite();
    const first = digest();
    const second = digest();
    await runtime.query("UPDATE invitations SET token_hash = $2 WHERE id = $1", [id, first]);
    const { rowCount } = await runtime.query(
      "UPDATE invitations SET token_hash = $2 WHERE id = $1",
      [id, second],
    );
    expect(rowCount).toBe(1);
    const { rows } = await owner.query<{ token_hash: Buffer }>(
      "SELECT token_hash FROM invitations WHERE id = $1",
      [id],
    );
    expect(rows[0]!.token_hash.equals(second)).toBe(true);
  });
});

describe("the foreign keys and the composite key", SLOW, () => {
  it("an organization that does not exist is refused: 23503, no row changed", async () => {
    const failure = await refusedUnchanged(() =>
      invite(randomUUID(), address(), "member", inviterA),
    );
    expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(failure.message).toContain("invitations_organization_id_organizations_id_fk");
  });

  it("an inviter who does not exist is refused: 23503, no row changed", async () => {
    const failure = await refusedUnchanged(() => invite(orgA, address(), "member", randomUUID()));
    expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(failure.message).toContain("invitations_invited_by_user_id_users_id_fk");
  });

  it("the composite key: a child pointing at (organization A, an invitation of B) is refused, and at A's own is accepted", async () => {
    await owner.query(
      `CREATE TABLE scratch_invitation_child (
         organization_id uuid NOT NULL,
         invitation_id uuid NOT NULL,
         FOREIGN KEY (organization_id, invitation_id) REFERENCES invitations (organization_id, id))`,
    );
    try {
      const ofB = await invite(orgB);
      const ofA = await invite(orgA);
      const failure = await refused(() =>
        owner.query("INSERT INTO scratch_invitation_child VALUES ($1, $2)", [orgA, ofB]),
      );
      expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
      const { rowCount } = await owner.query(
        "INSERT INTO scratch_invitation_child VALUES ($1, $2)",
        [orgA, ofA],
      );
      expect(rowCount).toBe(1);
    } finally {
      await owner.query("DROP TABLE scratch_invitation_child");
    }
  });
});

describe(
  "what the runtime role may change, and the erasure role may do: nothing but the token hash, and nothing",
  SLOW,
  () => {
    it.each([
      ["organization_id", () => orgB],
      ["email", () => address()],
      ["role", () => "admin"],
      ["invited_by_user_id", () => inviterB],
      ["expires_at", () => new Date(Date.now() + 86_400_000 * 365).toISOString()],
      ["created_at", () => new Date(0).toISOString()],
    ])("the runtime role cannot UPDATE %s: 42501, no row changed", async (column, value) => {
      const id = await invite();
      const failure = await refusedUnchanged(() =>
        runtime.query(`UPDATE invitations SET ${column} = $2 WHERE id = $1`, [id, value()]),
      );
      expect(failure.code).toBe(PERMISSION_DENIED);
    });

    it("control: the runtime role can read and delete an invitation (accept and revoke delete it, D9)", async () => {
      const id = await invite();
      expect((await runtime.query("SELECT id FROM invitations WHERE id = $1", [id])).rowCount).toBe(
        1,
      );
      expect((await runtime.query("DELETE FROM invitations WHERE id = $1", [id])).rowCount).toBe(1);
      expect((await owner.query("SELECT id FROM invitations WHERE id = $1", [id])).rowCount).toBe(
        0,
      );
    });

    it("the runtime role cannot TRUNCATE the table: 42501, no row changed", async () => {
      await invite();
      const failure = await refusedUnchanged(() => runtime.query("TRUNCATE invitations"));
      expect(failure.code).toBe(PERMISSION_DENIED);
    });

    it.each([
      ["SELECT", () => erasure.query("SELECT id FROM public.invitations")],
      [
        "INSERT",
        () =>
          erasure.query(
            "INSERT INTO public.invitations (organization_id, email, role, invited_by_user_id) VALUES ($1, $2, 'member', $3)",
            [orgA, address(), inviterA],
          ),
      ],
      ["UPDATE", () => erasure.query("UPDATE public.invitations SET token_hash = NULL")],
      ["DELETE", () => erasure.query("DELETE FROM public.invitations")],
    ])("the erasure role cannot %s: 42501, no row changed", async (_verb, run) => {
      await invite();
      const failure = await refusedUnchanged(run);
      expect(failure.code).toBe(PERMISSION_DENIED);
    });
  },
);

describe("the index on memberships (user_id) of migration 0006", SLOW, () => {
  it("exists, is a plain btree on user_id alone, and is not partial", async () => {
    const { rows } = await owner.query(
      `SELECT pg_get_indexdef(i.indexrelid) AS def, i.indpred IS NULL AS whole
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'memberships_user_id_idx'`,
    );
    expect(rows).toEqual([
      {
        def: "CREATE INDEX memberships_user_id_idx ON public.memberships USING btree (user_id)",
        whole: true,
      },
    ]);
  });
});
