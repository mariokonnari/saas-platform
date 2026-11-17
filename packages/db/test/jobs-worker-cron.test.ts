import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TestClock } from "pg-boss";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createDatabase } from "../src/index.js";
import { ensureQueuesFor } from "../src/jobs/queues.js";
import { createJobWorkerFor, poolSizeFor } from "../src/jobs/worker.js";
import { trackClones } from "./support/harness.js";
import { handlersFor, recordingLog } from "./support/worker-kit.js";
import { CRON_QUEUES } from "./support/worker-registry.js";

// The cron scheduler of the worker (jobs-and-email sub-step 5b; experiment (c) of note N142). Two worker instances over
// one database share one TestClock and each runs the facade as the MIGRATION role (a TestClock replaces
// `pgboss.job_now()`, so it cannot be the runtime role). The recurring queue "cron.tick" gets its schedule from its registry's
// `cron` field, written by `ensureQueuesFor` (auth stop 6, note N229; before it the test wrote the schedule by hand, note N171), which
// also removes the template's own schedule (auth.cleanup), so the forwards counted below are cron.tick's alone. Time is virtual: 185
// seconds pass in about as many one-second ticks, and every firing is counted from the database and from what the handlers ran.
//
// Each scenario has a clone of its own, because the scheduler's claim lives in the schema and the clock moves it forward.

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const CRON = "* * * * *";
const VIRTUAL_SECONDS = 185;

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Firing {
  jobId: string;
  worker: string;
}

const JOB_COLUMNS =
  "id, state, created_on, start_after, started_on, completed_on, singleton_key, singleton_on, retry_count, data";

interface JobRow {
  id: string;
  state: string;
  slot: number;
  created_on: Date;
  start_after: Date;
  started_on: Date | null;
  completed_on: Date | null;
  singleton_key: string | null;
  singleton_on: Date | null;
  retry_count: number;
  data: unknown;
}

const iso = (value: Date | null) => (value === null ? "-" : value.toISOString().slice(11, 23));

interface RunResult {
  jobs: JobRow[];
  forwards: JobRow[];
  startedAt: number;
  endedAt: number;
  ran: Firing[];
  /** Minute boundaries the virtual clock crossed: the number of firings to expect, or one more (the first fires at once). */
  boundaries: number;
  /** pg-boss's `cron_on` at the end: when the last cron pass stamped its claim (virtual time). */
  cronOn: Date | null;
  /** Every error the workers and the Database reported through `onError`, in order: class, code and message. */
  errors: string[];
  /** pg-boss's persisted warnings (pgboss.warning), if any. */
  warnings: string[];
  /** The file this scenario's report was written to (below `reports/db/cron/`, git-ignored). */
  reportPath: string;
}

/**
 * Where every scenario of this run writes its report (note N264): `reports/db/cron/<UTC time>-<random>/`, one folder per run of
 * this file, git-ignored with the rest of `reports/`, never emptied or deleted by a later run (the shape of the browser suite's
 * evidence folders, note N247). Written for every scenario, passing or not, so a failure anywhere leaves its rows on disk; the
 * count checks also print the report and name the file, so CI, which keeps no `reports/` of this job, has the rows in its log.
 */
const REPORT_DIR = fileURLToPath(
  new URL(
    `../../../reports/db/cron/${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}/`,
    import.meta.url,
  ),
);
let reportsWritten = 0;

function keepReport(label: string, report: string): string {
  mkdirSync(REPORT_DIR, { recursive: true });
  reportsWritten += 1;
  const file = `${REPORT_DIR}${String(reportsWritten).padStart(2, "0")}-${label}.txt`;
  writeFileSync(file, `${report}\n`);
  return file;
}

/** One line of an error from `onError`: never the whole object (a pg error holds the statement, not a URL). */
const errorLine = (source: string, error: unknown) => {
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  return `${source}: ${String(e?.name ?? typeof error)} code=${String(e?.code ?? "-")} ${String(e?.message ?? error).slice(0, 200)}`;
};

