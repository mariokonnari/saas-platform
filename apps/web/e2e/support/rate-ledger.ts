import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeSync } from "node:fs";
import path from "node:path";
import { RATE_LIMIT_BUCKETS, type RateLimitBucket } from "@saas/shared";
import { RUN_DIR_VARIABLE } from "./stack-env.js";

// The rate-limit ledger of the browser suite (decision D1 = A of the projects step, N398; the housekeeping pull request).
//
// Every request of the suite comes from 127.0.0.1, so every per-ADDRESS bucket of the API (RATE_LIMIT_BUCKETS with key "address": seven
// today) is one counter for the whole run. The ledger declares each call that consumes one, in the helper that makes the call (fixtures.ts,
// organizations.ts), BEFORE the call is made: `spend(bucket)` takes the next numbered slot with an exclusive file create (`wx`) in the run's
// folder, and refuses the call that would go past the bucket's limit with a message that names the bucket, so the test that crosses a
// limit fails there and not with a 429 somewhere else. The limit compared with is the bucket's whole `max`, over the whole run: a stricter
// rule than the API's fixed window, because a run that crosses a window boundary gets a fresh counter that the ledger does not count on.
//
// At teardown (global-setup.ts), after the API has stopped and before the database is dropped, the run's `rate_limits` rows, summed per
// bucket, must EQUAL the ledger: a call that consumes a bucket and is not declared (a new click on "Log in" in a spec, a page that asks a
// limited route on load) shows there by its bucket's name. The teardown prints the table of `budgetRows` on every run.

/** The per-address buckets, in the order of RATE_LIMIT_BUCKETS: derived, so a new one is counted without an edit here. */
export const ADDRESS_BUCKETS = (Object.keys(RATE_LIMIT_BUCKETS) as RateLimitBucket[]).filter(
  (bucket) => RATE_LIMIT_BUCKETS[bucket].key === "address",
);
export type AddressBucket = (typeof ADDRESS_BUCKETS)[number];

export const LEDGER_FOLDER = "rate-ledger";

export class BudgetExceeded extends Error {
  constructor(bucket: AddressBucket, max: number, windowSeconds: number) {
    super(
      `rate-limit budget: this call would be number ${max + 1} of "${bucket}" in this run, whose limit is ${max} per ` +
        `${windowSeconds / 60} minutes from one address (packages/shared/src/auth-policy.ts). Every test of the suite calls from ` +
        "127.0.0.1: use a pooled account (the `account` fixture) instead of a new call, or record a decision before raising a limit.",
    );
    this.name = "BudgetExceeded";
  }
}

/** Makes the ledger's folders (the global setup, before any worker starts). */
export function prepareLedger(runFolder: string): string {
  const root = path.join(runFolder, LEDGER_FOLDER);
  for (const bucket of ADDRESS_BUCKETS) mkdirSync(path.join(root, bucket), { recursive: true });
  return root;
}

/** Declares one call of `bucket` in the ledger at `root`; returns its number in the run. Refuses the call past the limit. */
export function spendIn(root: string, bucket: AddressBucket, note: string): number {
  const { max, windowSeconds } = RATE_LIMIT_BUCKETS[bucket];
  for (let slot = 1; slot <= max; slot += 1) {
    let fd: number;
    try {
      fd = openSync(path.join(root, bucket, `${slot}.call`), "wx");
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeSync(fd, `${note}\n`);
    } finally {
      closeSync(fd);
    }
    return slot;
  }
  throw new BudgetExceeded(bucket, max, windowSeconds);
}

/** The run's ledger, from E2E_RUN_DIR (set by the config in the main process and inherited by every worker). */
function runLedger(): string {
  const runFolder = process.env[RUN_DIR_VARIABLE];
  if (runFolder === undefined || runFolder === "") {
    throw new Error(`${RUN_DIR_VARIABLE} is not set: run the suite with \`pnpm e2e\``);
  }
  const root = path.join(runFolder, LEDGER_FOLDER);
  if (!existsSync(root)) throw new Error(`the run's rate-limit ledger is missing (${root})`);
  return root;
}

/** Declares one call of `bucket` in this run's ledger. Called by the helper that makes the call, right before it. */
export const spend = (bucket: AddressBucket, note: string): number =>
  spendIn(runLedger(), bucket, note);

/** The ledger's count per bucket. */
export function readLedger(root: string): Record<AddressBucket, number> {
  return Object.fromEntries(
    ADDRESS_BUCKETS.map((bucket) => {
      const folder = path.join(root, bucket);
      const calls = existsSync(folder)
        ? readdirSync(folder).filter((name) => /^\d+\.call$/.test(name)).length
        : 0;
      return [bucket, calls];
    }),
  ) as Record<AddressBucket, number>;
}

export interface BudgetRow {
  bucket: AddressBucket;
  max: number;
  windowSeconds: number;
  /** Calls the helpers declared. */
  ledger: number;
  /** The run's `rate_limits` rows of the bucket, summed over its windows: what the API counted. */
  measured: number;
  /** How many more calls of the bucket one run may make: the limit minus what the API counted. */
  headroom: number;
}

export function budgetRows(
  ledger: Record<AddressBucket, number>,
  measured: Readonly<Record<string, number>>,
): BudgetRow[] {
  return ADDRESS_BUCKETS.map((bucket) => {
    const { max, windowSeconds } = RATE_LIMIT_BUCKETS[bucket];
    const counted = measured[bucket] ?? 0;
    return {
      bucket,
      max,
      windowSeconds,
      ledger: ledger[bucket],
      measured: counted,
      headroom: max - counted,
    };
  });
}

/** Every bucket whose ledger and rows differ, by name. Empty when they are equal. */
export function budgetProblems(rows: readonly BudgetRow[]): string[] {
  return rows
    .filter((row) => row.ledger !== row.measured)
    .map((row) =>
      row.measured > row.ledger
        ? `"${row.bucket}": the API counted ${row.measured} calls, the ledger declares ${row.ledger}: a call that consumes this bucket is not declared in the helper that makes it`
        : `"${row.bucket}": the ledger declares ${row.ledger} calls, the API counted ${row.measured}: a declared call was not made (a test that failed before it, or a declaration without its call)`,
    );
}

/** The table the teardown prints on every run. */
export function formatBudget(
  rows: readonly BudgetRow[],
  claimed: number,
  poolSize: number,
): string {
  const header = ["bucket", "limit", "window", "ledger", "measured", "headroom"];
  const lines = rows.map((row) => [
    row.bucket,
    String(row.max),
    `${row.windowSeconds / 60} min`,
    String(row.ledger),
    String(row.measured),
    String(row.headroom),
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...lines.map((line) => line[column]!.length)),
  );
  const render = (cells: string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join("  ")
      .trimEnd();
  return [
    "rate-limit budget of this run (from 127.0.0.1; D1 = A, N398):",
    render(header),
    ...lines.map(render),
    `account pool: ${claimed} of ${poolSize} claimed`,
  ].join("\n");
}
