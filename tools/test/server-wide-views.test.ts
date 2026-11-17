import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkServerWideReads,
  SERVER_WIDE_ALLOWLIST,
  scanServerWideReads,
  serverWideReads,
  type ServerWideRead,
} from "../src/policy/server-wide-views.js";

// Note N277: every test read of pg_locks or pg_stat_activity is restricted to the current database, or is on the allowlist with
// a reason. Every shape has a violating sample and a legitimate one, the limits are pinned as tests so they stay stated, a fixture
// tree on disk proves the file walk, and the real tree is read. The view names in the samples are joined at run time, so this
// file's own source names neither view and is not itself a reader.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const LOCKS = ["pg", "locks"].join("_");
const ACTIVITY = ["pg", "stat", "activity"].join("_");
const THIS_DB = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const FILE = "a.test.ts";
const reads = (source: string) => serverWideReads(FILE, source);
const verdicts = (source: string) =>
  reads(source).map(
    ({ views, filtered }) => `${views.join("+")} ${filtered ? "filtered" : "UNFILTERED"}`,
  );

describe("what the scan flags", () => {
  it.each([
    [`q("SELECT * FROM ${LOCKS} WHERE NOT granted");`, `${LOCKS} UNFILTERED`],
    [`q('SELECT pid FROM ${ACTIVITY}');`, `${ACTIVITY} UNFILTERED`],
    ["q(`SELECT count(*) FROM " + ACTIVITY + " WHERE datname = $1`);", `${ACTIVITY} UNFILTERED`],
    // The CI failure of N277: a relation's locks found through pg_class, which every clone shares by oid.
    [
      "q(`SELECT l.mode FROM " +
        LOCKS +
        " l JOIN pg_class c ON c.oid = l.relation WHERE c.relnamespace = 'audit'::regnamespace AND l.pid <> pg_backend_pid()`);",
      `${LOCKS} UNFILTERED`,
    ],
    // A template whose filter is an unknown `${...}`: unknown text adds no filter.
    ["q(`SELECT 1 FROM " + LOCKS + " WHERE ${where}`);", `${LOCKS} UNFILTERED`],
    // A `let` is not a constant, so it is not read into the template.
    [
      `let W = "datname = current_database()"; q(\`SELECT 1 FROM ${ACTIVITY} WHERE \${W}\`);`,
      `${ACTIVITY} UNFILTERED`,
    ],
    // current_database() that is not compared (only selected) is not a filter.
    [`q("SELECT current_database(), count(*) FROM ${LOCKS}");`, `${LOCKS} UNFILTERED`],
    // Lower case, schema-qualified, and a comma join are reads too.
    [`q("select 1 from pg_catalog.${LOCKS}");`, `${LOCKS} UNFILTERED`],
    [`q("SELECT 1 FROM pg_class c, ${ACTIVITY} a");`, `${ACTIVITY} UNFILTERED`],
    // Both views in one statement, neither restricted.
    [
      `q("SELECT 1 FROM ${LOCKS} l JOIN ${ACTIVITY} a ON a.pid = l.pid WHERE NOT l.granted");`,
      `${LOCKS}+${ACTIVITY} UNFILTERED`,
    ],
  ])("flags %j", (source, expected) => {
    expect(verdicts(source)).toEqual([expected]);
  });

  it("gives the line of the text, and its whitespace collapsed", () => {
    const found = reads(`const a = 1;\n\nq(\`SELECT 1\n   FROM ${LOCKS}\`);`);
    expect(found.map(({ line, text }) => ({ line, text }))).toEqual([
      { line: 3, text: `SELECT 1 FROM ${LOCKS}` },
    ]);
  });
});

describe("what the scan accepts", () => {
  it.each([
    [`q("SELECT 1 FROM ${ACTIVITY} WHERE datname = current_database()");`, `${ACTIVITY} filtered`],
    [`q("SELECT 1 FROM ${ACTIVITY} WHERE current_database() = datname");`, `${ACTIVITY} filtered`],
    [`q("SELECT 1 FROM ${LOCKS} WHERE database = ${THIS_DB}");`, `${LOCKS} filtered`],
    [
      `q("SELECT 1 FROM ${LOCKS} l JOIN ${ACTIVITY} a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()");`,
      `${LOCKS}+${ACTIVITY} filtered`,
    ],
    // The shape of test/support/locks.ts: the filter is a constant of the same file, read into the template.
    [
      `const THIS_DATABASE = "${THIS_DB}";\nq(\`SELECT 1 FROM ${LOCKS} l WHERE l.database = \${THIS_DATABASE}\`);`,
      `${LOCKS} filtered`,
    ],
  ])("accepts %j", (source, expected) => {
    expect(verdicts(source)).toEqual([expected]);
  });

  it("a comment that names a view is not a read, and a file without one has none", () => {
    expect(reads(`// ${LOCKS} is server-wide\n/* ${ACTIVITY} too */\nconst x = 1;`)).toEqual([]);
    expect(reads(`q("SELECT 1 FROM pg_class");`)).toEqual([]);
  });

  it("a test title or a message that mentions a view, not after FROM, JOIN or a comma, is not a read", () => {
    expect(reads(`it("a server-wide read of ${LOCKS} sees both", () => {});`)).toEqual([]);
    expect(reads(`throw new Error("nobody waited in ${ACTIVITY}");`)).toEqual([]);
  });
});