/**
 * What a failed count check prints, so that nobody has to reproduce it to see why (the same idea as the leak check's report):
 * every cron.tick job with its virtual timestamps and its slot, the scheduler's forwarding jobs that created them (filed in the
 * slot of the OCCURRENCE), the virtual window, the last claim, and what pg-boss reported (errors and warnings, which the workers'
 * `onError` used to drop). created_on and start_after are VIRTUAL time (pgboss.job_now()), not the real clock. A forward's
 * created_on is the virtual time of the pass that filed it.
 */
function describeRun(result: Omit<RunResult, "reportPath">): string {
  const rows = (title: string, list: JobRow[]) =>
    [
      title,
      ...list.map(
        (row) =>
          `  ${row.id.slice(0, 8)} state=${row.state} slot=${row.slot} created_on=${iso(row.created_on)} start_after=${iso(row.start_after)} ` +
          `started_on=${iso(row.started_on)} completed_on=${iso(row.completed_on)} singleton_key=${row.singleton_key ?? "-"} ` +
          `singleton_on=${row.singleton_on === null ? "-" : row.singleton_on.toISOString().slice(0, 19)} retry_count=${row.retry_count} data=${JSON.stringify(row.data).slice(0, 120)}`,
      ),
    ].join("\n");
  const at = (ms: number) => new Date(ms).toISOString().slice(0, 23);
  return [
    `virtual window ${at(result.startedAt)} to ${at(result.endedAt)}, ${result.boundaries} minute boundaries crossed, ${result.jobs.length} cron.tick jobs, ${new Set(result.jobs.map((job) => job.slot)).size} distinct start_after minutes, ${result.ran.length} handler runs`,
    rows("cron.tick jobs (slot = virtual minute of start_after):", result.jobs),
    rows("scheduler forwards (slot = minute of the occurrence, singleton_on):", result.forwards),
    `last cron claim (pgboss.version.cron_on): ${result.cronOn === null ? "none" : at(result.cronOn.getTime())}`,
    `errors reported through onError: ${result.errors.length}`,
    ...result.errors.map((line) => `  ${line}`),
    `pg-boss warnings: ${result.warnings.length}`,
    ...result.warnings.map((line) => `  ${line}`),
  ].join("\n");
}

/** The message of a failed count check: where the report is kept, then the report itself. */
const reportOf = (result: RunResult) =>
  `report kept at ${result.reportPath}\n${describeRun(result)}`;

/** `schedulers[i]` is the `schedule` option of worker i. Returns what was created in the database and what ran. */
/**
 * Where the virtual clock starts: the minute boundary nearest to the real now, plus `startOffsetMs` (negative: before it). Virtual
 * time is independent of the real clock (`pgboss.job_now()` reads the TestClock), so the start is a CHOICE of the test and not a
 * wall-clock accident; it stays within half a minute of the real now so that pg-boss's clock-skew check has nothing to say.
 * The default is 10 seconds into a minute. -1_400 starts 1.4 seconds before a boundary, the start that failed one run in twelve
 * when the clock started at `Date.now()` (note N182).
 */
const startAt = (startOffsetMs: number) => Math.round(Date.now() / 60_000) * 60_000 + startOffsetMs;
const DEFAULT_START_OFFSET_MS = 10_000;
const BEFORE_A_BOUNDARY_MS = -1_400;

