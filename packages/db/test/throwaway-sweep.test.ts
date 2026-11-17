import { randomBytes } from "node:crypto";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import {
  adminUrl,
  assertSpikeDatabaseName,
  createdAt,
  databaseExists,
  dropDatabase,
  dropStaleThrowawayDatabases,
  urlForDatabase,
} from "./support/database.js";

// The sweep of stale throwaway databases (`dropStaleThrowawayDatabases` in test/support/database.ts). It runs once
// per test process, from the first `trackThrowawayDatabases().create()`, and it DROPs databases, so its safety is
// tested here (the test that held this was deleted with the spike, note N132). Like the sweep test of the harness
// (note N119) it asserts the final state: test files run in several processes at once and each of them sweeps when it
// creates its first database (with the one-hour default). So this file's databases are named 50 minutes old and swept
// here at 45 (note N288): the other processes leave them alone for ten more minutes, nobody else can drop one between
// this test's CREATE and its connect (which used to fail the connect, 3D000), and this call is the one that drops.
//
// Names: a stale or fresh throwaway name carries its creation time in base 36 (`spike_<time>_<8 hex>`). The decoy
// stands for a developer's own database. It is NOT named `saas_dev`: this server holds the developer's real one,
// and a test that created, dropped or even risked it would be wrong. The real one is only looked at, and must be
// in the same state at the end.

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** How old this file's stale names say they are, and the age this file sweeps at: under the default hour, over 45 minutes. */
const STALE_AGE = 50 * MINUTE;
const SWEPT_AT = 45 * MINUTE;
const SLOW = { timeout: 120_000 }; // five databases are created and dropped while other files load the server
const suffix = () => randomBytes(4).toString("hex");

async function admin<T>(use: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end();
  }
}

// The names are generated here (letters, digits and underscores), so they are safe to put in the statement.
const create = (name: string) => admin((client) => client.query(`CREATE DATABASE ${name}`));
const dropAnyway = (name: string) =>
  admin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));

// A run that is killed half way (a timeout, Ctrl-C) leaves the decoy and the unreadable-name database behind, and
// no sweep will ever remove them: that is what they are for. So this test removes its OWN leftovers: only names
// of the two shapes it makes, older than an hour, with nobody connected.
const OWN = /^(?:saas_dev_decoy|spike_nostamp)_([a-z0-9]+)_[0-9a-f]{8}(?:_x)?$/;
beforeAll(async () => {
  const listed = await admin((client) =>
    client.query<{ datname: string; sessions: number }>(
      `SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS sessions
         FROM pg_database d WHERE d.datname ~ '^(saas_dev_decoy_|spike_nostamp_)'`,
    ),
  );
  for (const { datname, sessions } of listed.rows) {
    const made = Number.parseInt(OWN.exec(datname)?.[1] ?? "", 36);
    if (!Number.isFinite(made) || sessions > 0 || Date.now() - made < HOUR) continue;
    await dropAnyway(datname);
  }
}, 60_000);

