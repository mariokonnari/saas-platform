import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isTestFile, listSourceFiles } from "./test-secret-literals.js";

// Note N277: `pg_locks` and `pg_stat_activity` show every database on the server, and the test databases are clones of one
// template, so they share oids. A test that reads either view without restricting it to the CURRENT database also reads the
// other test files running at the same moment: it passed locally and failed in CI when another file held a lock at that instant.
// This scan reads the AST of every test and support file and finds each SQL text that reads one of the two views (the view after
// FROM, JOIN or a comma; a test title or a message that only mentions a view is not a read); the text
// passes when it compares something with `current_database()` (`datname = current_database()`, or `pg_locks.database =` the
// oid of `pg_database WHERE datname = current_database()`). Every other read must be on the allowlist below, with a reason.
//
// A "SQL text" is one string literal or one template literal. A `${NAME}` inside a template is read through a `const NAME = "..."`
// of the same file (test/support/locks.ts builds its filter that way); any other `${...}` is unknown text and adds no filter.
//
// What it CANNOT see (a stated limit, note N277): any other server-wide view or function (`pg_stat_database`, `pg_prepared_xacts`,
// `pg_database`, `pg_roles`, `pg_blocking_pids()`, `pg_stat_get_activity()`, ...); a view name that comes from a variable, an import
// or a `+`; SQL outside test and support files (`packages/*/src`, scripts, `.sql` files); and whether the comparison it found filters
// the view it found: `current_database()` compared anywhere in the same text is taken as the filter, so a filter on another part of a
// query passes. A statement split with `+` is read piece by piece, so it fails (a false alarm, never a miss). It is a rule about this
// repository's habits, not a SQL parser.

/** A view where SQL reads a relation: after FROM, JOIN or a comma, in any case, `pg_catalog.` allowed. Prose that names a view is not a read. */
const VIEW = /(?:\bfrom|\bjoin|,)\s*(?:pg_catalog\.)?(pg_locks|pg_stat_activity)\b/gi;
const CURRENT_DATABASE = /=\s*current_database\(\)|current_database\(\)\s*=/;

/**
 * The deliberate readers that do not filter on the current database. `fragment` is a piece of the statement's text (whitespace
 * collapsed to one space) that tells it apart from any other read in the file; `count` is exact, so a new read in one of these
 * files fails unless it matches an entry, and an entry whose read is gone fails too. A reason says why the read must not be
 * restricted to the current database; "old code" is not one.
 */
export const SERVER_WIDE_ALLOWLIST: readonly AllowedServerWideRead[] = [
  {
    file: "packages/db/test/advisory-lock.test.ts",
    fragment: "NOT granted AND pid = $1",
    count: 1,
    reason:
      "Filtered by the pid of the backend this test opened and is waiting on: one session, in this database.",
  },
  {
    file: "packages/db/test/audit-read.test.ts",
    fragment: "l.pid <> pg_backend_pid() ORDER BY 1, 2",
    count: 1,
    reason:
      "The CONTROL of note N277's test: the old server-wide query, read on purpose to show that it sees another clone's lock.",
  },
  {
    file: "packages/db/test/audit-read.test.ts",
    fragment: "FROM pg_locks WHERE NOT granted",
    count: 1,
    reason:
      "The CONTROL of note N277's test: a server-wide count of waiters, read on purpose to show the other clone's waiter exists.",
  },
  {
    file: "packages/db/test/bootstrap-lock.test.ts",
    fragment: "datname = 'postgres'",
    count: 1,
    reason:
      "The bootstrap lock is an advisory lock taken in the postgres database, not in a clone; the read names that database.",
  },
  {
    file: "packages/db/test/harness.test.ts",
    fragment: "WHERE datname = $1 AND backend_type = 'client backend'",
    count: 1,
    reason:
      "Counts the sessions of one named clone from an observer connected elsewhere; the clone is named, not current.",
  },
  {
    file: "packages/db/test/harness.test.ts",
    fragment: "AND classid = $2::int AND objid = $3::int",
    count: 1,
    reason:
      "The harness barrier: an advisory lock keyed by the test's own classid and objid, waited on by several processes at once.",
  },
  {
    file: "packages/db/test/support/database.ts",
    fragment: "WHERE datname = $1 AND backend_type = 'client backend'",
    count: 1,
    reason:
      "The leak check of one named throwaway database, run from the admin connection elsewhere.",
  },
  {
    file: "packages/db/test/support/database.ts",
    fragment: "WHERE datname = ANY($1::text[])",
    count: 1,
    reason:
      "The leak report of the named throwaway databases, run from the admin connection elsewhere.",
  },
  {
    file: "packages/db/test/support/database.ts",
    fragment: "WHERE a.datname = d.datname",
    count: 1,
    reason:
      "The sweep counts the sessions of every throwaway database by its own name: it must see the whole server.",
  },
  {
    file: "packages/db/test/support/harness.ts",
    fragment: "WHERE a.datname = d.datname",
    count: 1,
    reason:
      "The harness sweep counts the sessions of every template and clone by its own name: it must see the whole server.",
  },
  {
    file: "packages/db/test/throwaway-sweep.test.ts",
    fragment: "WHERE a.datname = d.datname",
    count: 1,
    reason:
      "The test's own cleanup counts the sessions of its leftovers by their own names: it must see the whole server.",
  },
];