async function scenario(
  schedulers: boolean[],
  { startOffsetMs = DEFAULT_START_OFFSET_MS }: { startOffsetMs?: number } = {},
): Promise<RunResult> {
  const errors: string[] = [];
  const clone = await clones.create();
  const owner = await clone.connect("migration");
  const giveEnsure = clones.reserve(1, "ensureQueues");
  try {
    const ensured = await ensureQueuesFor(CRON_QUEUES, { connectionString: clone.url.migration });
    // The registry's cron is the schedule now, and the only one: the template's auth.cleanup schedule is removed.
    if (
      ensured.schedules.created.join() !== "cron.tick" ||
      ensured.schedules.removed.join() !== "auth.cleanup"
    ) {
      throw new Error(`unexpected schedules: ${JSON.stringify(ensured.schedules)}`);
    }
    const rows = await owner.query<{ name: string; cron: string }>(
      "SELECT name, cron FROM pgboss.schedule",
    );
    if (
      rows.rows.length !== 1 ||
      rows.rows[0]!.name !== "cron.tick" ||
      rows.rows[0]!.cron !== CRON
    ) {
      throw new Error(`unexpected schedule rows: ${JSON.stringify(rows.rows)}`);
    }
  } finally {
    giveEnsure();
  }
  const giveDatabase = clones.reserve(2, "a Database");
  const database = createDatabase({
    connectionString: clone.url.runtime,
    max: 1,
    onError: (error) => errors.push(errorLine("database", error)),
  });
  const clock = new TestClock(startAt(startOffsetMs));
  const startedAt = clock.now();
  const ran: Firing[] = [];
  const workers = schedulers.map((schedule, index) => {
    const kit = handlersFor(CRON_QUEUES);
    kit.behaviors["cron.tick"] = async (job) => {
      ran.push({ jobId: job.jobId, worker: `w${index + 1}` });
    };
    const give = clones.reserve(poolSizeFor(CRON_QUEUES), `the pool of worker ${index + 1}`);
    const worker = createJobWorkerFor(
      CRON_QUEUES,
      {
        connectionString: clone.url.migration,
        database,
        handlers: kit.handlers,
        schedule,
        log: recordingLog().log,
        onError: (error) => errors.push(errorLine(`w${index + 1}`, error)),
      },
      { clock, pollingIntervalSeconds: 1 },
    );
    return { worker, give };
  });
  try {
    for (const { worker } of workers) await worker.start();
    for (let second = 0; second < VIRTUAL_SECONDS; second += 1) {
      await clock.tick(1_000);
      await quiet(5);
    }
    // Let the last firing's handler finish: a few more virtual seconds, still short of the next minute boundary
    // being relevant to the assertions (the jobs are read after this).
    for (let second = 0; second < 3; second += 1) {
      await clock.tick(500);
      await quiet(20);
    }
    const jobs = (
      await owner.query<JobRow>(
        `SELECT ${JOB_COLUMNS}, floor(extract(epoch FROM start_after) / 60)::bigint::float8 AS slot FROM pgboss.job WHERE name = 'cron.tick' ORDER BY start_after, created_on`,
      )
    ).rows;
    // The forwarding jobs of the scheduler: one per occurrence, filed in the slot the OCCURRENCE falls in (singleton_on).
    const forwards = (
      await owner.query<JobRow>(
        `SELECT ${JOB_COLUMNS}, floor(extract(epoch FROM singleton_on) / 60)::bigint::float8 AS slot FROM pgboss.job WHERE name = '__pgboss__send-it' ORDER BY singleton_on, created_on`,
      )
    ).rows;
    const cronOn =
      (await owner.query<{ cron_on: Date | null }>("SELECT cron_on FROM pgboss.version")).rows[0]
        ?.cron_on ?? null;
    const warnings = (
      await owner.query<{ line: string }>(
        `SELECT type || ' ' || to_char(created_on AT TIME ZONE 'UTC', 'HH24:MI:SS.MS') || ' ' || left(message, 200) AS line
           FROM pgboss.warning ORDER BY created_on`,
      )
    ).rows.map((row) => row.line);
    const endedAt = clock.now();
    const result = {
      jobs,
      forwards,
      startedAt,
      endedAt,
      ran,
      boundaries: Math.floor(endedAt / 60_000) - Math.floor(startedAt / 60_000),
      cronOn,
      errors,
      warnings,
    };
    const label = `schedule-${schedulers.join("-")}-offset-${startOffsetMs}`;
    return { ...result, reportPath: keepReport(label, describeRun(result)) };
  } finally {
    for (const { worker, give } of workers) {
      await worker.stop({ timeoutMs: 2_000 });
      give();
    }
    await database.close();
    giveDatabase();
    await owner.end();
  }
}

