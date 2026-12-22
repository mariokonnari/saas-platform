import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

// Decision note N26 and N71: an exception to the in-package raw-SQL boundaries is a scoped block in
// eslint.config.js for one exact file, with a reason and a row in the exceptions register of the brief.
// This test reads the table the config builds those blocks from (DB_EXCEPTIONS) and checks it against
// the repository, so an exception cannot be widened, left stale or added without its register row.
//
// What it does NOT check: that a new file under packages/db/src which needs an exception gets one (the
// normal lint run fails on it), or that the register row's wording is a good reason (review does that).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const IN_PACKAGE_TAGS = ["boundary:raw-sql", "boundary:connection", "boundary:raw-call"];
// The first ESLint run in a process loads the whole config and the TypeScript parser: about 1 s on a warm
// machine, but it timed out at the 5 s default on a cold start while another test file ran beside it.
// That cold start runs in the beforeAll hook below, which keeps its own limit; the tests use the workspace's default (note N334).

interface DbException {
  file: string;
  lifts: string[];
  register: number;
  reason: string;
}

let exceptions: DbException[];
let register: Map<number, string>;
let eslint: ESLint;

/** The rows of the exceptions register table in the brief, keyed by their number. */
function registerRows(brief: string): Map<number, string> {
  const start = brief.indexOf("## Exceptions register");
  const end = brief.indexOf("## ADR index");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const rows = new Map<number, string>();
  for (const line of brief.slice(start, end).split("\n")) {
    const match = /^\|\s*(\d+)\s*\|/.exec(line);
    if (match) rows.set(Number(match[1]), line);
  }
  return rows;
}

beforeAll(async () => {
  const config = (await import(pathToFileURL(path.join(repoRoot, "eslint.config.js")).href)) as {
    DB_EXCEPTIONS: DbException[];
  };
  exceptions = config.DB_EXCEPTIONS;
  register = registerRows(readFileSync(path.join(repoRoot, "docs", "project-brief.md"), "utf8"));
  eslint = new ESLint({ cwd: repoRoot });
}, 60_000);

