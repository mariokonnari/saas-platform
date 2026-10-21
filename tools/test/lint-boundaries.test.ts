import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

// Meta-tests for the lint guardrails (ADR 0008: "lint-fixture meta-tests prove each ADR 0007
// guardrail fails CI"). Each fixture under tools/lint-fixtures is linted through the ESLint Node API
// as if it lived at the same path under the repository root, and the messages are compared with the
// `// expect:` annotations in the fixture. The normal lint run ignores the fixtures, so `pnpm lint`
// stays green while these tests prove the rules fail when they should.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixturesDir = path.join(repoRoot, "tools", "lint-fixtures");
const GUARDED_RULES = new Set(["no-restricted-imports", "no-restricted-syntax"]);

interface Finding {
  line: number;
  ruleId: string;
  tag: string;
  form: string;
}

function listFixtures(): string[] {
  return readdirSync(fixturesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(fixturesDir, path.join(entry.parentPath, entry.name)))
    .map((relative) => relative.split(path.sep).join("/"))
    .sort();
}

/** `// expect: <ruleId> <tag> <form>` applies to the next line that is not a comment or blank. */
function parseExpectations(source: string): Finding[] {
  const expected: Finding[] = [];
  let pending: Omit<Finding, "line">[] = [];
  source.split("\n").forEach((text, index) => {
    const trimmed = text.trim();
    const match = /^\/\/ expect: (\S+) (\S+) (\S+)$/.exec(trimmed);
    if (match) {
      pending.push({ ruleId: match[1]!, tag: match[2]!, form: match[3]! });
      return;
    }
    if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("/*")) return;
    for (const item of pending) expected.push({ ...item, line: index + 1 });
    pending = [];
  });
  if (pending.length > 0) throw new Error("an expect comment has no code line after it");
  return expected;
}

const sortKey = (f: Finding) => `${String(f.line).padStart(5, "0")} ${f.ruleId} ${f.tag}`;
const byKey = (a: Finding, b: Finding) => sortKey(a).localeCompare(sortKey(b));

let eslint: ESLint;
const fixtures = listFixtures();
const sources = new Map<string, string>();
const lintResults = new Map<string, ESLint.LintResult>();

beforeAll(async () => {
  eslint = new ESLint({ cwd: repoRoot });
  for (const fixture of fixtures) {
    const source = readFileSync(path.join(fixturesDir, fixture), "utf8");
    sources.set(fixture, source);
    const [result] = await eslint.lintText(source, { filePath: path.join(repoRoot, fixture) });
    lintResults.set(fixture, result!);
  }
}, 120_000);

function actualFindings(fixture: string): Finding[] {
  return lintResults
    .get(fixture)!
    .messages.filter((message) => message.ruleId !== null && GUARDED_RULES.has(message.ruleId))
    .map((message) => ({
      line: message.line,
      ruleId: message.ruleId!,
      tag: /\[([\w:-]+)\]/.exec(message.message)?.[1] ?? "(no tag)",
      form: "",
    }));
}

describe("ADR 0007 and ADR 0008: lint fixtures that must fail", () => {
  it("has fixtures to run", () => {
    expect(fixtures.length).toBeGreaterThan(10);
  });

  it.each(fixtures)(
    "%s: the rules flag exactly the annotated lines, no more and no fewer",
    (fixture) => {
      const expected = parseExpectations(sources.get(fixture)!).map(({ line, ruleId, tag }) => ({
        line,
        ruleId,
        tag,
        form: "",
      }));
      expect(actualFindings(fixture).sort(byKey)).toEqual(expected.sort(byKey));
    },
  );

  it("the normal lint run ignores every fixture, so pnpm lint stays green", async () => {
    for (const fixture of fixtures) {
      expect(await eslint.isPathIgnored(path.join(fixturesDir, fixture)), fixture).toBe(true);
    }
  });

  describe("coverage: every boundary is proven in every required form", () => {
    const required = ["static", "type-only", "dynamic", "reexport", "require", "relative"];
    const boundaries = ["boundary:driver", "boundary:web-db", "boundary:ops", "boundary:tools"];
    const all = fixtures.flatMap((fixture) =>
      parseExpectations(readFileSync(path.join(fixturesDir, fixture), "utf8")),
    );

    it.each(boundaries)("%s has a fixture for each required form", (tag) => {
      const forms = new Set(
        all.filter((finding) => finding.tag === tag).map((finding) => finding.form),
      );
      expect([...required].filter((form) => !forms.has(form))).toEqual([]);
    });

    it("the skipped-test rule has a fixture for focus, skip, todo and the x-prefixed forms", () => {
      const forms = new Set(
        all.filter((finding) => finding.tag === "tests:no-skip").map((finding) => finding.form),
      );
      const wanted = [
        "only",
        "skip",
        "todo",
        "skipIf",
        "runIf",
        "xit",
        "xtest",
        "xdescribe",
        "fit",
        "fdescribe",
      ];
      expect(wanted.filter((form) => !forms.has(form))).toEqual([]);
    });
  });

  describe("what the rules must allow", () => {
    it.each([
      "apps/ops/src/allowed-imports.ts",
      "apps/api/src/allowed-imports.ts",
      "packages/db/src/allowed-driver.ts",
      "apps/web/src/allowed-imports.ts",
      "apps/api/src/clean.test.ts",
      "apps/api/src/not-a-test.ts",
    ])("%s produces no boundary or skipped-test message", (fixture) => {
      expect(fixtures).toContain(fixture);
      expect(parseExpectations(sources.get(fixture)!)).toEqual([]);
      expect(actualFindings(fixture)).toEqual([]);
    });
  });

  describe("bypass attempts", () => {
    it.each(["apps/api/src/inline-disable-next-line.ts", "apps/api/src/inline-disable-block.ts"])(
      "%s: a disable comment does not hide the violation, and ESLint warns that it has no effect",
      (fixture) => {
        expect(actualFindings(fixture).length).toBeGreaterThan(0);
        const warnings = lintResults
          .get(fixture)!
          .messages.filter((message) => message.severity === 1);
        expect(warnings.some((message) => /has no effect/.test(message.message))).toBe(true);
      },
    );
  });
});
