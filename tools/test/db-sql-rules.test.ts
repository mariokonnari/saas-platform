import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  dbSqlFiles,
  scanDbSql,
  scanIndexPredicates,
  scanSessionLocks,
  scanSessionSet,
} from "../src/policy/db-sql-rules.js";

// The data-layer rules recorded from the spike (notes N57 to N59, N66), as text scans over packages/db/src and
// packages/db/drizzle (data foundation sub-step 2). Every rule has violating samples that must be flagged and
// legitimate ones that must not (the controls), and the real tree must be clean. The samples are in-memory
// strings: nothing violating exists in the repository.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const lines = (findings: { line: number }[]) => findings.map((finding) => finding.line);

describe("session-level advisory locks are banned (N59: they outlive the transaction on a pooled connection)", () => {
  it.each([
    "select pg_advisory_lock(1)",
    "SELECT PG_ADVISORY_LOCK(1)",
    "select pg_advisory_lock_shared(1)",
    "select pg_try_advisory_lock(1)",
    "select pg_try_advisory_lock_shared(1, 2)",
    "select pg_advisory_unlock(1)",
    "select pg_advisory_unlock_shared(1)",
    "select pg_advisory_unlock_all()",
    "await tx.execute(sql`select pg_advisory_lock(${key})`);",
  ])("flags %s", (text) => {
    expect(scanSessionLocks("x.ts", text)).toHaveLength(1);
  });

  it.each([
    "select pg_advisory_xact_lock(1)",
    "select pg_advisory_xact_lock_shared(1)",
    "select pg_try_advisory_xact_lock(1)",
    "select pg_try_advisory_xact_lock_shared(1, 2)",
    "const pg_advisory_locks = 1;",
    "select advisory_lock(1)",
  ])("allows %s", (text) => {
    expect(scanSessionLocks("x.ts", text)).toEqual([]);
  });

  it("reports the line", () => {
    expect(lines(scanSessionLocks("x.sql", "a\nb\nselect pg_advisory_lock(1);"))).toEqual([3]);
  });
});

describe("a plain SET is banned, SET LOCAL is the only form (N59: a plain SET leaks to the next user of the connection)", () => {
  it.each([
    "SET lock_timeout = '1s';",
    "set lock_timeout to '1s'",
    "SET statement_timeout = 0",
    "SET search_path TO other",
    "SET ROLE saas_migration",
    "SET SESSION lock_timeout = '1s'",
    "-- a comment first\nSET lock_timeout = '1s';",
    "BEGIN; SET lock_timeout = '1s'; COMMIT;",
    "select 1;\nSET idle_in_transaction_session_timeout = 1000;",
  ])("flags %j in a .sql file", (text) => {
    expect(scanSessionSet("x.sql", text, "sql")).toHaveLength(1);
  });

  it.each([
    "SET LOCAL lock_timeout = '1s';",
    "set local lock_timeout to '1s'",
    "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
    "SET CONSTRAINTS ALL DEFERRED;",
    "UPDATE memberships SET role = 'admin' WHERE id = 1;",
    "update memberships\n  set role = 'admin'\n where id = 1;",
    "UPDATE t SET a = 1, b = 2;",
    "select set_config('app.x', 'y', true)",
    "select 1 as offset_set",
  ])("allows %j in a .sql file", (text) => {
    expect(scanSessionSet("x.sql", text, "sql")).toEqual([]);
  });

  it("flags set_config(..., false), the function spelling of a plain SET", () => {
    expect(
      scanSessionSet("x.sql", "select set_config('lock_timeout', '1s', false);", "sql"),
    ).toHaveLength(1);
    expect(
      scanSessionSet("x.ts", "sql`select set_config('lock_timeout', '1s', false)`", "ts"),
    ).toHaveLength(1);
  });

  it("in a .ts file it reads string and template literals, not the code around them", () => {
    expect(
      scanSessionSet("x.ts", "await tx.execute(sql`SET lock_timeout = '1s'`);", "ts"),
    ).toHaveLength(1);
    expect(
      scanSessionSet("x.ts", 'await client.query("SET statement_timeout = 0");', "ts"),
    ).toHaveLength(1);
    expect(
      scanSessionSet("x.ts", "await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);", "ts"),
    ).toEqual([]);
    // The query builder's own .set() is a method call, not SQL text.
    expect(
      scanSessionSet("x.ts", "await db.update(t).set({ role: 'admin' }).where(w);", "ts"),
    ).toEqual([]);
    expect(scanSessionSet("x.ts", "sql`UPDATE t SET role = ${role}`", "ts")).toEqual([]);
  });

  it("reports the line of the SET, not of a comment above it", () => {
    expect(
      lines(scanSessionSet("x.sql", "select 1;\n-- note\n-- note\nSET lock_timeout = 1;", "sql")),
    ).toEqual([4]);
    expect(
      lines(scanSessionSet("x.ts", "const a = 1;\nconst b = sql`\nSET lock_timeout = 1`;", "ts")),
    ).toEqual([3]);
  });
});

