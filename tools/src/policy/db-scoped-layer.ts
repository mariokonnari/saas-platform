import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Two rules of the scoped data layer (data foundation sub-step 5), as text scans over `packages/db/src`, in the
// style of db-sql-rules.ts. Neither can be a lint rule: lint has no types (note N23), and both are about WHERE a
// call may appear, which is a property of the whole package.
//
//   transaction   `.transaction(` appears twice in the package: as the one call inside `function runInTransaction` of
//                 database.ts (register row 22), and as the one call inside `function inSavepoint` of handle.ts (projects
//                 step, stop 2). Drizzle's own transaction() on a pool leaks the client when BEGIN fails (issue #6241,
//                 note N64); `runInTransaction` checks the client out itself and releases it in `finally`, so any other
//                 top-level transaction would bring the leak back. `inSavepoint` is Drizzle's NESTED transaction on a
//                 transaction it is given (a SAVEPOINT on the same client, no client taken), the one way to let a
//                 statement fail without aborting the caller's transaction. A function of either name in any other file
//                 allows nothing. The computed spelling `["transaction"](` is the same call and is scanned too.
//   read-door     `readOnce` (handle.ts) is the one way to run a statement with no organization and outside a
//                 transaction. It is imported by `verifyMembership` in context.ts and by nothing else
//                 (register row 23): a second user would be a second unscoped read of tenant tables.
//
//   pgboss        `pg-boss` is imported only by the files of packages/db/src/jobs/ (jobs-and-email step, sub-step 3).
//   queue-send    a `.send(` call (pg-boss's way to put a job in a queue) appears only in packages/db/src/jobs/: a send
//                 outside it would be a send on a connection of its own, which survives a rollback (note N61).
//   queue-work    a `.work(` call (pg-boss's way to run a handler) appears only in packages/db/src/jobs/worker.ts (sub-step 5a):
//                 the one place that decides how a job runs, how it is logged and how it fails.
//   create-queue  a `createQueue(` call appears only in packages/db/src/jobs/queues.ts, which `ops migrate` runs under the
//                 migration role. Grants cannot enforce it (the runtime role can create a standard queue, note N156), so
//                 this scan is the convention's test.
//
// Comments are removed first, so the code may talk about both. What a text scan cannot see: a call built from
// pieces at run time (`db[name]()`), and a mention inside a string literal, which is flagged like code: reword it
// (there is no inline exception, note N26). A quote inside a regular-expression literal is read as the start of
// a string and can hide what follows it on that line; no file of packages/db/src has one.

export type ScopedRule =
  "transaction" | "read-door" | "pgboss" | "queue-send" | "queue-work" | "create-queue";

export interface ScopedFinding {
  /** Repository-relative path with forward slashes. */
  file: string;
  line: number;
  rule: ScopedRule;
  text: string;
}

const DATABASE_FILE = "packages/db/src/database.ts";
/** The files that may call `.transaction(` once, and the one function of each where that call must be. */
const TRANSACTION_RUNNERS: ReadonlyMap<string, string> = new Map([
  [DATABASE_FILE, "runInTransaction"],
  ["packages/db/src/handle.ts", "inSavepoint"],
]);
/** The files that may mention readOnce: where it is defined and the one place that calls it. */
const READ_DOOR_FILES = new Set(["packages/db/src/handle.ts", "packages/db/src/context.ts"]);

const JOBS_DIR = "packages/db/src/jobs/";
const QUEUES_FILE = "packages/db/src/jobs/queues.ts";
const WORKER_FILE = "packages/db/src/jobs/worker.ts";

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/**
 * The source with every comment replaced by spaces, newlines kept, so a finding has its real line number. String
 * and template literals are skipped as units, so `"//"` inside a string does not start a comment.
 */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    const ch = source[i]!;
    if (two === "//") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (two === "/*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (; i < stop; i++) out += source[i] === "\n" ? "\n" : " ";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== ch) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** The index range of the body of `function <name>`, braces included, or undefined when it is absent. */
function runnerBody(code: string, name: string): [number, number] | undefined {
  const declaration = new RegExp(String.raw`\bfunction\s+${name}\b`).exec(code);
  if (!declaration) return undefined;
  const open = code.indexOf("{", declaration.index);
  if (open === -1) return undefined;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return [open, i];
  }
  return undefined;
}

