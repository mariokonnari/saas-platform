import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type InvitationCreate,
  type VerifiedContext,
} from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { startEmailWorker, tokenFrom, type EmailWorker } from "./support/email-worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { waitingLocks } from "./support/locks.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { waitFor } from "./support/worker-kit.js";

// The invitation email, the first tenant job, through the REAL handler under the REAL job layer (the email worker child process of
// auth stop 5a, built from apps/worker: the same createHandlers and createJobWorker as main.ts, with the memory mailer). ADR 0014;
// orgs-and-invites stop 4a; the owner's choice B (the job's transaction closes before the send).
//
// Every secret-like value is made at run time (CLAUDE.md rule 15): the addresses, the organization's name and the inviter's name are
// random, and each is looked for in the worker's whole log and in every invitation.send job row.
//
// Worker sessions: the scenarios that need a job to run AFTER something happened to its invitation (the inviter removed, a revoke, a
// forced lock) queue the job while no worker runs, then start one; the worker is stopped between them.

const SLOW = { timeout: 180_000 };
const BASE = "http://127.0.0.1:5173";
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let worker: EmailWorker | undefined;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 2);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await worker?.stop();
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const unique = (label: string) => `${label}${randomBytes(9).toString("hex")}`;
const address = () => `${unique("invitee")}@example.test`;
const sha256 = (text: string) => createHash("sha256").update(text).digest();

/** A fresh organization with a random name, an owner and an admin with random names. */
async function team() {
  const name = unique("Org ");
  const organizationId = (await newOrganization(owner, name)).id;
  const people = {
    owner: await newUser(owner, unique("Owner ")),
    admin: await newUser(owner, unique("Admin ")),
  };
  await addMember(owner, organizationId, people.owner.id, "owner");
  await addMember(owner, organizationId, people.admin.id, "admin");
  const ctx = {
    owner: (await verifyMembership(database, people.owner.id, organizationId))!,
    admin: (await verifyMembership(database, people.admin.id, organizationId))!,
  };
  return { organizationId, name, people, ctx };
}

async function invite(
  context: VerifiedContext,
  email: string,
  role: "member" | "viewer" = "member",
) {
  const result = await withOrganization(database, context, (scope) =>
    scope.invitations.create({ email, role }, AUDIT),
  );
  if (!result.ok) throw new Error(`create refused: ${result.reason}`);
  return (result as Extract<InvitationCreate, { ok: true }>).invitation.id;
}
const revoke = (context: VerifiedContext, id: string) =>
  withOrganization(database, context, (scope) => scope.invitations.revoke(id, AUDIT));

const hashOf = async (id: string) =>
  (
    await owner.query<{ h: Buffer | null }>(
      "SELECT token_hash AS h FROM invitations WHERE id = $1",
      [id],
    )
  ).rows[0]?.h ?? null;
const jobStates = async (organizationId: string) =>
  (
    await owner.query<{ state: string }>(
      "SELECT state FROM pgboss.job WHERE name = 'invitation.send' AND data->>'organizationId' = $1",
      [organizationId],
    )
  ).rows.map((row) => row.state);
const allJobText = async () =>
  (
    await owner.query<{ t: string }>(
      "SELECT coalesce(string_agg(data::text || ' ' || coalesce(output::text, ''), ' '), '') AS t FROM pgboss.job WHERE name LIKE 'invitation.send%'",
    )
  ).rows[0]!.t;
const mailsTo = (email: string) => worker!.mails().filter((mail) => mail.to === email);

async function startWorker() {
  worker = await startEmailWorker(clones, clone, BASE);
}
async function stopWorker() {
  await worker?.stop();
  worker = undefined;
}

describe("the invitation email, with a worker running", () => {
  beforeAll(startWorker, SLOW.timeout);
  afterAll(stopWorker, SLOW.timeout);

  it(
    "one email to the invited address, with /invitations/accept#token=..., whose SHA-256 is what the row holds; nothing secret in any log line or job row",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const id = await invite(t.ctx.admin, email);
      const mail = await worker!.waitForMail(email);
      expect(mail.subject).toBe("You have been invited to a workspace");
      const link = /https?:\/\/\S+/.exec(mail.text)![0];
      expect(link.startsWith(`${BASE}/invitations/accept#token=`)).toBe(true);
      expect(new URL(link).search).toBe("");
      const token = tokenFrom(mail)!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(mail.text).toContain(t.name);
      // The email names no role (the worker reads none; the invitation page of stop 4b shows it).
      expect(mail.text).not.toMatch(/\bas (admin|member|viewer)\b/);
      // Only the hash is stored: the row holds SHA-256(token), never the token.
      await waitFor(async () => (await hashOf(id)) !== null, "the hash to be stored");
      expect((await hashOf(id))!.equals(sha256(token))).toBe(true);
      await waitFor(
        async () => (await jobStates(t.organizationId)).includes("completed"),
        "the job to complete",
      );
      // The worker's log and the job rows hold ids only.
      const logs = worker!.logs();
      expect(logs).toContain("invitation email sent");
      for (const value of [token, email, t.name, t.people.admin.name, t.people.admin.email, link]) {
        expect(logs).not.toContain(value);
        expect(await allJobText()).not.toContain(value);
      }
      expect(mailsTo(email)).toHaveLength(1);
    },
  );

  it(
    "a retry makes a new token and replaces the hash: only the newest link works",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      await worker!.failNext("after-send"); // the first message arrives, then the job fails and is retried
      const id = await invite(t.ctx.owner, email);
      const first = await worker!.waitForMail(email, 1);
      // The retry comes after the queue's delay: 30 s with backoff, so the first retry is due in 30 to 60 s (pg-boss's formula, the
      // gaps the clock tests of jobs-worker-clock pin for the same policy). waitForMail gives up at 30 s, so wait for the policy.
      await waitFor(() => mailsTo(email).length >= 2, "the retried email", 120_000);
      const second = mailsTo(email)[1]!;
      const [one, two] = [tokenFrom(first)!, tokenFrom(second)!];
      expect(one).not.toBe(two);
      await waitFor(
        async () => (await hashOf(id))?.equals(sha256(two)) === true,
        "the hash of the second token",
      );
      expect((await hashOf(id))!.equals(sha256(one))).toBe(false);
    },
  );
});

