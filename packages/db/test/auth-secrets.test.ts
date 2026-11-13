import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import { authError, csrf, digest, everythingAbout, phc, spellings } from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// What no auth repository may ever do (auth step, stop 1b): hold a raw secret, put a value in an error, read the process
// clock. Each is shown on the real tables and the real source files, with a control.

const SLOW = { timeout: 120_000 };
const here = path.dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(path.join(here, "..", "src", file), "utf8");

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 4);
  database = app.database;
}, SLOW.timeout);
afterAll(async () => {
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

describe(
  "the database never holds a raw token (read as the MIGRATION role, every table, every column)",
  SLOW,
  () => {
    it("after a whole life of a session, a verification token, a reset token, a counter and a credential, no raw value is in any auth table", async () => {
      const user = await newUser(owner);
      // The raw values exist only in this test, standing in for what packages/core will generate and email: a session cookie
      // value, two emailed tokens, an IP address and an email address. The repositories are given their SHA-256 digests only.
      const rawCookie = randomBytes(32).toString("base64url");
      const rawVerify = randomBytes(32).toString("base64url");
      const rawReset = randomBytes(32).toString("base64url");
      const rawIp = `203.0.113.${1 + Math.floor(Math.random() * 200)}`;
      const rawEmail = `victim-${randomUUID().slice(0, 8)}@example.com`;
      const sha = (value: string) => createHash("sha256").update(value).digest();
      const token = csrf();
      const hash = phc();

      await withUnscoped(database, async (scope) => {
        await scope.sessions.create({
          idHash: sha(rawCookie),
          userId: user.id,
          csrfToken: token,
          idleSeconds: 3600,
          absoluteSeconds: 7200,
        });
        await scope.authTokens.issue({
          userId: user.id,
          purpose: "email_verification",
          tokenHash: sha(rawVerify),
          ttlSeconds: 3600,
        });
        await scope.authTokens.issue({
          userId: user.id,
          purpose: "password_reset",
          tokenHash: sha(rawReset),
          ttlSeconds: 3600,
        });
        await scope.rateLimits.hit({
          bucket: "login-ip",
          keyHash: sha(rawIp),
          windowSeconds: 3600,
        });
        await scope.rateLimits.hit({
          bucket: "login-account",
          keyHash: sha(rawEmail),
          windowSeconds: 3600,
        });
        await scope.credentials.set(user.id, hash);
      });

      // Every row of the four tables, as text, read without the layer.
      const dump: string[] = [];
      for (const table of ["sessions", "auth_tokens", "rate_limits", "user_credentials"]) {
        const { rows } = await owner.query<{ row: string }>(
          `SELECT t::text AS row FROM ${table} t`,
        );
        dump.push(...rows.map((r) => r.row));
      }
      const everything = dump.join("\n");
      // The control: what SHOULD be there is there (the digests, the CSRF token by design, the password hash).
      for (const expected of [
        sha(rawCookie),
        sha(rawVerify),
        sha(rawReset),
        sha(rawIp),
        sha(rawEmail),
      ]) {
        expect(everything, "the digest is stored").toContain(`\\\\x${expected.toString("hex")}`);
      }
      expect(everything).toContain(token);
      expect(everything).toContain(hash);
      // And what must NOT be there, in every spelling: the raw cookie, both raw tokens, the raw IP and the raw email.
      for (const raw of [rawCookie, rawVerify, rawReset, rawIp, rawEmail]) {
        for (const spelling of spellings(raw))
          expect(everything, `raw value in ${spelling.slice(0, 6)}...`).not.toContain(spelling);
      }
    });
  },
);

describe("no error of an auth repository carries a value", SLOW, () => {
  it("every way an operation can fail leaves as an AuthDataError with the operation and the code, and no secret in any spelling", async () => {
    const user = await newUser(owner);
    const idHash = digest();
    const tokenHash = digest();
    const csrfToken = csrf();
    const passwordHash = phc();
    const stranger = randomUUID();
    await withUnscoped(database, async (scope) => {
      await scope.sessions.create({
        idHash,
        userId: user.id,
        csrfToken,
        idleSeconds: 60,
        absoluteSeconds: 120,
      });
      await scope.authTokens.issue({
        userId: user.id,
        purpose: "email_verification",
        tokenHash,
        ttlSeconds: 60,
      });
    });

    const failures: Array<() => Promise<unknown>> = [
      // refused by the database: an unknown user, a repeated key
      () =>
        withUnscoped(database, (s) =>
          s.sessions.create({
            idHash: digest(),
            userId: stranger,
            csrfToken,
            idleSeconds: 60,
            absoluteSeconds: 120,
          }),
        ),
      () =>
        withUnscoped(database, (s) =>
          s.sessions.create({
            idHash,
            userId: user.id,
            csrfToken,
            idleSeconds: 60,
            absoluteSeconds: 120,
          }),
        ),
      () =>
        withUnscoped(database, (s) =>
          s.authTokens.issue({
            userId: user.id,
            purpose: "password_reset",
            tokenHash,
            ttlSeconds: 60,
          }),
        ),
      () => withUnscoped(database, (s) => s.credentials.set(stranger, passwordHash)),
      // refused before any statement
      () =>
        withUnscoped(database, (s) =>
          s.sessions.create({
            idHash: Buffer.alloc(5),
            userId: user.id,
            csrfToken,
            idleSeconds: 60,
            absoluteSeconds: 120,
          }),
        ),
      () =>
        withUnscoped(database, (s) =>
          s.sessions.create({
            idHash: digest(),
            userId: user.id,
            csrfToken: `${csrfToken}x`,
            idleSeconds: 60,
            absoluteSeconds: 120,
          }),
        ),
      () => withUnscoped(database, (s) => s.sessions.deleteAllForUser(user.id, Buffer.alloc(3))),
      () => withUnscoped(database, (s) => s.credentials.set(user.id, `plain-${passwordHash}`)),
      () =>
        withUnscoped(database, (s) =>
          s.authTokens.issue({
            userId: stranger,
            purpose: "email_verification",
            tokenHash: digest(),
            ttlSeconds: 60,
          }),
        ),
    ];
    const secrets = [idHash, tokenHash, csrfToken, passwordHash, `plain-${passwordHash}`].flatMap(
      (value) => spellings(value),
    );
    for (const [index, failure] of failures.entries()) {
      const error = await authError(failure);
      expect(error.name).toBe("AuthDataError");
      expect(error.message).toMatch(/^[A-Za-z.]+ failed \([0-9A-Z_]+\)$/);
      expect(error.cause, `failure ${index}`).toBeUndefined();
      const everything = everythingAbout(error);
      for (const secret of secrets) expect(everything, `failure ${index}`).not.toContain(secret);
    }
  });
});

describe("no auth repository reads the process clock (the sources, and the behaviour is in the other files)", () => {
  // Expiry and windows are the DATABASE's now() (ADR 0013). A Date from the application in these files would be a second
  // clock. The behavioural proof moves the process clock a year (auth-sessions, auth-tokens, auth-rate-limits); this is the cheap net.
  const strip = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  for (const file of [
    "repositories/sessions.ts",
    "repositories/auth-tokens.ts",
    "repositories/rate-limits.ts",
    "repositories/credentials.ts",
    "auth-input.ts",
  ]) {
    it(`${file} has no Date.now(), new Date() or Date.parse()`, () => {
      const code = strip(source(file));
      expect(code).not.toMatch(/Date\.now\s*\(/);
      expect(code).not.toMatch(/new\s+Date\s*\(/);
      expect(code).not.toMatch(/Date\.parse\s*\(/);
    });
  }

  it("control: the check sees a Date in a file that has one", () => {
    expect(strip("const a = new Date();")).toMatch(/new\s+Date\s*\(/);
    expect(strip("// new Date() in a comment\nconst a = 1;")).not.toMatch(/new\s+Date\s*\(/);
  });
});

describe(
  "markEmailVerified: one column, the first time wins, and nothing else changes",
  SLOW,
  () => {
    it("sets email_verified_at to the database's now, keeps the FIRST time on a second call, and returns whether the user exists", async () => {
      const user = await newUser(owner);
      const read = async () =>
        (
          await owner.query(
            "SELECT email_verified_at, updated_at, name, email, now() AS db_now FROM users WHERE id = $1",
            [user.id],
          )
        ).rows[0] as {
          email_verified_at: Date | null;
          updated_at: Date;
          name: string;
          email: string;
          db_now: Date;
        };
      const before = await read();
      expect(before.email_verified_at).toBeNull();
      expect(await withUnscoped(database, (scope) => scope.users.markEmailVerified(user.id))).toBe(
        true,
      );
      const first = await read();
      expect(first.db_now.getTime() - first.email_verified_at!.getTime()).toBeLessThan(60_000);
      // Backdate the first time through the owner, then verify again: the FIRST time is kept, not replaced by now.
      await owner.query(
        "UPDATE users SET email_verified_at = now() - interval '10 days' WHERE id = $1",
        [user.id],
      );
      const backdated = await read();
      expect(await withUnscoped(database, (scope) => scope.users.markEmailVerified(user.id))).toBe(
        true,
      );
      expect((await read()).email_verified_at!.getTime()).toBe(
        backdated.email_verified_at!.getTime(),
      );
      // Nothing else changed: not the name, not the email, and NOT updated_at (a decision, note N195).
      const after = await read();
      expect(after.name).toBe(before.name);
      expect(after.email).toBe(before.email);
      expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
      // The model carries it.
      const found = await withUnscoped(database, (scope) => scope.users.findById(user.id));
      expect(found?.emailVerifiedAt).toBeInstanceOf(Date);
      expect(Object.keys(found!).sort()).toEqual([
        "createdAt",
        "email",
        "emailVerifiedAt",
        "id",
        "name",
      ]);
    });

    it("an unknown or malformed user id verifies nobody (false) and does not throw", async () => {
      for (const id of [randomUUID(), "not-a-uuid", "", "1; drop table users"]) {
        expect(await withUnscoped(database, (scope) => scope.users.markEmailVerified(id)), id).toBe(
          false,
        );
      }
    });

    it("verifying one user never touches another (cross-user)", async () => {
      const a = await newUser(owner);
      const b = await newUser(owner);
      await withUnscoped(database, (scope) => scope.users.markEmailVerified(a.id));
      const { rows } = await owner.query(
        "SELECT id, email_verified_at FROM users WHERE id = ANY($1)",
        [[a.id, b.id]],
      );
      const byId = new Map(rows.map((r) => [r.id as string, r.email_verified_at as Date | null]));
      expect(byId.get(a.id)).toBeInstanceOf(Date);
      expect(byId.get(b.id)).toBeNull();
    });
  },
);
