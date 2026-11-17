import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { afterAll, describe, expect, inject, it, vi } from "vitest";
import { ROLE_NAMES } from "../src/roles/names.js";
import {
  connectionBudget,
  HarnessError,
  HEADROOM_CONNECTIONS,
  PER_FILE_CONNECTIONS,
  readServerLimits,
  type ServerLimits,
} from "./support/budget.js";
import { BARRIER } from "./support/cap-hold.js";
import {
  adminUrl,
  LEAK_POLLS,
  trackThrowawayDatabases,
  urlForDatabase,
} from "./support/database.js";
import {
  assertHarnessDatabase,
  databaseExists,
  dropDatabase,
  dropRunDatabases,
  newRunId,
  startedAt,
  sweepStaleDatabases,
  trackClones,
  type CloneDatabase,
} from "./support/harness.js";
import { packageRoot, realJournalLength } from "./support/kit.js";

// Step c2, sub-step 2: the test database harness of ADR 0008, tested through itself. The template was built
// by the real `ops migrate` in the global setup of this run (test/support/global-setup.ts) and arrives
// through `inject`. Every claim has a control that shows the check can see the difference.

const SLOW = { timeout: 300_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
afterAll(() => clones.finish(), 120_000);

const as = async <T>(
  clone: CloneDatabase,
  role: "runtime" | "migration" | "admin",
  run: (c: pg.Client) => Promise<T>,
) => {
  const client = await clone.connect(role);
  try {
    return await run(client);
  } finally {
    await client.end();
  }
};

/** Runs something that must be refused and returns the PostgreSQL error code. Fails if it succeeded. */
async function refusedWith(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  throw new Error("This was expected to be refused, and it succeeded.");
}

async function withAdmin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

describe("the template is built by the real migrate command (ADR 0008 rule 6)", SLOW, () => {
  it("is named for this run and closed to connections, so clones can be made from it", async () => {
    expect(template.name).toBe(`saas_tpl_${template.runId}`);
    assertHarnessDatabase(template.name);
    const [row] = await withAdmin(
      async (admin) =>
        (
          await admin.query("SELECT datallowconn FROM pg_database WHERE datname = $1", [
            template.name,
          ])
        ).rows,
    );
    expect(row.datallowconn).toBe(false);
  });

  it("a clone carries what `ops migrate` built: every migration of the journal, the pg-boss schema, and the migration role as owner", async () => {
    const clone = await clones.create();
    await as(clone, "migration", async (client) => {
      expect(
        (await client.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0]
          .n,
      ).toBe(realJournalLength());
      expect((await client.query("SELECT version FROM pgboss.version")).rows).toHaveLength(1);
      const tables = (
        await client.query(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE pg_get_userbyid(c.relowner) <> $1)::int AS foreign_owned
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p')`,
          [ROLE_NAMES.migration],
        )
      ).rows[0];
      expect(tables.total).toBeGreaterThan(5);
      expect(tables.foreign_owned).toBe(0);
    });
  });
});