function expectEachFiringRanOnce(result: RunResult) {
  const { jobs, forwards, ran, boundaries } = result;
  // Every check below passes the report (note N264: the first three printed nothing, so the one failure of the lower bound
  // left no rows). The report is also on disk, at the path it names.
  const report = reportOf(result);
  // About one job per virtual minute (the boundaries crossed, plus the one that fires at once).
  expect(jobs.length, report).toBeGreaterThanOrEqual(boundaries);
  expect(jobs.length, report).toBeLessThanOrEqual(boundaries + 1);
  expect(jobs.length, report).toBeGreaterThanOrEqual(3);
  // One firing is one OCCURRENCE of the schedule, and the scheduler files each occurrence in the minute slot it falls in
  // (`singleton_on` of its forwarding job). The jobs are NOT counted by their own `start_after` minute: that is when the
  // forward was picked up and sent (virtual time), which is up to cronWorkerIntervalSeconds (5 s) after the occurrence was
  // found, so the first job of a run that starts in the last seconds of a minute shares a start_after minute with the next
  // occurrence's job without any firing being repeated (note N182).
  // (1) One forward per occurrence slot, none replayed: a retried forward would send its occurrence a second time.
  expect(new Set(forwards.map((forward) => forward.slot)).size, report).toBe(forwards.length);
  expect(
    forwards.every((forward) => forward.retry_count === 0),
    report,
  ).toBe(true);
  // (2) One job per forward that was picked up: the schedule never created the same firing twice. A forward that was found
  // in the last moments and not yet picked up when the run ends has made no job (and was never started).
  const picked = forwards.filter((forward) => forward.started_on !== null);
  expect(
    forwards
      .filter((forward) => forward.started_on === null)
      .every((forward) => forward.state === "created"),
    report,
  ).toBe(true);
  expect(jobs.length, report).toBe(picked.length);
  // Every job completed, and each ran exactly once, by exactly one worker.
  expect(
    jobs.every((job) => job.state === "completed"),
    report,
  ).toBe(true);
  expect(ran, report).toHaveLength(jobs.length);
  expect(new Set(ran.map((firing) => firing.jobId)), report).toEqual(
    new Set(jobs.map((job) => job.id)),
  );
}

describe("the cron scheduler across two workers on one database (virtual time, the MIGRATION role)", () => {
  it(
    "exactly one worker has schedule true (the shape of production): every firing is created and run once",
    async () => {
      const result = await scenario([true, false]);
      expectEachFiringRanOnce(result);
      // The report of the run is on disk, below the run's own folder, and holds every job and forward it describes (N264).
      const kept = readFileSync(result.reportPath, "utf8");
      expect(result.reportPath.startsWith(REPORT_DIR)).toBe(true);
      for (const row of [...result.jobs, ...result.forwards]) {
        expect(kept, result.reportPath).toContain(row.id.slice(0, 8));
      }
    },
    SLOW.timeout,
  );

  it(
    "a run that starts 1.4 s before a minute boundary (the start that used to fail one run in twelve): the first job lands in the next minute, and every firing is still created and run once",
    async () => {
      const result = await scenario([true, false], { startOffsetMs: BEFORE_A_BOUNDARY_MS });
      // The occurrence of the minute BEFORE the start is inside pg-boss's 60 s due window for only 1.4 virtual seconds, so the
      // first pass (at the start) is the only pass that can file it; every later occurrence is seen by two passes, 30 s apart.
      // A first pass that fails or loses its claim therefore leaves 3 jobs for 4 boundaries, the failure of note N264, which a
      // refused first claim reproduces every time. Its cause in that run is not known; the report (errors included) is kept.
      expectEachFiringRanOnce(result);
      // CONTROL that this run reaches the boundary: the first forward is filed in the minute of its occurrence, but its job is
      // sent after the 5 s poll, in the NEXT minute. Without this the test could pass without exercising the case.
      const [firstForward] = result.forwards;
      const [firstJob] = result.jobs;
      expect(firstJob!.slot, reportOf(result)).toBe(firstForward!.slot + 1);
    },
    SLOW.timeout,
  );

  it(
    "both workers have schedule true: still one job per firing, each run once (pg-boss deduplicates the schedulers)",
    async () => {
      expectEachFiringRanOnce(await scenario([true, true]));
    },
    SLOW.timeout,
  );

  it(
    "CONTROL: no worker has schedule true: a schedule exists, the clock runs three virtual minutes, and nothing is created or run",
    async () => {
      const result = await scenario([false, false]);
      const { jobs, ran, boundaries } = result;
      // The clock did cross minute boundaries (so a scheduler would have fired) ...
      expect(boundaries, reportOf(result)).toBeGreaterThanOrEqual(3);
      // ... and with no scheduler nothing happened.
      expect(jobs, reportOf(result)).toEqual([]);
      expect(ran, reportOf(result)).toEqual([]);
    },
    SLOW.timeout,
  );
});
