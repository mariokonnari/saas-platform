import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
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

describe("transaction: `.transaction(` appears once, inside runInTransaction of database.ts (register row 22)", () => {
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
