import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  scanCreateQueue,
  scanQueueWork,
  scanPgBossImports,
  scanQueueSends,
  scanReadDoor,
  scanScopedLayer,
  scanTransactions,
  scopedLayerFiles,
  stripComments,
} from "../src/policy/db-scoped-layer.js";

// Two rules of the scoped data layer, as text scans over packages/db/src (data foundation sub-step 5): a
// transaction runs in ONE place (Drizzle's own transaction() leaks a client when BEGIN fails, note N64), and
// `readOnce`, the only unscoped read, is used by `verifyMembership` and by nothing else (register row 23). Each
// has violating samples that must be flagged and legitimate ones that must not (the controls), and the real tree
// must be clean. The samples are in-memory strings: nothing violating exists in the repository.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const real = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const DATABASE = "packages/db/src/database.ts";
const HANDLE = "packages/db/src/handle.ts";
const lines = (findings: { line: number }[]) => findings.map((finding) => finding.line);

describe("stripComments", () => {
  it("blanks line and block comments and keeps every line number", () => {
    const source = "a // one\nb /* two\nthree */ c\nd";
    const stripped = stripComments(source);
    expect(stripped.split("\n")).toHaveLength(4);
    expect(stripped).not.toMatch(/one|two|three/);
    expect(stripped).toMatch(/a\s+\n/);
    expect(stripped.endsWith("d")).toBe(true);
  });

  it("does not read // or /* inside a string or a template as a comment", () => {
    const source =
      "const u = \"http://x\"; const t = `a /* b */ ${1}`; const s = '//'; db.transaction(f);";
    expect(stripComments(source)).toContain("db.transaction(f)");
    expect(stripComments(source)).toContain("http://x");
  });
});

describe("transaction: `.transaction(` appears once inside runInTransaction of database.ts (register row 22) and once inside inSavepoint of handle.ts", () => {
  it.each([
    "await db.transaction(async (tx) => 1);",
    "await tx.transaction(async (inner) => 1);",
    "await drizzle(pool).transaction(run);",
    "await drizzle({ client }).transaction(run);",
    "await db .transaction (run);",
    'await db["transaction"](run);',
    "await db[`transaction`](run);",
    "await db\n  .transaction(run);",
  ])("flags %s in a repository", (text) => {
    expect(scanTransactions("packages/db/src/repositories/projects.ts", text)).toHaveLength(1);
  });

  it("flags it in database.ts too when it is outside runInTransaction", () => {
    const text = [
      "async function runInTransaction(pool) {",
      "  return await drizzle({ client }).transaction(run);",
      "}",
      "export async function sneaky(db) {",
      "  return db.transaction(run);",
      "}",
    ].join("\n");
    const findings = scanTransactions(DATABASE, text);
    expect(lines(findings)).toEqual([5]); // line 2 is the allowed one, line 5 is not
  });

  it("allows the ONE call inside runInTransaction, and flags a second one inside the same function", () => {
    const one =
      "async function runInTransaction(p) {\n  try { return await d.transaction(run); } finally { x(); }\n}";
    expect(scanTransactions(DATABASE, one)).toEqual([]);
    const two = one.replace("finally { x(); }", "finally { d.transaction(other); }");
    expect(lines(scanTransactions(DATABASE, two))).toEqual([2]); // the first is allowed, the second is not
  });

  it("allows nothing in any other file, even one named like the runner's", () => {
    const text = "async function runInTransaction(p) {\n  return d.transaction(run);\n}";
    expect(scanTransactions("packages/db/src/other.ts", text)).toHaveLength(1);
    expect(scanTransactions("packages/db/src/repositories/database.ts", text)).toHaveLength(1);
  });

  it("flags every call of database.ts when the runner is missing (a rename cannot open a hole)", () => {
    expect(
      scanTransactions(DATABASE, "async function other(p) { return d.transaction(run); }"),
    ).toHaveLength(1);
  });

  // Projects step, stop 2: the savepoint helper. handle.ts may call `.transaction(` once, inside `function inSavepoint`.
  it("allows the ONE call inside inSavepoint of handle.ts, and flags a second one inside it", () => {
    const one = "export function inSavepoint(tx, run) {\n  return tx.transaction(run);\n}";
    expect(scanTransactions(HANDLE, one)).toEqual([]);
    const two =
      "export function inSavepoint(tx, run) {\n  tx.transaction(a);\n  return tx.transaction(run);\n}";
    expect(lines(scanTransactions(HANDLE, two))).toEqual([3]);
  });

  it("flags a call in handle.ts outside inSavepoint, and each file allows only its own function's name", () => {
    const outside = [
      "export function inSavepoint(tx, run) {",
      "  return tx.transaction(run);",
      "}",
      "export function other(tx) {",
      "  return tx.transaction(run);",
      "}",
    ].join("\n");
    expect(lines(scanTransactions(HANDLE, outside))).toEqual([5]);
    // The runner's name in handle.ts, and the savepoint's name in database.ts, allow nothing.
    const runnerInHandle = "async function runInTransaction(p) {\n  return d.transaction(run);\n}";
    expect(scanTransactions(HANDLE, runnerInHandle)).toHaveLength(1);
    const savepointInDatabase =
      "export function inSavepoint(tx, run) {\n  return tx.transaction(run);\n}";
    expect(scanTransactions(DATABASE, savepointInDatabase)).toHaveLength(1);
    // And a function named inSavepoint in a repository allows nothing either.
    expect(
      scanTransactions("packages/db/src/repositories/projects.ts", savepointInDatabase),
    ).toHaveLength(1);
  });

  it.each([
    "// await db.transaction(run);",
    "/* db.transaction(run) */",
    "/**\n * Why not drizzle(pool).transaction(...): the client leaks.\n */",
    "const transaction = 1; const t = transaction;",
    "await runInTransaction(pool, run);",
    "const x = { transactions: 1 }.transactions;",
    "await db.transactionLog(run);",
  ])("does not flag %s", (text) => {
    expect(scanTransactions("packages/db/src/repositories/projects.ts", text)).toEqual([]);
  });

  it("reports the line of each call", () => {
    const text = "const a = 1;\n\nawait db.transaction(a);\nawait other.transaction(b);";
    expect(lines(scanTransactions("packages/db/src/x.ts", text))).toEqual([3, 4]);
  });
});

