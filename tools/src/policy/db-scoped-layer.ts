import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Two rules of the scoped data layer (data foundation sub-step 5), as text scans over `packages/db/src`, in the
// style of db-sql-rules.ts. Neither can be a lint rule: lint has no types (note N23), and both are about WHERE a
// call may appear, which is a property of the whole package.
//
//   transaction   `.transaction(` appears once in the package, as the one call inside `function runInTransaction` of database.ts
//                 (register row 22). Drizzle's own transaction() leaks the pooled client when BEGIN fails
//                 (issue #6241, note N64); `runInTransaction` checks the client out itself and releases it in
//                 `finally`, so any other transaction would bring the leak back. The computed spelling
//                 `["transaction"](` is the same call and is scanned too.
//   read-door     `readOnce` (handle.ts) is the one way to run a statement with no organization and outside a
//                 transaction. It is imported by `verifyMembership` in context.ts and by nothing else
//                 (register row 23): a second user would be a second unscoped read of tenant tables.
//
// Comments are removed first, so the code may talk about both. What a text scan cannot see: a call built from
// pieces at run time (`db[name]()`), and a mention inside a string literal, which is flagged like code: reword it
// (there is no inline exception, note N26). A quote inside a regular-expression literal is read as the start of
// a string and can hide what follows it on that line; no file of packages/db/src has one.

export type ScopedRule = "transaction" | "read-door";

export interface ScopedFinding {
  /** Repository-relative path with forward slashes. */
  file: string;
  line: number;
  rule: ScopedRule;
  text: string;
}

const DATABASE_FILE = "packages/db/src/database.ts";
/** The files that may mention readOnce: where it is defined and the one place that calls it. */
const READ_DOOR_FILES = new Set(["packages/db/src/handle.ts", "packages/db/src/context.ts"]);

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

/** The index range of the body of `function runInTransaction`, braces included, or undefined when it is absent. */
function runnerBody(code: string): [number, number] | undefined {
  const declaration = /\bfunction\s+runInTransaction\b/.exec(code);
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
  const runner = file === DATABASE_FILE ? runnerBody(code) : undefined;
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
    return [...scanTransactions(file, text), ...scanReadDoor(file, text)];
  });
}