export interface AllowedServerWideRead {
  file: string;
  fragment: string;
  count: number;
  reason: string;
}

export interface ServerWideRead {
  file: string;
  line: number;
  /** The views it names, in order of first appearance. */
  views: string[];
  /** Whether the text compares something with current_database(). */
  filtered: boolean;
  /** The statement with whitespace collapsed (a test file's SQL, never a value). */
  text: string;
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

export function serverWideReads(file: string, source: string): ServerWideRead[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  // `const NAME = "..."` anywhere in the file, for the `${NAME}` of a template.
  const constants = new Map<string, string>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0) {
      for (const declaration of node.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer !== undefined &&
          (ts.isStringLiteral(declaration.initializer) ||
            ts.isNoSubstitutionTemplateLiteral(declaration.initializer))
        ) {
          constants.set(declaration.name.text, declaration.initializer.text);
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(tree);

  const found: ServerWideRead[] = [];
  const consider = (node: ts.Node, text: string) => {
    const views = [...new Set([...text.matchAll(VIEW)].map((match) => match[1]!.toLowerCase()))];
    if (views.length === 0) return;
    found.push({
      file,
      line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
      views,
      filtered: CURRENT_DATABASE.test(text),
      text: collapse(text),
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      consider(node, node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const text =
        node.head.text +
        node.templateSpans
          .map((span) => {
            const named = ts.isIdentifier(span.expression)
              ? constants.get(span.expression.text)
              : undefined;
            return (named ?? "${...}") + span.literal.text;
          })
          .join("");
      consider(node, text);
      // The parts of the template are not texts of their own; what is inside a `${...}` may be.
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** What the allowlist does not cover: unfiltered reads that match no entry, and entries whose number of matching reads is not their count. */
export function checkServerWideReads(
  reads: readonly ServerWideRead[],
  allowlist: readonly AllowedServerWideRead[] = SERVER_WIDE_ALLOWLIST,
): {
  unlisted: { file: string; line: number; text: string }[];
  wrongCount: { file: string; fragment: string; expected: number; actual: number }[];
} {
  const matches = (entry: AllowedServerWideRead, read: ServerWideRead) =>
    read.file === entry.file && read.text.includes(entry.fragment);
  const unfiltered = reads.filter((read) => !read.filtered);
  return {
    unlisted: unfiltered
      .filter((read) => !allowlist.some((entry) => matches(entry, read)))
      .map(({ file, line, text }) => ({ file, line, text })),
    wrongCount: allowlist
      .map((entry) => ({
        file: entry.file,
        fragment: entry.fragment,
        expected: entry.count,
        actual: unfiltered.filter((read) => matches(entry, read)).length,
      }))
      .filter(({ expected, actual }) => expected !== actual),
  };
}

export function scanServerWideReads(repoRoot: string): {
  reads: ServerWideRead[];
  filesRead: number;
} {
  const files = listSourceFiles(repoRoot).filter(isTestFile);
  return {
    reads: files.flatMap((file) =>
      serverWideReads(file, readFileSync(path.join(repoRoot, file), "utf8")),
    ),
    filesRead: files.length,
  };
}