describe("read-door: readOnce is imported by context.ts and by nothing else (register row 23)", () => {
  it.each([
    'import { readOnce } from "../handle.js";',
    "await readOnce(database, (db) => db.select());",
    "export { readOnce };",
  ])("flags %s in a repository", (text) => {
    expect(scanReadDoor("packages/db/src/repositories/projects.ts", text)).toHaveLength(1);
  });

  it.each(["packages/db/src/database.ts", "packages/db/src/email.ts", "packages/db/src/index.ts"])(
    "flags it in %s",
    (file) => {
      expect(scanReadDoor(file, 'import { readOnce } from "./handle.js";')).toHaveLength(1);
    },
  );

  it.each(["packages/db/src/context.ts", "packages/db/src/handle.ts"])(
    "allows it in %s",
    (file) => {
      expect(scanReadDoor(file, "await readOnce(database, use);")).toEqual([]);
    },
  );

  it.each([
    "// readOnce is the door",
    "/* readOnce */",
    "const readOnceMore = 1;",
    "attachReader(db, read);",
  ])("does not flag %s", (text) => {
    expect(scanReadDoor("packages/db/src/repositories/projects.ts", text)).toEqual([]);
  });
});

describe("pgboss, queue-send and create-queue: the queue library stays inside packages/db/src/jobs (sub-step 3)", () => {
  const OUTSIDE = [
    "packages/db/src/database.ts",
    "packages/db/src/repositories/projects.ts",
    "packages/db/src/index.ts",
  ];

  it.each([
    'import { PgBoss } from "pg-boss";',
    "import type { Job } from 'pg-boss';",
    'export { PgBoss } from "pg-boss";',
    'const boss = await import("pg-boss");',
    'const boss = require("pg-boss");',
    'import "pg-boss";',
    'import { x } from "pg-boss/dist/index.js";',
  ])("flags %s outside jobs/", (text) => {
    for (const file of OUTSIDE) expect(scanPgBossImports(file, text)).toHaveLength(1);
  });

  it.each(['import { PgBoss } from "pg-boss";', 'const boss = await import("pg-boss");'])(
    "allows %s inside jobs/",
    (text) => {
      expect(scanPgBossImports("packages/db/src/jobs/sender.ts", text)).toEqual([]);
    },
  );

  it.each([
    'import pg from "pg";',
    'import { x } from "pg-boss-tools";',
    "// import { PgBoss } from 'pg-boss';",
  ])("does not flag %s", (text) => {
    expect(scanPgBossImports("packages/db/src/database.ts", text)).toEqual([]);
  });

  it.each([
    "await boss.send(queue, data);",
    "await this.boss\n  .send(queue, data);",
    'await boss["send"](queue, data);',
  ])("flags a send outside jobs/: %s", (text) => {
    for (const file of OUTSIDE) expect(scanQueueSends(file, text)).toHaveLength(1);
  });

  it("allows a send inside jobs/ and does not flag a function that is only called send", () => {
    expect(scanQueueSends("packages/db/src/jobs/enqueue.ts", "boss.send(a, b);")).toEqual([]);
    expect(scanQueueSends("packages/db/src/database.ts", "const send = 1; sendAll();")).toEqual([]);
  });

  it.each([
    "await boss.createQueue(name);",
    'await boss["createQueue"](name);',
    "createQueue(name)",
  ])("flags %s anywhere but queues.ts", (text) => {
    for (const file of [
      ...OUTSIDE,
      "packages/db/src/jobs/sender.ts",
      "packages/db/src/jobs/layer.ts",
    ]) {
      expect(scanCreateQueue(file, text)).toHaveLength(1);
    }
    expect(scanCreateQueue("packages/db/src/jobs/queues.ts", text)).toEqual([]);
  });

  it.each([
    "await boss.work(name, options, handler);",
    "await this.boss\n  .work(name, handler);",
    'await boss["work"](name, handler);',
  ])("flags a work call anywhere but jobs/worker.ts: %s", (text) => {
    for (const file of [
      ...OUTSIDE,
      "packages/db/src/jobs/sender.ts",
      "packages/db/src/jobs/queues.ts",
    ]) {
      expect(scanQueueWork(file, text)).toHaveLength(1);
    }
    expect(scanQueueWork("packages/db/src/jobs/worker.ts", text)).toEqual([]);
  });

  it("does not flag a name that only contains work, or a mention in a comment", () => {
    expect(
      scanQueueWork(
        "packages/db/src/database.ts",
        "const network = 1; framework(1); // boss.work(a, b)",
      ),
    ).toEqual([]);
  });

  it("the real tree: pg-boss is imported, sent to and used to create queues only where it should be (controls: it IS used there)", () => {
    expect(real("packages/db/src/jobs/worker.ts")).toContain("boss.work(");
    const sender = real("packages/db/src/jobs/sender.ts");
    expect(sender).toContain('from "pg-boss"');
    expect(real("packages/db/src/jobs/enqueue.ts")).toContain(".send(");
    expect(real("packages/db/src/jobs/queues.ts")).toContain("createQueue(");
    for (const file of scopedLayerFiles(repoRoot)) {
      const text = real(file);
      expect(scanPgBossImports(file, text), file).toEqual([]);
      expect(scanQueueSends(file, text), file).toEqual([]);
      expect(scanQueueWork(file, text), file).toEqual([]);
      expect(scanCreateQueue(file, text), file).toEqual([]);
    }
  });

  it("a real source file copied with a violation added is flagged: a send in database.ts, a work call in queues.ts, a createQueue in sender.ts, an import in context.ts", () => {
    const queuesFile = "packages/db/src/jobs/queues.ts";
    expect(
      scanQueueWork(
        queuesFile,
        `${real(queuesFile)}
export const bad = (b: any) => b.work("q", async () => []);
`,
      ),
    ).toHaveLength(1);
    expect(
      scanQueueSends(
        DATABASE,
        `${real(DATABASE)}
export const bad = (b: any) => b.send("q", {});
`,
      ),
    ).toHaveLength(1);
    const sender = "packages/db/src/jobs/sender.ts";
    expect(
      scanCreateQueue(
        sender,
        `${real(sender)}
export const bad = (b: any) => b.createQueue("q");
`,
      ),
    ).toHaveLength(1);
    const context = "packages/db/src/context.ts";
    expect(
      scanPgBossImports(
        context,
        `import { PgBoss } from "pg-boss";
${real(context)}`,
      ),
    ).toHaveLength(1);
  });
});