describe("the stated limits (each pinned, so a change of behaviour is seen)", () => {
  it("does not know other server-wide views or functions", () => {
    for (const view of [
      "pg_stat_database",
      "pg_prepared_xacts",
      "pg_database",
      "pg_blocking_pids(1)",
    ]) {
      expect(reads(`q("SELECT * FROM ${view}");`), view).toEqual([]);
    }
  });

  it("does not see a view name that comes from a variable", () => {
    expect(reads("q(`SELECT * FROM ${view}`);")).toEqual([]);
  });

  it("takes any comparison with current_database() as the filter, even one that does not restrict the view", () => {
    expect(verdicts(`q("SELECT 1 FROM ${LOCKS} WHERE 'saas' = current_database()");`)).toEqual([
      `${LOCKS} filtered`,
    ]);
  });

  it("reads a statement split with + piece by piece, so it fails (a false alarm, never a miss)", () => {
    expect(verdicts(`q("SELECT 1 FROM ${LOCKS} " + "WHERE database = ${THIS_DB}");`)).toEqual([
      `${LOCKS} UNFILTERED`,
    ]);
  });
});

describe("the allowlist check", () => {
  const read = (over: Partial<ServerWideRead>): ServerWideRead => ({
    file: "x.test.ts",
    line: 1,
    views: [LOCKS],
    filtered: false,
    text: `SELECT 1 FROM ${LOCKS} WHERE pid = $1`,
    ...over,
  });
  const entry = { file: "x.test.ts", fragment: "pid = $1", count: 1, reason: "r" };

  it("an unfiltered read with no entry is unlisted; a filtered one needs none", () => {
    const result = checkServerWideReads([read({}), read({ filtered: true, line: 2 })], []);
    expect(result.unlisted).toEqual([{ file: "x.test.ts", line: 1, text: read({}).text }]);
    expect(result.wrongCount).toEqual([]);
  });

  it("an entry covers only reads of its file whose text holds its fragment", () => {
    const other = read({ line: 9, text: `SELECT 1 FROM ${LOCKS}` });
    const elsewhere = read({ file: "y.test.ts", line: 3 });
    const result = checkServerWideReads([read({}), other, elsewhere], [entry]);
    expect(result.unlisted.map(({ file, line }) => `${file}:${line}`)).toEqual([
      "x.test.ts:9",
      "y.test.ts:3",
    ]);
    expect(result.wrongCount).toEqual([]);
  });

  it("the count is exact in both directions: a read too many, and an entry whose read is gone", () => {
    expect(checkServerWideReads([read({}), read({ line: 2 })], [entry]).wrongCount).toEqual([
      { file: "x.test.ts", fragment: "pid = $1", expected: 1, actual: 2 },
    ]);
    expect(checkServerWideReads([], [entry]).wrongCount).toEqual([
      { file: "x.test.ts", fragment: "pid = $1", expected: 1, actual: 0 },
    ]);
  });
});

describe("a fixture tree on disk (the file walk)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "server-wide-views-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, source: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), source);
  };
  put("packages/p/test/bad.test.ts", `q("SELECT 1 FROM ${LOCKS}");\n`);
  put(
    "packages/p/test/support/helper.ts",
    `\n\nq("SELECT 1 FROM ${ACTIVITY} WHERE datname = $1");\n`,
  );
  put(
    "apps/a/test/good.test.ts",
    `q("SELECT 1 FROM ${ACTIVITY} WHERE datname = current_database()");\n`,
  );
  put("packages/p/src/not-a-test.ts", `q("SELECT 1 FROM ${LOCKS}");\n`); // production code: out of scope
  put("tools/lint-fixtures/packages/p/test/x.ts", `q("SELECT 1 FROM ${LOCKS}");\n`); // another rule's samples
  put("packages/p/test/node_modules/dep/index.test.js", `q("SELECT 1 FROM ${LOCKS}");\n`); // dependencies

  it("finds the test and support files' unfiltered reads, and nothing outside them", () => {
    const scan = scanServerWideReads(root);
    expect(scan.filesRead).toBe(3);
    expect(
      checkServerWideReads(scan.reads, [])
        .unlisted.map(({ file, line }) => `${file}:${line}`)
        .sort(),
    ).toEqual(["packages/p/test/bad.test.ts:1", "packages/p/test/support/helper.ts:3"]);
    expect(scan.reads.filter((r) => r.filtered).map((r) => r.file)).toEqual([
      "apps/a/test/good.test.ts",
    ]);
  });
});

describe("the real tree", () => {
  const scan = scanServerWideReads(repoRoot);

  it("reads the test and support files, and finds the known readers on both sides", () => {
    expect(scan.filesRead).toBeGreaterThan(200);
    // CONTROL that the scan sees the real readers: both of test/support/locks.ts's helpers pass only through the constant.
    expect(
      scan.reads
        .filter((r) => r.file === "packages/db/test/support/locks.ts")
        .map((r) => r.filtered),
    ).toEqual([true, true]);
    expect(scan.reads.filter((r) => r.filtered).length).toBeGreaterThanOrEqual(11);
    expect(scan.reads.filter((r) => !r.filtered).length).toBe(
      SERVER_WIDE_ALLOWLIST.reduce((sum, { count }) => sum + count, 0),
    );
  });

  it("every read of a server-wide view is restricted to the current database or on the allowlist", () => {
    const { unlisted, wrongCount } = checkServerWideReads(scan.reads);
    expect(unlisted).toEqual([]);
    expect(wrongCount).toEqual([]);
  });

  it("every allowlist entry is unique and carries a reason that is a sentence", () => {
    const keys = SERVER_WIDE_ALLOWLIST.map(({ file, fragment }) => `${file} ${fragment}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { reason } of SERVER_WIDE_ALLOWLIST) {
      expect(reason.length).toBeGreaterThanOrEqual(30);
      expect(reason).not.toMatch(/legacy|old code|todo|temporary/i);
    }
  });
});