describe("the sweep of stale throwaway databases", () => {
  it(
    "drops a stale one, and leaves a fresh one, one in use, one with an unreadable age, and a developer's own",
    SLOW,
    async () => {
      const now = Date.now();
      const old = (now - STALE_AGE).toString(36);
      const stale = `spike_${old}_${suffix()}`;
      const staleInUse = `spike_${old}_${suffix()}`;
      const fresh = `spike_${now.toString(36)}_${suffix()}`;
      const unreadable = `spike_nostamp_${now.toString(36)}_${suffix()}_x`; // a throwaway's prefix, but no time the sweep can read
      const decoy = `saas_dev_decoy_${now.toString(36)}_${suffix()}`;
      const everything = [stale, staleInUse, fresh, unreadable, decoy];
      const realDeveloperDatabase = await databaseExists("saas_dev"); // only looked at, never created or dropped

      for (const name of everything) await create(name);
      const inUse = new pg.Client({ connectionString: urlForDatabase(staleInUse) });
      await inUse.connect();
      try {
        // The control for the names: the stale one is old enough to be swept, and the others are not swept for
        // other reasons (a session, its age, a name the sweep cannot read, a name that is not a throwaway's).
        expect(createdAt(stale)).toBe(now - STALE_AGE);
        expect(createdAt(fresh)).toBe(now);
        expect(createdAt(unreadable)).toBeUndefined();
        expect(createdAt(decoy)).toBeUndefined();

        // CONTROL for the ages: the sweep every other process runs (one hour) does not reach this file's stale name,
        // so nothing but the call below can drop it.
        expect(await dropStaleThrowawayDatabases(HOUR, now)).not.toContain(stale);
        expect(await databaseExists(stale)).toBe(true);

        const dropped = await dropStaleThrowawayDatabases(SWEPT_AT, now);

        expect(dropped).toContain(stale); // this call dropped it: no other process could
        expect(dropped).not.toContain(staleInUse);
        expect(await databaseExists(stale)).toBe(false);
        expect(await databaseExists(staleInUse)).toBe(true); // somebody is connected: not touched
        expect(await databaseExists(fresh)).toBe(true); // not old enough: not touched
        expect(await databaseExists(unreadable)).toBe(true); // its age cannot be read: not touched
        expect(await databaseExists(decoy)).toBe(true); // not a throwaway's name: not touched
        expect(await databaseExists("saas_dev")).toBe(realDeveloperDatabase); // the real one: as it was
      } finally {
        await inUse.end();
        for (const name of everything) await dropAnyway(name);
      }
    },
  );

  it(
    "a database that gains a session between the listing and the drop is skipped, and that session is not ended (note N266); CONTROL: one with no session, listed in the same call, is dropped",
    SLOW,
    async () => {
      // Named 50 minutes old and swept here at 45: the other processes' sweeps (one hour) leave both alone, so nothing but
      // this call decides their fate, and this call reaches only throwaway databases older than 45 minutes.
      const now = Date.now();
      const old = (now - STALE_AGE).toString(36);
      const gainsASession = `spike_${old}_${suffix()}`;
      const lone = `spike_${old}_${suffix()}`;
      const late = new pg.Client({ connectionString: urlForDatabase(gainsASession) });
      const lateErrors: string[] = [];
      late.on("error", (error) =>
        lateErrors.push(`${(error as { code?: string }).code} ${error.message}`),
      );
      let injected = false;
      try {
        for (const name of [gainsASession, lone]) await create(name);
        const dropped = await dropStaleThrowawayDatabases(SWEPT_AT, now, {
          // After the listing (which saw no session on it), before its drop: the window of N266.
          beforeDrop: async (name) => {
            if (name !== gainsASession) return;
            await late.connect();
            injected = true;
          },
        });
        expect(injected).toBe(true); // the case was reached: the session came after the listing
        expect(dropped).not.toContain(gainsASession);
        expect(await databaseExists(gainsASession)).toBe(true);
        // The session is alive and was never ended (with FORCE it got 57P01 and "Connection terminated unexpectedly").
        expect((await late.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]!.ok).toBe(1);
        expect(lateErrors).toEqual([]);
        // CONTROL: the same call, the same age, no session: dropped (the skip above is the session's doing).
        expect(dropped).toContain(lone);
        expect(await databaseExists(lone)).toBe(false);
      } finally {
        await late.end().catch(() => undefined);
        for (const name of [gainsASession, lone]) await dropAnyway(name);
      }
    },
  );

  it("the name guard refuses everything that is not a throwaway database's name", () => {
    for (const name of [
      "saas_dev",
      "saas_dev_decoy_0a1b2c3d",
      "postgres",
      "template1",
      "spike_",
      "spike_X",
      "spike_a;drop",
      undefined,
    ]) {
      expect(() => assertSpikeDatabaseName(name), String(name)).toThrow(/only spike_\* databases/);
    }
    expect(() => assertSpikeDatabaseName("spike_0a1b2c3d4e5f")).not.toThrow();
  });

  it("dropDatabase refuses a name that is not a throwaway's before it connects to anything", async () => {
    // Names that do not exist: if the guard were ever broken, this test must not be the thing that drops a
    // developer's real database (so not `saas_dev`, and not `postgres`).
    await expect(dropDatabase(`saas_dev_decoy_${suffix()}`)).rejects.toThrow(
      /only spike_\* databases/,
    );
    await expect(dropDatabase(`postgres_decoy_${suffix()}`)).rejects.toThrow(
      /only spike_\* databases/,
    );
  });
});