describe(
  "tests connect as the runtime role, setup as the migration role (ADR 0008 rule 7)",
  SLOW,
  () => {
    it("the default connection of a clone, and its pools, are the runtime role", async () => {
      const clone = await clones.create();
      const client = await clone.connect(); // no role named: the default
      try {
        expect((await client.query("SELECT current_user AS u")).rows[0].u).toBe(ROLE_NAMES.runtime);
      } finally {
        await client.end();
      }
      expect(decodeURIComponent(new URL(clone.url.runtime).username)).toBe(ROLE_NAMES.runtime);
      const pool = clones.pool(clone);
      expect((await pool.query("SELECT current_user AS u")).rows[0].u).toBe(ROLE_NAMES.runtime);
      // Control: the named roles really are different users.
      expect(
        await as(
          clone,
          "migration",
          async (c) => (await c.query("SELECT current_user AS u")).rows[0].u,
        ),
      ).toBe(ROLE_NAMES.migration);
      expect(
        await as(
          clone,
          "admin",
          async (c) => (await c.query("SELECT current_user AS u")).rows[0].u,
        ),
      ).not.toBe(ROLE_NAMES.runtime);
    });

    it("a DDL attempt from a test connection is refused, and setup with the migration role works", async () => {
      const clone = await clones.create();
      for (const statement of [
        "CREATE TABLE refused_table (id int)",
        "CREATE SCHEMA refused_schema",
        "CREATE TEMP TABLE refused_temp (id int)",
        "ALTER TABLE pgboss.version ADD COLUMN refused int",
        "DROP TABLE pgboss.version",
      ]) {
        expect(
          await refusedWith(() => as(clone, "runtime", (c) => c.query(statement))),
          statement,
        ).toBe("42501");
      }
      // Control: the migration role does the same kinds of change, so a refusal above is a real answer.
      await as(clone, "migration", async (c) => {
        await c.query("CREATE TABLE allowed_table (id int)");
        await c.query("CREATE SCHEMA allowed_schema");
        await c.query("ALTER TABLE allowed_table ADD COLUMN extra int");
        await c.query("DROP TABLE allowed_table");
      });
    });
  },
);

describe("one clone per file: a write in one is invisible in another", SLOW, () => {
  it("separate databases, and the template stays as it was", async () => {
    const a = await clones.create();
    const b = await clones.create();
    expect(a.name).not.toBe(b.name);
    for (const clone of [a, b]) {
      expect(clone.name.startsWith(`saas_test_${template.runId}_`)).toBe(true);
      expect(await databaseExists(clone.name)).toBe(true);
    }

    await as(a, "migration", async (c) => {
      await c.query("CREATE TABLE isolation_probe (id int PRIMARY KEY, note text)");
      await c.query("INSERT INTO isolation_probe VALUES (1, 'written in a')");
    });
    // Control: another connection to the SAME clone sees the row, so the checks below can see a difference.
    expect(
      await as(
        a,
        "migration",
        async (c) => (await c.query("SELECT note FROM isolation_probe")).rows,
      ),
    ).toEqual([{ note: "written in a" }]);
    // Another clone does not have the table at all.
    expect(
      await as(
        b,
        "migration",
        async (c) => (await c.query("SELECT to_regclass('public.isolation_probe') AS t")).rows[0].t,
      ),
    ).toBeNull();
    // A clone made AFTER the write is made from the template, which the write did not touch.
    const later = await clones.create();
    expect(
      await as(
        later,
        "migration",
        async (c) => (await c.query("SELECT to_regclass('public.isolation_probe') AS t")).rows[0].t,
      ),
    ).toBeNull();
  });
});

describe("the CONNECT grants are applied again on every clone", SLOW, () => {
  it("the three roles can connect, PUBLIC cannot, and a plain clone would have let PUBLIC in", async () => {
    const clone = await clones.create();
    const access = await withAdmin(
      async (admin) =>
        (
          await admin.query(
            `SELECT has_database_privilege($1, $4, 'CONNECT') AS runtime,
                  has_database_privilege($2, $4, 'CONNECT') AS migration,
                  has_database_privilege($3, $4, 'CONNECT') AS erasure,
                  has_database_privilege('public', $4, 'CONNECT') AS public`,
            [ROLE_NAMES.runtime, ROLE_NAMES.migration, ROLE_NAMES.erasure, clone.name],
          )
        ).rows[0],
    );
    expect(access).toEqual({ runtime: true, migration: true, erasure: true, public: false });

    // Control: a clone made WITHOUT the re-grant has the default access list, where PUBLIC may connect.
    const plain = `saas_test_${template.runId}_${hex(4)}`;
    assertHarnessDatabase(plain);
    try {
      const publicConnect = await withAdmin(async (admin) => {
        await admin.query(
          `CREATE DATABASE ${admin.escapeIdentifier(plain)} TEMPLATE ${admin.escapeIdentifier(template.name)}`,
        );
        return (
          await admin.query("SELECT has_database_privilege('public', $1, 'CONNECT') AS ok", [plain])
        ).rows[0].ok;
      });
      expect(publicConnect).toBe(true);
    } finally {
      await dropDatabase(plain);
    }
  });
});