describe("nothing is sent when the invitation or the inviter changed before the job ran", () => {
  it(
    "D15 (inviter removed; inviter demoted below invitation:create), revoked, expired: no email, each job completed; control: a normal one is sent",
    SLOW,
    async () => {
      await stopWorker();
      const removed = await team();
      const demoted = await team();
      const revokedTeam = await team();
      const expiredTeam = await team();
      const control = await team();
      const addresses = {
        removed: address(),
        demoted: address(),
        revoked: address(),
        expired: address(),
        control: address(),
      };
      await invite(removed.ctx.admin, addresses.removed);
      await invite(demoted.ctx.admin, addresses.demoted);
      const revokedId = await invite(revokedTeam.ctx.admin, addresses.revoked);
      const expiredId = await invite(expiredTeam.ctx.admin, addresses.expired);
      await invite(control.ctx.admin, addresses.control);

      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        removed.organizationId,
        removed.people.admin.id,
      ]);
      await owner.query(
        "UPDATE memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
        [demoted.organizationId, demoted.people.admin.id],
      );
      expect(await revoke(revokedTeam.ctx.owner, revokedId)).toEqual({ ok: true });
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
        [expiredId],
      );

      await startWorker();
      await worker!.waitForMail(addresses.control);
      for (const t of [removed, demoted, revokedTeam, expiredTeam]) {
        await waitFor(
          async () => (await jobStates(t.organizationId)).join() === "completed",
          "the job to complete",
        );
      }
      for (const key of ["removed", "demoted", "revoked", "expired"] as const) {
        expect(mailsTo(addresses[key]), key).toEqual([]);
      }
      const logs = worker!.logs();
      expect(logs.match(/inviter may no longer invite, nothing sent/g)).toHaveLength(2);
      expect(logs.match(/invitation no longer pending, nothing sent/g)).toHaveLength(2);
      // The removed and the demoted inviter's invitations stay "Not sent" (D15): no hash was stored.
      const notSent = await owner.query(
        "SELECT count(*)::int AS n FROM invitations WHERE organization_id = ANY($1) AND token_hash IS NULL",
        [[removed.organizationId, demoted.organizationId]],
      );
      expect(notSent.rows[0].n).toBe(2);
      await stopWorker();
    },
  );
});

describe("the job against a revoke, forced on the invitation row, through the real worker", () => {
  it(
    "revoke first: no email; job first: the email is sent (choice B) and its link is dead, because the row and its hash are gone",
    SLOW,
    async () => {
      await stopWorker();
      const t = await team();
      const revokeFirst = address();
      const jobFirst = address();
      const r1 = await invite(t.ctx.admin, revokeFirst);
      const r2 = await invite(t.ctx.admin, jobFirst);
      const giveHolder = clones.reserve(1, "the lock holder");
      const holder = await clone.connect("migration");
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM invitations WHERE id = ANY($1) FOR UPDATE", [[r1, r2]]);
        const revoke1 = revoke(t.ctx.owner, r1); // waits on r1 before any job
        await waitFor(async () => (await waitingLocks(owner)) >= 1, "the first revoke to wait");
        await startWorker();
        // Both jobs (concurrency 2) are now waiting too: r1's behind the revoke, r2's first in line.
        await waitFor(async () => (await waitingLocks(owner)) >= 3, "both jobs to wait");
        const revoke2 = revoke(t.ctx.owner, r2); // waits on r2 behind its job
        await waitFor(async () => (await waitingLocks(owner)) >= 4, "the second revoke to wait");
        await holder.query("COMMIT");
        expect(await revoke1).toEqual({ ok: true });
        expect(await revoke2).toEqual({ ok: true });
      } finally {
        await holder.end();
        giveHolder();
      }
      const sent = await worker!.waitForMail(jobFirst);
      await waitFor(
        async () => (await jobStates(t.organizationId)).join() === "completed,completed",
        "both jobs to complete",
      );
      expect(mailsTo(revokeFirst)).toEqual([]);
      // The email that went out carries a token whose hash no row holds any more: it opens the one 400.
      const dead = sha256(tokenFrom(sent)!);
      const holders = await owner.query("SELECT 1 FROM invitations WHERE token_hash = $1", [dead]);
      expect(holders.rowCount).toBe(0);
      expect(await hashOf(r2)).toBeNull();
      expect(worker!.logs()).toContain("invitation no longer pending, nothing sent");
    },
  );
});