describe("an index predicate is an sql literal, never eq() (issue #4790: Drizzle writes a $1 placeholder)", () => {
  it.each([
    'uniqueIndex("n").on(t.a).where(eq(t.status, "open"))',
    'index("n").on(t.a).where(and(eq(t.a, 1), eq(t.b, 2)))',
    'uniqueIndex("n").on(t.a, t.b).where(isNull(t.deletedAt))',
    'uniqueIndex("n").on(t.a).where(ne(t.status, "done"))',
    'uniqueIndex("n")\n  .on(t.a)\n  .where(inArray(t.status, ["a", "b"]))',
    'uniqueIndex("n").on(t.a).using("btree").where(eq(t.a, 1))',
  ])("flags %j", (text) => {
    expect(scanIndexPredicates("schema.ts", text)).toHaveLength(1);
  });

  it.each([
    "uniqueIndex(\"n\").on(t.a).where(sql`${t.status} = 'open'`)",
    'uniqueIndex("n")\n  .on(t.a)\n  .where(sql`${t.deleted_at} is null`)',
    'uniqueIndex("n").on(sql`lower(${t.email})`)',
    'index("n").on(t.a)',
    // The query builder's where() is not an index.
    "await db.select().from(t).where(eq(t.a, 1));",
    'pgTable("t", {}, (t) => [uniqueIndex("n").on(t.a).where(sql`${t.a} > 0`), unique("u").on(t.b)])',
  ])("allows %j", (text) => {
    expect(scanIndexPredicates("schema.ts", text)).toEqual([]);
  });

  it("finds the bad one among good ones, with its line", () => {
    const text = [
      "export const t = pgTable('t', {}, (t) => [",
      "  uniqueIndex('good').on(t.a).where(sql`${t.a} > 0`),",
      "  uniqueIndex('bad').on(t.b).where(eq(t.b, 1)),",
      "]);",
    ].join("\n");
    expect(lines(scanIndexPredicates("schema.ts", text))).toEqual([3]);
  });
});