describe("cleanup of the clones and of the leftovers (ADR 0008 rule 9)", SLOW, () => {
  it("dropping a clone removes it, and a clone with an open connection is reported before it is dropped", async () => {
    const quick = trackClones(template);
    const gone = await quick.create();
    await quick.finish(); // control: with nothing open, it finishes quietly
    expect(await databaseExists(gone.name)).toBe(false);

    const leaky = trackClones(template);
    const clone = await leaky.create();
    const open = await clone.connect(); // never ended: a leak
    open.on("error", () => undefined); // the forced drop that follows terminates it, which is expected here
    let message = "";
    try {
      await leaky.finish();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Leaked connections");
    expect(message).toContain(clone.name);
    // Still a leak after every look, and the failure explains itself: the look count and what the session is.
    expect(message).toContain(
      `${clone.name}: 1 open connection(s), still listed after ${LEAK_POLLS} look(s)`,
    );
    expect(message).toMatch(
      /pid \d+, state idle, application_name "", last query "[^"]*", backend age \d+ ms, \d+ ms in this state, client port \d+/,
    );
    expect(await databaseExists(clone.name)).toBe(false); // dropped even so
    await open.end().catch(() => undefined);
  });

  it("the sweep drops a stale database and leaves a fresh one, one in use, the roles and this run's template alone", async () => {
    const now = Date.now();
    const named = (when: number) => `saas_test_${when.toString(36)}_${hex(3)}_${hex(4)}`;
    const stale = named(now - 3 * 60 * 60 * 1000);
    const fresh = named(now);
    const inUse = named(now - 3 * 60 * 60 * 1000);
    for (const name of [stale, fresh, inUse]) assertHarnessDatabase(name);
    expect(startedAt(stale)).toBeLessThan(now - 2 * 60 * 60 * 1000);
    let session: pg.Client | undefined;
    try {
      await withAdmin(async (admin) => {
        for (const name of [stale, fresh, inUse])
          await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
      });
      session = new pg.Client({ connectionString: urlForDatabase(inUse) });
      await session.connect();

      // Another run's global setup sweeps the same databases, so the final state is asserted (below), not
      // who dropped `stale`; the returned names only have to leave out what must not be dropped.
      const dropped = await sweepStaleDatabases();
      expect(dropped).not.toContain(fresh);
      expect(dropped).not.toContain(inUse);
      expect(dropped).not.toContain(template.name);
      expect(await databaseExists(stale)).toBe(false);
      expect(await databaseExists(fresh)).toBe(true);
      expect(await databaseExists(inUse)).toBe(true);
      expect(await databaseExists(template.name)).toBe(true);
      // The roles are permanent: no sweep and no teardown ever drops them.
      const roles = await withAdmin(
        async (admin) =>
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ANY($1::text[])",
              [Object.values(ROLE_NAMES)],
            )
          ).rows[0].n,
      );
      expect(roles).toBe(3);
    } finally {
      await session?.end().catch(() => undefined);
      for (const name of [stale, fresh, inUse]) await dropDatabase(name);
    }
  });

  it(
    "the sweep skips a database that gains a session between the listing and the drop, and that session is not ended (note N292); CONTROL: one with no session, listed in the same call, is dropped",
    SLOW,
    async () => {
      // Named 50 minutes old and swept here at 45: every other sweep (a run's global setup, the browser suite's) uses
      // one hour and leaves both alone, so only this call decides their fate.
      const now = Date.now();
      const named = () => `saas_test_${(now - 50 * 60_000).toString(36)}_${hex(3)}_${hex(4)}`;
      const gainsASession = named();
      const lone = named();
      for (const name of [gainsASession, lone]) assertHarnessDatabase(name);
      const late = new pg.Client({ connectionString: urlForDatabase(gainsASession) });
      const lateErrors: string[] = [];
      late.on("error", (error) =>
        lateErrors.push(`${(error as { code?: string }).code} ${error.message}`),
      );
      let injected = false;
      try {
        await withAdmin(async (admin) => {
          for (const name of [gainsASession, lone])
            await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
        });
        const dropped = await sweepStaleDatabases(45 * 60_000, now, {
          // After the listing (which saw no session on it), before its drop: the window.
          beforeDrop: async (name) => {
            if (name !== gainsASession) return;
            await late.connect();
            injected = true;
          },
        });
        expect(injected).toBe(true); // the case was reached: the session came after the listing
        expect(dropped).not.toContain(gainsASession);
        expect(await databaseExists(gainsASession)).toBe(true);
        // Alive and never ended (with FORCE it got 57P01 and "Connection terminated unexpectedly").
        expect((await late.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]!.ok).toBe(1);
        expect(lateErrors).toEqual([]);
        // CONTROL: the same call, the same age, no session: dropped (the skip above is the session's doing).
        expect(dropped).toContain(lone);
        expect(await databaseExists(lone)).toBe(false);
      } finally {
        await late.end().catch(() => undefined);
        for (const name of [gainsASession, lone]) await dropDatabase(name);
      }
    },
  );

  it("only harness databases can be dropped: saas_dev, a spike database and a malformed name are refused", () => {
    for (const refused of [
      "saas_dev",
      "spike_abc_12345678",
      "saas_test_x",
      "saas_test_abc_12345g",
      "postgres",
      "",
    ]) {
      expect(() => assertHarnessDatabase(refused), refused).toThrow("Refusing");
    }
    expect(() => assertHarnessDatabase(`saas_tpl_${newRunId()}`)).not.toThrow(); // control
    expect(() => assertHarnessDatabase(`saas_test_${newRunId()}_${hex(4)}`)).not.toThrow(); // control
  });

  it("the end-of-run cleanup drops the template and the clones of that run, and nothing of another run", async () => {
    const mine = newRunId();
    const other = newRunId();
    const names = [
      `saas_tpl_${mine}`,
      `saas_test_${mine}_${hex(4)}`,
      `saas_test_${mine}_${hex(4)}`,
    ];
    const foreign = `saas_test_${other}_${hex(4)}`;
    try {
      await withAdmin(async (admin) => {
        for (const name of [...names, foreign]) {
          assertHarnessDatabase(name);
          await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
        }
      });
      const dropped = await dropRunDatabases(mine);
      expect(dropped.sort()).toEqual([...names].sort());
      expect(await databaseExists(foreign)).toBe(true);
    } finally {
      await dropDatabase(foreign);
      for (const name of names) await dropDatabase(name);
    }
  });
});