describe("packages/db/src raw-SQL exceptions (decision note N71)", () => {
  it("has the nineteen registered modules", () => {
    expect(exceptions.map((e) => e.file).sort()).toEqual([
      "packages/db/src/audit-erasure.ts",
      "packages/db/src/audit-maintenance.ts",
      "packages/db/src/database.ts",
      "packages/db/src/email.ts",
      "packages/db/src/jobs/enqueue.ts",
      "packages/db/src/jobs/install.ts",
      "packages/db/src/migrate.ts",
      "packages/db/src/repositories/audit.ts",
      "packages/db/src/repositories/auth-tokens.ts",
      "packages/db/src/repositories/credentials.ts",
      "packages/db/src/repositories/demo.ts",
      "packages/db/src/repositories/invitations.ts",
      "packages/db/src/repositories/projects.ts",
      "packages/db/src/repositories/rate-limits.ts",
      "packages/db/src/repositories/sessions.ts",
      "packages/db/src/roles/bootstrap.ts",
      "packages/db/src/runtime-identity.ts",
      "packages/db/src/schema/tables.ts",
      "packages/db/src/storage-size.ts",
    ]);
  });

  it("names every file exactly: no glob, no folder, one entry per file", () => {
    for (const { file } of exceptions) {
      expect(file, file).toMatch(/^packages\/db\/src\/[\w./-]+\.ts$/);
      expect(file, file).not.toMatch(/[*?{}[\]!]/);
      expect(existsSync(path.join(repoRoot, file)), `${file} exists`).toBe(true);
    }
    expect(new Set(exceptions.map((e) => e.file)).size).toBe(exceptions.length);
  });

  it("gives every exception a reason, lifts only known rules, and never lifts them all", () => {
    for (const { file, lifts, reason } of exceptions) {
      expect(reason.trim().length, `${file} reason`).toBeGreaterThan(20);
      expect(lifts.length, `${file} lifts something`).toBeGreaterThan(0);
      for (const tag of lifts) expect(IN_PACKAGE_TAGS, `${file}: ${tag}`).toContain(tag);
      expect(new Set(lifts).size, `${file} lifts distinct rules`).toBe(lifts.length);
      expect(lifts.length, `${file} must leave at least one rule on`).toBeLessThan(
        IN_PACKAGE_TAGS.length,
      );
    }
  });

  it.each([
    13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 39,
  ])("the register has a row #%i", (row) => {
    expect(register.has(row), `row ${row}`).toBe(true);
  });

  it("links every exception to a register row that names its file", () => {
    for (const { file, register: row } of exceptions) {
      const text = register.get(row);
      expect(text, `${file}: row #${row} exists`).toBeDefined();
      expect(text, `${file}: row #${row} names the file`).toContain(file);
    }
    expect(new Set(exceptions.map((e) => e.register)).size).toBe(exceptions.length);
  });

  // A block for a file that does not exist grants an exception in advance (note N75). A row that is still
  // Proposed therefore has no block, and a row with a block is Registered.
  it("a register row that is still Proposed has no block, and every block's row is Registered", () => {
    for (const { file, register: row } of exceptions) {
      expect(register.get(row), `${file}: row #${row}`).toMatch(/\|\s*Registered\s*\|\s*$/);
    }
    const blocked = new Set(exceptions.map((e) => e.register));
    for (const [row, text] of register) {
      if (row < 13 || !/\|\s*Proposed\s*\|\s*$/.test(text)) continue;
      expect(blocked.has(row), `row #${row} is Proposed but has a scoped block`).toBe(false);
    }
    // The one row the data foundation does not build is Proposed today (16, the lock module). Rows 17 and 22
    // were registered with their files in sub-step 5.
    for (const row of [16]) expect(register.get(row), `row #${row}`).toMatch(/Proposed/);
  });

  // Row 23 (verifyMembership) is an exception to ADR 0001 rule 5, not to the lint rules: it lifts nothing, so it has
  // no block, and the file it names is linted with every in-package rule on and passes.
  it("row #23 is Registered, names context.ts, has no block, and the real file is clean with every rule on", async () => {
    const text = register.get(23)!;
    expect(text).toContain("packages/db/src/context.ts");
    expect(text).toContain("verifyMembership");
    expect(text).toMatch(/|s*Registereds*|s*$/);
    expect(exceptions.some((e) => e.register === 23)).toBe(false);
    expect(exceptions.some((e) => e.file === "packages/db/src/context.ts")).toBe(false);
    const [result] = await eslint.lintFiles([path.join(repoRoot, "packages/db/src/context.ts")]);
    expect(result!.messages).toEqual([]);
  });

  // Row 24 (the organization-bound JobContext, orgs-and-invites stop 4a) is, like row 23, an exception to ADR 0001 rule 5 and ADR 0005,
  // not to the lint rules: job-context.ts uses the query builder only, so it lifts nothing and has no block.
  it("row #24 is Registered, names job-context.ts, has no block, and the real file is clean with every rule on", async () => {
    const text = register.get(24)!;
    expect(text).toContain("packages/db/src/jobs/job-context.ts");
    expect(text).toContain("JobContext");
    expect(text).toMatch(/\|\s*Registered\s*\|\s*$/);
    expect(exceptions.some((e) => e.register === 24)).toBe(false);
    expect(exceptions.some((e) => e.file === "packages/db/src/jobs/job-context.ts")).toBe(false);
    const [result] = await eslint.lintFiles([
      path.join(repoRoot, "packages/db/src/jobs/job-context.ts"),
    ]);
    expect(result!.messages).toEqual([]);
  });

  // Row 18 (createJobs returned a PgBoss) was closed by the jobs facade (jobs-and-email step, sub-step 2): the row stays
  // for the record, with the status Closed, and nothing that pointed at the gap is left to point at it.
  it("row #18 is Closed: it records the gap and its closing, and the lint tag and the known-gap list are gone", () => {
    const text = register.get(18)!;
    expect(text).toContain("createJobs");
    expect(text).toContain("executeSql");
    expect(text).toMatch(/|s*Closeds*|s*$/);
    expect(readFileSync(path.join(repoRoot, "eslint.config.js"), "utf8")).not.toContain(
      "db-createjobs",
    );
    expect(
      readFileSync(path.join(repoRoot, "tools", "test", "db-public-surface.test.ts"), "utf8"),
    ).not.toContain("KNOWN_GAPS");
  });

  // Necessary and sufficient: the real file, linted as if it were an unregistered file, trips exactly
  // the rules the exception lifts. A lift the file no longer needs fails here, and so does a use the
  // exception does not cover (which would mean the real file is not clean under its own block).
  it.each([
    "packages/db/src/database.ts",
    "packages/db/src/email.ts",
    "packages/db/src/migrate.ts",
    "packages/db/src/jobs/install.ts",
    "packages/db/src/jobs/enqueue.ts",
    "packages/db/src/roles/bootstrap.ts",
    "packages/db/src/schema/tables.ts",
    "packages/db/src/repositories/sessions.ts",
    "packages/db/src/repositories/auth-tokens.ts",
    "packages/db/src/repositories/rate-limits.ts",
    "packages/db/src/repositories/credentials.ts",
    "packages/db/src/audit-maintenance.ts",
    "packages/db/src/repositories/audit.ts",
    "packages/db/src/audit-erasure.ts",
    "packages/db/src/repositories/invitations.ts",
    "packages/db/src/repositories/projects.ts",
    "packages/db/src/repositories/demo.ts",
    "packages/db/src/runtime-identity.ts",
    "packages/db/src/storage-size.ts",
  ])("%s trips exactly the rules its exception lifts", async (file) => {
    const entry = exceptions.find((e) => e.file === file)!;
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    const unregistered = path.join(repoRoot, "packages", "db", "src", "unregistered", "copy.ts");
    const [result] = await eslint.lintText(source, { filePath: unregistered });
    const tripped = new Set(
      result!.messages
        .map((m) => /\[([\w:-]+)\]/.exec(m.message)?.[1])
        .filter((tag): tag is string => tag !== undefined && IN_PACKAGE_TAGS.includes(tag)),
    );
    expect([...tripped].sort()).toEqual([...entry.lifts].sort());
  });

  it("each exception has a fixture at its exact path, and the real file is clean under its block", async () => {
    for (const { file } of exceptions) {
      expect(existsSync(path.join(repoRoot, "tools", "lint-fixtures", file)), file).toBe(true);
      const [result] = await eslint.lintFiles([path.join(repoRoot, file)]);
      expect(result!.messages, file).toEqual([]);
    }
  });

  it("an unregistered sibling of the schema file gets no exception either", async () => {
    const [result] = await eslint.lintText(
      'import { sql } from "drizzle-orm";\nexport const a = sql;\n',
      {
        filePath: path.join(repoRoot, "packages", "db", "src", "schema", "second-table-file.ts"),
      },
    );
    const tags = result!.messages.map((m) => /\[([\w:-]+)\]/.exec(m.message)?.[1]);
    expect(tags).toEqual(["boundary:raw-sql"]);
  });

  it("an unregistered sibling in the same folder gets no exception", async () => {
    const [result] = await eslint.lintText(
      'import pg from "pg";\nimport { sql } from "drizzle-orm";\nexport const a = [pg, sql];\n',
      { filePath: path.join(repoRoot, "packages", "db", "src", "jobs", "sibling.ts") },
    );
    const tags = result!.messages.map((m) => /\[([\w:-]+)\]/.exec(m.message)?.[1]);
    expect(tags.sort()).toEqual(["boundary:connection", "boundary:raw-sql"]);
  });
});
