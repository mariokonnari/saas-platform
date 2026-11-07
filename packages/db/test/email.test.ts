import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import { users } from "../src/schema/tables.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { openDatabase } from "./support/seed.js";

// The email function (data foundation sub-step 5; register row 17, decision D4), as the RUNTIME role through the
// public API. The address is unique without regard to case, the stored case is kept as typed, and the function
// inserts if absent and NEVER overwrites. The last describe shows why the statement is raw SQL: Drizzle's own
// upsert cannot express it (this is the evidence the deleted spike test used to give, note N132 (b)).

const SLOW = { timeout: 120_000 };
const CHECK_VIOLATION = "23514";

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

const address = (prefix = "person") => `${prefix}.${randomUUID().slice(0, 8)}@Example.com`;
const rowsFor = async (email: string) =>
  (
    await owner.query<{ id: string; email: string; name: string }>(
      "SELECT id, email, name FROM users WHERE lower(email) = lower($1)",
      [email],
    )
  ).rows;

describe("ensureByEmail", SLOW, () => {
  it("creates the user and keeps the case as typed", async () => {
    const email = address("Typed");
    const user = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email, name: "First Name" }),
    );
    expect(user.email).toBe(email); // not lower-cased
    expect(user.name).toBe("First Name");
    expect(await rowsFor(email)).toHaveLength(1);
  });

  it("A@x.com and then a@x.com give the same user, and the first spelling stays", async () => {
    const upper = `Same.${randomUUID().slice(0, 8)}@EXAMPLE.COM`;
    const lower = upper.toLowerCase();
    const first = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: upper, name: "Ann" }),
    );
    const second = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: lower, name: "Ann" }),
    );
    expect(second.id).toBe(first.id);
    expect(second.email).toBe(upper); // the stored case is the one typed first
    expect(await rowsFor(lower)).toHaveLength(1);
  });

  it("two concurrent calls make one row, and every caller gets that one user", async () => {
    const email = address("Race");
    const calls = Array.from({ length: 8 }, (_, index) =>
      withUnscoped(database, (scope) =>
        scope.users.ensureByEmail({
          email: index % 2 === 0 ? email : email.toLowerCase(),
          name: `Caller ${index}`,
        }),
      ),
    );
    const results = await Promise.all(calls);
    expect(new Set(results.map((user) => user.id)).size).toBe(1);
    expect(new Set(results.map((user) => user.name)).size).toBe(1); // all see the winner's row, nobody's own name
    expect(await rowsFor(email)).toHaveLength(1);
  });

  it("a second call never overwrites the name: the existing user comes back unchanged", async () => {
    const email = address("Keep");
    const first = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email, name: "The Real Owner" }),
    );
    // Someone who signs up with the victim's address and a name of their choice (the takeover D4 refuses).
    const second = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: email.toUpperCase(), name: "An Attacker" }),
    );
    expect(second.id).toBe(first.id);
    expect(second.name).toBe("The Real Owner");
    expect((await rowsFor(email))[0]?.name).toBe("The Real Owner");
  });

  it("trims the address, so padding makes neither a second user nor a different one", async () => {
    const email = address("Padded");
    const first = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: `  ${email}  `, name: "Pad" }),
    );
    expect(first.email).toBe(email);
    const again = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email, name: "Pad" }),
    );
    expect(again.id).toBe(first.id);
  });

  it("an address with a space or a control character inside is refused by the database (23514)", async () => {
    const failure = await refused(() =>
      withUnscoped(database, (scope) =>
        scope.users.ensureByEmail({ email: "a b@example.com", name: "X" }),
      ),
    );
    expect(failure.code).toBe(CHECK_VIOLATION);
  });
});

describe("findByEmail and findById", SLOW, () => {
  it("findByEmail ignores case and padding on the way in, and returns the stored spelling", async () => {
    const email = address("Find");
    const made = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email, name: "Findable" }),
    );
    for (const query of [
      email,
      email.toLowerCase(),
      email.toUpperCase(),
      `  ${email.toLowerCase()} `,
    ]) {
      const found = await withUnscoped(database, (scope) => scope.users.findByEmail(query));
      expect(found?.id, query).toBe(made.id);
      expect(found?.email, query).toBe(email);
    }
    expect(
      await withUnscoped(database, (scope) => scope.users.findByEmail(address("Nobody"))),
    ).toBeNull();
  });

  it("findById returns the user, and null for an unknown id and for text that is not a uuid", async () => {
    const made = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: address(), name: "By id" }),
    );
    expect((await withUnscoped(database, (scope) => scope.users.findById(made.id)))?.name).toBe(
      "By id",
    );
    expect(await withUnscoped(database, (scope) => scope.users.findById(randomUUID()))).toBeNull();
    expect(await withUnscoped(database, (scope) => scope.users.findById("not-a-uuid"))).toBeNull();
  });

  it("returns no column besides id, email, name, email_verified_at and created_at (never a credential)", async () => {
    const made = await withUnscoped(database, (scope) =>
      scope.users.ensureByEmail({ email: address(), name: "Shape" }),
    );
    expect(Object.keys(made).sort()).toEqual([
      "createdAt",
      "email",
      "emailVerifiedAt",
      "id",
      "name",
    ]);
    expect(made.emailVerifiedAt).toBeNull();
  });
});

describe(
  "why the statement is raw SQL (the finding the landing row asks to show again)",
  SLOW,
  () => {
    it("onConflictDoUpdate cannot take an expression as its target: Drizzle throws before it sends anything", async () => {
      const pool = clones.pool(clone, "migration", 1);
      const db = drizzle({ client: pool });
      const email = address("Expr");
      await db.insert(users).values({ email, name: "first" });
      await expect(
        (async () => {
          await db
            .insert(users)
            .values({ email: email.toUpperCase(), name: "second" })
            .onConflictDoUpdate({
              target: sql`lower(${users.email})` as never,
              set: { name: "second" },
            });
        })(),
      ).rejects.toThrow(TypeError);
      await pool.end();
    });

    it("onConflictDoUpdate on the plain column is refused by PostgreSQL: no unique constraint matches (42P10)", async () => {
      const pool = clones.pool(clone, "migration", 1);
      const db = drizzle({ client: pool });
      const email = address("Column");
      await db.insert(users).values({ email, name: "first" });
      const failure = await refused(() =>
        db
          .insert(users)
          .values({ email: email.toUpperCase(), name: "second" })
          .onConflictDoUpdate({ target: users.email, set: { name: "second" } }),
      );
      expect(failure.code).toBe("42P10");
      await pool.end();
    });

    it("the raw statement the function uses works: ON CONFLICT (lower(email)) DO NOTHING inserts nothing for another case", async () => {
      const email = address("Raw");
      await owner.query("INSERT INTO users (email, name) VALUES ($1, 'first')", [email]);
      const result = await owner.query(
        "INSERT INTO users (email, name) VALUES ($1, 'second') ON CONFLICT (lower(email)) DO NOTHING",
        [email.toUpperCase()],
      );
      expect(result.rowCount).toBe(0);
      expect(await rowsFor(email)).toHaveLength(1);
    });
  },
);