describe(
  "the leak check waits for a session that is on its way out, and explains one that is not",
  SLOW,
  () => {
    it("a client ended at look 3 is not a leak with 100 looks, and is one with only 2 (a count, no clock)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        /** A clone with one open client, and a tracker whose check ends that client at look `endAt`. */
        const arrange = async (polls: number, endAt: number) => {
          const held: { client?: pg.Client } = {};
          const tracker = trackClones(template, {
            polls,
            onPoll: async (poll) => {
              if (poll === endAt) await held.client?.end();
            },
          });
          const clone = await tracker.create();
          const open = await clone.connect();
          held.client = open;
          open.on("error", () => undefined); // a forced drop ends it, which is expected in the control
          return { tracker, clone, open };
        };

        const patient = await arrange(100, 3);
        await patient.tracker.finish(); // resolves: the session was gone on look 4
        expect(await databaseExists(patient.clone.name)).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("still listed on look 3 and was gone on look 4"),
        );

        // Control: with two looks the client is never ended, and the same check fails.
        const impatient = await arrange(2, 3);
        await expect(impatient.tracker.finish()).rejects.toThrow(
          /Leaked connections after the tests: .*1 open connection\(s\), still listed after 2 look\(s\)/,
        );
        await impatient.open.end().catch(() => undefined);
      } finally {
        warn.mockRestore();
      }
    });

    it("the spike tracker uses the same check", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const arrange = async (polls: number, endAt: number) => {
          const held: { client?: pg.Client } = {};
          const tracker = trackThrowawayDatabases({
            polls,
            onPoll: async (poll) => {
              if (poll === endAt) await held.client?.end();
            },
          });
          const database = await tracker.create();
          const open = await database.connect();
          held.client = open;
          open.on("error", () => undefined);
          return { tracker, open };
        };
        const patient = await arrange(100, 3);
        await patient.tracker.finish();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("still listed on look 3 and was gone on look 4"),
        );

        const impatient = await arrange(2, 3);
        await expect(impatient.tracker.finish()).rejects.toThrow(
          /Leaked connections after the tests: .*1 open connection\(s\), still listed after 2 look\(s\)/,
        );
        await impatient.open.end().catch(() => undefined);
      } finally {
        warn.mockRestore();
      }
    });
  },
);