describe("the real tree", () => {
  it("is clean", () => {
    expect(scanScopedLayer(repoRoot)).toEqual([]);
  });

  it("is read from a real list of files (so an empty list cannot pass)", () => {
    const files = scopedLayerFiles(repoRoot);
    for (const expected of [
      DATABASE,
      "packages/db/src/context.ts",
      "packages/db/src/handle.ts",
      "packages/db/src/email.ts",
      "packages/db/src/repositories/projects.ts",
    ]) {
      expect(files).toContain(expected);
    }
  });

  it("database.ts has exactly one `.transaction(` and it is inside the runner (the control for the scan)", () => {
    const code = stripComments(real(DATABASE));
    expect(code.match(/\.transaction\(/g)).toHaveLength(1);
    expect(code).toMatch(/function runInTransaction[\s\S]*\.transaction\(/);
  });

  it("handle.ts has exactly one `.transaction(` and it is inside inSavepoint (the control for the second allowance)", () => {
    const code = stripComments(real(HANDLE));
    expect(code.match(/\.transaction\(/g)).toHaveLength(1);
    expect(code).toMatch(/function inSavepoint[\s\S]*\.transaction\(/);
    const text = `${real(HANDLE)}\nexport const bypass = (tx: any) => tx.transaction(async () => 1);\n`;
    expect(scanTransactions(HANDLE, text)).toHaveLength(1);
  });

  it("a real source file copied with a violation added is flagged: a second transaction in database.ts", () => {
    const text = `${real(DATABASE)}\nexport async function bypass(db: unknown) {\n  return (db as any).transaction(async () => 1);\n}\n`;
    const findings = scanTransactions(DATABASE, text);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.text).toMatch(/transaction/);
  });

  it("a real repository copied with a transaction added is flagged", () => {
    const file = "packages/db/src/repositories/projects.ts";
    const text = `${real(file)}\nexport const bad = (tx: any) => tx.transaction(async () => 1);\n`;
    expect(scanTransactions(file, text)).toHaveLength(1);
  });

  it("a real repository copied with an import of readOnce added is flagged", () => {
    const file = "packages/db/src/repositories/projects.ts";
    const text = `import { readOnce } from "../handle.js";\n${real(file)}`;
    expect(scanReadDoor(file, text)).toHaveLength(1);
  });
});