const TRANSACTION_CALL = /\.\s*transaction\s*\(|\[\s*["'`]transaction["'`]\s*\]\s*\(/g;

export function scanTransactions(file: string, text: string): ScopedFinding[] {
  const code = stripComments(text);
  const runnerName = TRANSACTION_RUNNERS.get(file);
  const runner = runnerName === undefined ? undefined : runnerBody(code, runnerName);
  // The runner may make ONE call. A second one inside it is flagged like any other.
  let allowedLeft = runner ? 1 : 0;
  return [...code.matchAll(TRANSACTION_CALL)]
    .filter((match) => {
      const inside = runner !== undefined && match.index > runner[0] && match.index < runner[1];
      if (inside && allowedLeft > 0) {
        allowedLeft -= 1;
        return false;
      }
      return true;
    })
    .map((match) => ({
      file,
      line: lineOf(code, match.index),
      rule: "transaction",
      text: match[0],
    }));
}

export function scanReadDoor(file: string, text: string): ScopedFinding[] {
  if (READ_DOOR_FILES.has(file)) return [];
  return [...stripComments(text).matchAll(/\breadOnce\b/g)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "read-door",
    text: match[0],
  }));
}

const PGBOSS_IMPORT =
  /\bfrom\s*["'`]pg-boss(?:\/[^"'`]*)?["'`]|\bimport\s*\(\s*["'`]pg-boss|\brequire\s*\(\s*["'`]pg-boss|\bimport\s+["'`]pg-boss/g;

export function scanPgBossImports(file: string, text: string): ScopedFinding[] {
  if (file.startsWith(JOBS_DIR)) return [];
  return [...stripComments(text).matchAll(PGBOSS_IMPORT)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "pgboss",
    text: match[0],
  }));
}

const SEND_CALL = /\.\s*send\s*\(|\[\s*["'`]send["'`]\s*\]\s*\(/g;

export function scanQueueSends(file: string, text: string): ScopedFinding[] {
  if (file.startsWith(JOBS_DIR)) return [];
  return [...stripComments(text).matchAll(SEND_CALL)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "queue-send",
    text: match[0],
  }));
}

const WORK_CALL = /\.\s*work\s*\(|\[\s*["'`]work["'`]\s*\]\s*\(/g;

export function scanQueueWork(file: string, text: string): ScopedFinding[] {
  if (file === WORKER_FILE) return [];
  return [...stripComments(text).matchAll(WORK_CALL)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "queue-work",
    text: match[0],
  }));
}

const CREATE_QUEUE_CALL = /\bcreateQueue\s*\(|\[\s*["'`]createQueue["'`]\s*\]\s*\(/g;

export function scanCreateQueue(file: string, text: string): ScopedFinding[] {
  if (file === QUEUES_FILE) return [];
  return [...stripComments(text).matchAll(CREATE_QUEUE_CALL)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "create-queue",
    text: match[0],
  }));
}

/** Every .ts file of packages/db/src, as repository-relative paths. */
export function scopedLayerFiles(repoRoot: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(`${dir}/${entry.name}`)
        : entry.name.endsWith(".ts")
          ? [`${dir}/${entry.name}`]
          : [],
    );
  return walk("packages/db/src");
}

export function scanScopedLayer(repoRoot: string): ScopedFinding[] {
  return scopedLayerFiles(repoRoot).flatMap((file) => {
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    return [
      ...scanTransactions(file, text),
      ...scanReadDoor(file, text),
      ...scanPgBossImports(file, text),
      ...scanQueueSends(file, text),
      ...scanQueueWork(file, text),
      ...scanCreateQueue(file, text),
    ];
  });
}