describe("a pool from the harness is fully closed when end() resolves", SLOW, () => {
  /**
   * Opens a pool of 12 connections, ends it, and looks at the server at once, round after round. Returns in how
   * many rounds the server still listed a session of that pool, and how many sessions that was in all.
   */
  async function listedAfterEnd(
    clone: CloneDatabase,
    makePool: () => pg.Pool,
    rounds: number,
    stopAtFirst: boolean,
  ) {
    const observer = new pg.Client({ connectionString: adminUrl() });
    await observer.connect();
    let listed = 0;
    let sessions = 0;
    try {
      for (let round = 0; round < rounds; round++) {
        const pool = makePool();
        await Promise.all(Array.from({ length: 12 }, () => pool.query("select pg_sleep(0.02)"))); // forces 12 connections
        await pool.end();
        const found = await observer.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'",
          [clone.name],
        );
        const n = found.rows[0].n as number;
        if (n > 0) {
          listed += 1;
          sessions += n;
          if (stopAtFirst) break;
        }
      }
    } finally {
      await observer.end();
    }
    return { listed, sessions };
  }

  it("lists no session at once after end(), in 100 rounds of a pool of 12", async () => {
    const tracker = trackClones(template);
    try {
      const clone = await tracker.create();
      const result = await listedAfterEnd(
        clone,
        () => tracker.pool(clone, "runtime", 12),
        100,
        false,
      );
      expect(result).toEqual({ listed: 0, sessions: 0 });
    } finally {
      await tracker.finish();
    }
  });

  it("CONTROL: a plain pg pool of 12 does list sessions at once after end(), so the measurement can see the race", async () => {
    const tracker = trackClones(template);
    const plain: pg.Pool[] = [];
    try {
      const clone = await tracker.create();
      const result = await listedAfterEnd(
        clone,
        () => {
          const pool = new pg.Pool({ connectionString: clone.url.runtime, max: 12 });
          plain.push(pool);
          return pool;
        },
        300,
        true,
      );
      expect(
        result.listed,
        "pg's own Pool.end() resolved before the server had removed any session",
      ).toBe(1);
    } finally {
      await tracker.finish();
    }
  });
});