describe("the real packages/db source and migrations are clean", () => {
  it("covers the real files (so a clean result is not an empty scan)", () => {
    const { ts, sql } = dbSqlFiles(repoRoot);
    const names = ts.map((file) => path.relative(repoRoot, file).split(path.sep).join("/"));
    expect(names).toContain("packages/db/src/jobs/enqueue.ts");
    expect(names).toContain("packages/db/src/migrate.ts");
    expect(sql.map((file) => path.basename(file))).toContain("0000_baseline.sql");
  });

  it("has no finding", () => {
    expect(scanDbSql(repoRoot)).toEqual([]);
  });

  it("scans both the source and the migrations of a repository layout (a scratch copy, not the real tree)", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "saas-sql-rules-"));
    try {
      mkdirSync(path.join(root, "packages", "db", "src", "nested"), { recursive: true });
      mkdirSync(path.join(root, "packages", "db", "drizzle"), { recursive: true });
      const put = (file: string, text: string) =>
        writeFileSync(path.join(root, "packages", "db", file), text);
      put("src/nested/a.ts", 'export const a = "SET lock_timeout = 1";');
      put("src/b.ts", "export const b = sql`select pg_advisory_lock(1)`;");
      put("src/c.ts", 'export const c = uniqueIndex("n").on(t.a).where(eq(t.a, 1));');
      put("drizzle/0001.sql", "select pg_advisory_lock(1);\nSET lock_timeout = 1;");
      const found = scanDbSql(root)
        .map((finding) => `${finding.file} ${finding.rule}`)
        .sort();
      expect(found).toEqual([
        "packages/db/drizzle/0001.sql session-lock",
        "packages/db/drizzle/0001.sql session-set",
        "packages/db/src/b.ts session-lock",
        "packages/db/src/c.ts index-where",
        "packages/db/src/nested/a.ts session-set",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("flags a violation added to a copy of a real source file (the control on real text)", () => {
    const real = readFileSync(path.join(repoRoot, "packages/db/src/jobs/enqueue.ts"), "utf8");
    const mutated = `${real}\nexport const bad = sql\`select pg_advisory_lock(1)\`;\nexport const bad2 = "SET lock_timeout = 1";\n`;
    expect(scanSessionLocks("enqueue.ts", real)).toEqual([]);
    expect(scanSessionLocks("enqueue.ts", mutated)).toHaveLength(1);
    expect(scanSessionSet("enqueue.ts", real, "ts")).toEqual([]);
    expect(scanSessionSet("enqueue.ts", mutated, "ts")).toHaveLength(1);
  });
});

// Data foundation sub-step 7 (note N140). The scan above covers packages/db/src and packages/db/drizzle, the code that
// ships, where a session-level advisory lock is banned because on a POOLED connection it outlives the transaction
// (note N59). The test harness takes one on purpose: a lock on a dedicated client that is closed, not returned. That is
// not a violation, because test support is outside the scan; but "outside the scan" must not become "anywhere", so the
// files of packages/db/test that mention a session lock are held to this list, each with its reason, and the bootstrap
// lock itself is held to the one file.
describe("session-level locks outside the shipped code (the bootstrap lock of the harness, note N140)", () => {
  const testRoot = path.join(repoRoot, "packages", "db", "test");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(path.join(dir, entry.name))
        : entry.name.endsWith(".ts")
          ? [path.join(dir, entry.name)]
          : [],
    );
  const relative = (file: string) => path.relative(repoRoot, file).replaceAll("\\", "/");
  const testFiles = walk(testRoot);
  const read = (file: string) => readFileSync(file, "utf8");

  it("only these files of packages/db/test mention a session-level advisory lock, and a new one fails here", () => {
    const found = testFiles
      .filter((file) => scanSessionLocks(relative(file), read(file)).length > 0)
      .map(relative)
      .sort();
    expect(found).toEqual([
      "packages/db/test/advisory-lock.test.ts", // the evidence of note N59: a session lock on a pooled connection leaks
      "packages/db/test/bootstrap-lock.test.ts", // asks whether the bootstrap lock is held, with try-lock and unlock
      "packages/db/test/harness.test.ts", // the proof of the connection cap (step c2) holds sessions with locks
      "packages/db/test/support/cap-hold.ts", // the body of every file of that proof
      "packages/db/test/support/harness.ts", // the bootstrap lock: one dedicated client on the database postgres
    ]);
  });

  it("the bootstrap lock is taken in one place: withBootstrapLock is defined and called only in the harness's own file", () => {
    const supportFiles = testFiles.filter((file) =>
      relative(file).startsWith("packages/db/test/support/"),
    );
    const users = supportFiles
      .filter((file) => /\bwithBootstrapLock\b/.test(read(file)))
      .map(relative);
    expect(users).toEqual(["packages/db/test/support/harness.ts"]);
    // And nothing the application ships knows about it.
    for (const file of dbSqlFiles(repoRoot).ts) {
      expect(read(file), file).not.toMatch(/withBootstrapLock|harness-bootstrap/);
    }
  });

  it("the scan of the shipped code does not read test support, which is why the harness lock is not a violation", () => {
    const scanned = [...dbSqlFiles(repoRoot).ts, ...dbSqlFiles(repoRoot).sql];
    expect(scanned.length).toBeGreaterThan(10);
    expect(scanned.some((file) => file.replaceAll("\\", "/").includes("packages/db/test"))).toBe(
      false,
    );
    expect(scanDbSql(repoRoot)).toEqual([]); // and the shipped code is clean, with the harness lock in place
  });

  it("control: the same lock written in a file of packages/db/src IS flagged", () => {
    const lock = 'await client.query("SELECT pg_advisory_lock(hashtext($1))", ["x"]);';
    expect(scanSessionLocks("packages/db/src/database.ts", lock)).toHaveLength(1);
    expect(scanSessionLocks("packages/db/test/support/harness.ts", lock)).toHaveLength(1); // the text is the same; where it lives is what the scan scope decides
  });
});
