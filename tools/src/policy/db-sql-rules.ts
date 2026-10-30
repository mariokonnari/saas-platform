import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Three data-layer rules recorded from the runnable spike (decision notes N57 to N59 and N66, landing row
// "Data-layer rules from the spike"), enforced as text scans over the SQL that packages/db ships: its source
// (`src/**/*.ts`) and its reviewed migrations (`drizzle/*.sql`). Each has a known reason in a reproduced
// failure, and none can be written as a lint rule without type information (note N23), so they are scans,
// in the style of tools/src/policy/no-drizzle-push.ts.
//
//   session-lock   no session-level advisory lock. A lock taken with `pg_advisory_lock` outlives the
//                  transaction and stays on the idle pooled connection (N59, shown). Only the `_xact_`
//                  functions are allowed.
//   session-set    no plain `SET`. `SET lock_timeout` (and any other parameter) leaks to the next user of a
//                  pooled connection (N59, shown). Only `SET LOCAL` is allowed, and `SET TRANSACTION` and
//                  `SET CONSTRAINTS`, which are transaction-scoped by definition. `set_config(..., false)`
//                  is the same thing spelled as a function.
//   index-where    the predicate of an index `.where(...)` is written with the `sql` tag, never `eq()` or
//                  another operator: Drizzle emits a `$1` placeholder for those and PostgreSQL refuses the
//                  migration (issue #4790, reproduced on 0.45.4, N57). Stricter than the issue: any
//                  predicate that is not an `sql` literal is flagged.
//
// What a text scan cannot see: SQL built at run time from pieces, a statement split over two string literals
// (the second one then starts with SET), and a mention inside a comment, which is flagged like code. There is
// no inline exception (note N26): reword the comment. packages/db/test and packages/db/spike are out of scope
// on purpose: the spike's controls use session-level locks and a plain SET to show what they do.

export type SqlRule = "session-lock" | "session-set" | "index-where";

export interface SqlFinding {
  file: string;
  line: number;
  rule: SqlRule;
  text: string;
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** The longest-living kinds: `pg_advisory_lock`, `_shared`, `pg_try_...`, `pg_advisory_unlock`, `_unlock_all`. */
const SESSION_LOCK = /\bpg_(?:try_)?advisory_(?:unlock|lock)(?:_all|_shared)?\b/gi;

export function scanSessionLocks(file: string, text: string): SqlFinding[] {
  return [...text.matchAll(SESSION_LOCK)].map((match) => ({
    file,
    line: lineOf(text, match.index),
    rule: "session-lock",
    text: match[0],
  }));
}

/** A string, a template string or a quoted identifier: where SQL text lives in a .ts file. */
const LITERAL = /`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;

/** A statement that starts with SET and is neither LOCAL, TRANSACTION nor CONSTRAINTS. */
const SESSION_SET_START =
  /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*SET\s+(?!(?:LOCAL|TRANSACTION|CONSTRAINTS)\b)\S+/i;
const SET_CONFIG_SESSION = /\bset_config\s*\([^()]*,\s*false\s*\)/gi;

/** Splits SQL text into statements and keeps each with its offset, so a finding has a line number. */
function statements(text: string): { start: number; body: string }[] {
  const parts: { start: number; body: string }[] = [];
  let start = 0;
  for (const piece of text.split(";")) {
    parts.push({ start, body: piece });
    start += piece.length + 1;
  }
  return parts;
}

function sessionSetIn(file: string, text: string, offset: number, whole: string): SqlFinding[] {
  const found: SqlFinding[] = [];
  for (const statement of statements(text)) {
    const match = SESSION_SET_START.exec(statement.body);
    if (match) {
      // The match ends with `SET <parameter>`: point at that keyword, not at a comment above it.
      const keyword = match[0].search(/SET\s+\S+$/i);
      found.push({
        file,
        line: lineOf(whole, offset + statement.start + keyword),
        rule: "session-set",
        text: match[0].slice(keyword),
      });
    }
  }
  for (const match of text.matchAll(SET_CONFIG_SESSION)) {
    found.push({
      file,
      line: lineOf(whole, offset + match.index),
      rule: "session-set",
      text: match[0],
    });
  }
  return found;
}

/** `kind` says where the SQL lives: a whole .sql file, or the string literals of a .ts file. */
export function scanSessionSet(file: string, text: string, kind: "ts" | "sql"): SqlFinding[] {
  if (kind === "sql") return sessionSetIn(file, text, 0, text);
  return [...text.matchAll(LITERAL)].flatMap((literal) =>
    sessionSetIn(file, literal[0].slice(1, -1), literal.index + 1, text),
  );
}

/** The text between the parenthesis that opens at `open` and its match, or undefined if it never closes. */
function balanced(text: string, open: number): string | undefined {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return undefined;
}

/**
 * Every index definition (`index(...)` or `uniqueIndex(...)`) and the chain after it, up to the comma or
 * bracket that ends the table-extras entry. A `.where(...)` in that chain must start with the `sql` tag.
 */
export function scanIndexPredicates(file: string, text: string): SqlFinding[] {
  const found: SqlFinding[] = [];
  for (const start of text.matchAll(/(?<![\w$.])(?:uniqueIndex|index)\s*\(/g)) {
    // Walk the chain: name(...) then .on(...) .where(...) .using(...) and so on, each with balanced parentheses.
    let cursor = start.index + start[0].length - 1;
    for (;;) {
      const args = balanced(text, cursor);
      if (args === undefined) break;
      cursor += args.length + 2;
      const next = /^\s*\.\s*(\w+)\s*\(/.exec(text.slice(cursor));
      if (!next) break;
      const open = cursor + next[0].length - 1;
      if (next[1] === "where") {
        const predicate = balanced(text, open) ?? "";
        if (!/^\s*sql\s*`/.test(predicate)) {
          found.push({
            file,
            line: lineOf(text, open),
            rule: "index-where",
            text: predicate.trim().slice(0, 60),
          });
        }
      }
      cursor = open;
    }
  }
  return found;
}

function listFiles(dir: string, extension: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !file.split(path.sep).includes("node_modules"))
    .sort();
}

/** What the scans cover: the source and the reviewed migrations of packages/db. */
export function dbSqlFiles(repoRoot: string): { ts: string[]; sql: string[] } {
  const db = path.join(repoRoot, "packages", "db");
  return {
    ts: listFiles(path.join(db, "src"), ".ts"),
    sql: listFiles(path.join(db, "drizzle"), ".sql"),
  };
}

export function scanDbSql(repoRoot: string): SqlFinding[] {
  const { ts, sql } = dbSqlFiles(repoRoot);
  const rel = (file: string) => path.relative(repoRoot, file).split(path.sep).join("/");
  return [
    ...ts.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return [
        ...scanSessionLocks(rel(file), text),
        ...scanSessionSet(rel(file), text, "ts"),
        ...scanIndexPredicates(rel(file), text),
      ];
    }),
    ...sql.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return [...scanSessionLocks(rel(file), text), ...scanSessionSet(rel(file), text, "sql")];
    }),
  ];
}