describe("a file may hold only so many connections", SLOW, () => {
  it("a pool within the budget is handed out, and one over it is refused with a message", async () => {
    const tracker = trackClones(template);
    try {
      const clone = await tracker.create();
      tracker.pool(clone, "runtime", 4); // 2 reserved + 4
      tracker.reserve(10, "ten more"); // 16: still within 20
      expect(() => tracker.reserve(4, "a probe")).not.toThrow(); // exactly 20
      expect(() => tracker.reserve(1, "one too many")).toThrow(HarnessError);
      expect(() => tracker.pool(clone, "runtime", 12)).toThrow(
        `over the budget of ${PER_FILE_CONNECTIONS} per file`,
      );
    } finally {
      await tracker.finish();
    }
  });

  it("the budget counts connections held at once: ending a pool gives its share back, and an open one still counts", async () => {
    const tracker = trackClones(template);
    try {
      const clone = await tracker.create();
      // Many pools one after the other, as a file whose tests each open and close their own pools does.
      for (let round = 0; round < 10; round++) {
        const pool = tracker.pool(clone, "runtime", 8);
        await pool.query("select 1");
        await pool.end();
      }
      // Control: a pool that is NOT ended keeps its share, so the same loop would run out of budget.
      const kept = [tracker.pool(clone, "runtime", 8), tracker.pool(clone, "runtime", 8)];
      expect(() => tracker.pool(clone, "runtime", 8)).toThrow(HarnessError);
      await kept[0]!.end();
      const again = tracker.pool(clone, "runtime", 8); // the share of the ended one is free again
      await Promise.all([again.end(), kept[1]!.end()]);
      // A reservation is given back once: calling its release twice cannot free more than it took.
      const give = tracker.reserve(10, "ten");
      give();
      give();
      tracker.reserve(18, "all of it"); // 2 + 18 = 20
      expect(() => tracker.reserve(1, "one more")).toThrow(HarnessError);
    } finally {
      await tracker.finish();
    }
  });
});

const FIXTURE_FILES = 10; // test/cap-fixture/hold-1.ts to hold-10.ts

describe(
  "the parallelism cap respects max_connections (ADR 0008 rule 8, decision D3)",
  SLOW,
  () => {
    const limits = (maxConnections: number, superuserReserved = 3, reserved = 0): ServerLimits => ({
      maxConnections,
      superuserReserved,
      reserved,
    });

    it("the formula gives the expected number for known servers", () => {
      // floor((max_connections - reserved - 10) / 20), written out by hand.
      expect(connectionBudget(limits(100))).toBe(4); // 87 / 20
      expect(connectionBudget(limits(200))).toBe(9); // 187 / 20
      expect(connectionBudget(limits(100, 3, 20))).toBe(3); // 67 / 20
      expect(connectionBudget(limits(53))).toBe(2); // 40 / 20
      expect(connectionBudget(limits(52))).toBe(1); // 39 / 20
      expect(connectionBudget(limits(33))).toBe(1); // 20 / 20
    });

    it("never exceeds the server, and is as large as the budget allows", () => {
      for (let max = 33; max <= 400; max++) {
        for (const reserved of [0, 7, 16]) {
          const l = limits(max, 3, reserved);
          // Too small for even one file: refused, see the next test.
          if (max - l.superuserReserved - l.reserved - HEADROOM_CONNECTIONS < PER_FILE_CONNECTIONS)
            continue;
          const k = connectionBudget(l);
          const used = (files: number) =>
            files * PER_FILE_CONNECTIONS + HEADROOM_CONNECTIONS + l.superuserReserved + l.reserved;
          expect(used(k), `max ${max}, reserved ${reserved}`).toBeLessThanOrEqual(max);
          expect(used(k + 1), `max ${max}, reserved ${reserved}`).toBeGreaterThan(max);
        }
      }
    });

    it("refuses a server too small for one file, naming the setting", () => {
      for (const small of [limits(32), limits(20), limits(10, 3, 0), limits(100, 3, 90)]) {
        let message = "";
        try {
          connectionBudget(small);
        } catch (error) {
          expect(error).toBeInstanceOf(HarnessError);
          message = (error as Error).message;
        }
        expect(message).toContain("max_connections");
        expect(message).toContain("Raise max_connections");
      }
    });

    it("the configuration of this run applies the cap computed from the real server", async () => {
      const real = await readServerLimits();
      const k = connectionBudget(real);
      // What Vitest resolved, handed over by the global setup: not the number the formula would give today.
      expect(inject("saasMaxWorkers")).toBe(k);
      expect(
        k * PER_FILE_CONNECTIONS + HEADROOM_CONNECTIONS + real.superuserReserved + real.reserved,
      ).toBeLessThanOrEqual(real.maxConnections);
    });

    /**
     * Runs the ten fixture files in a nested Vitest with `maxWorkers` workers, each holding one clone until this
     * test releases a barrier, and returns the highest number of clones that existed at once.
     */
    async function peakClones(maxWorkers: number, plateau: number) {
      const nestedRun = newRunId();
      const pattern = `^saas_test_${nestedRun}_[0-9a-f]{8}$`;
      const lock = new pg.Client({ connectionString: adminUrl() });
      const probe = new pg.Client({ connectionString: adminUrl() });
      await lock.connect();
      await probe.connect();
      try {
        await lock.query("SELECT pg_advisory_lock($1::int, $2::int)", [...BARRIER]); // held until the plateau
        const child = spawn(
          process.execPath,
          [
            path.join(packageRoot, "node_modules", "vitest", "vitest.mjs"),
            "run",
            "--config",
            "test/cap-fixture/vitest.config.mts",
            "--maxWorkers",
            String(maxWorkers),
          ],
          {
            cwd: packageRoot,
            env: {
              ...process.env,
              CAP_TEMPLATE: template.name,
              CAP_RUN_ID: nestedRun,
              NO_COLOR: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
        let exited = false;
        const exit = new Promise<number | null>((resolve) =>
          child.on("close", (code) => {
            exited = true;
            resolve(code);
          }),
        );
        let peak = 0;
        let released = false;
        const deadline = Date.now() + 240_000;
        while (!exited) {
          const row = (
            await probe.query<{ clones: number; blocked: number }>(
              `SELECT (SELECT count(*)::int FROM pg_database WHERE datname ~ $1) AS clones,
                    (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                        AND classid = $2::int AND objid = $3::int) AS blocked`,
              [pattern, ...BARRIER],
            )
          ).rows[0]!;
          peak = Math.max(peak, row.clones);
          if (!released && row.blocked >= plateau) {
            await lock.query("SELECT pg_advisory_unlock($1::int, $2::int)", [...BARRIER]);
            released = true;
          }
          if (Date.now() > deadline) {
            child.kill();
            throw new Error(
              `the nested run did not finish: peak ${peak}, released ${released}\n${output}`,
            );
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        const code = await exit;
        expect(code, output).toBe(0);
        expect(released, "the barrier was reached").toBe(true);
        return { peak };
      } finally {
        await lock.end().catch(() => undefined); // closing the session releases the advisory lock
        await probe.end().catch(() => undefined);
      }
    }

    it("peak simultaneous clones is at most K with the cap, and higher without it (the control)", async () => {
      const k = connectionBudget(await readServerLimits());
      const files = FIXTURE_FILES;
      expect(k, "add more hold-*.ts fixture files for a server this large").toBeLessThan(files);

      const capped = await peakClones(k, k);
      expect(capped.peak).toBeLessThanOrEqual(k);
      expect(capped.peak, "the cap was reached, so the measurement saw the clones").toBe(k);

      // Control: with the cap lifted the same files overlap more, so the measurement can see a missing cap.
      const uncapped = await peakClones(files, files);
      expect(uncapped.peak).toBeGreaterThan(k);
      expect(uncapped.peak).toBe(files);
      console.info(
        `cap proof: ${files} files, K = ${k}: peak ${capped.peak} with the cap, ${uncapped.peak} without it`,
      );
    });
  },
);
