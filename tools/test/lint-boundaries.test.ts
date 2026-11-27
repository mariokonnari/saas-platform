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
const GUARDED_RULES = new Set([
  "no-restricted-imports",
  "no-restricted-syntax",
  "workspace/no-cross-workspace-relative-import",
  "authz/no-role-check",
  "authzContext/no-verified-context-cast",
  "authzContext/no-job-context-cast",
]);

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
    // The forms a by-name or in-package boundary must be proven in. `relative` is not one of them: a
    // module path inside the package is not reached by a relative import from outside.
    const requiredByName = [
      "static",
      "alias",
      "type-only",
      "inline-type",
      "reexport",
      "dynamic",
      "dynamic-template",
      "require",
      "import-equals",
    ];
    const requiredDeep = [
      // `relative` is not a form of this boundary any more: a relative path is the relative-workspace rule's.
      ...required.filter((form) => form !== "relative"),
      "inline-type",
      "dynamic-template",
      "import-equals",
      "import-type",
      "node-modules",
      "trailing-slash",
      // Only @saas/db and @saas/db/ops are entries: what looks like the second one is a deep import.
      "ops-trailing-slash",
      "ops-subpath",
      "ops-extension",
    ];
    // The relative-workspace rule (note N18): every import form, and every shape of path.
    const requiredRelativeWorkspace = [
      "static",
      "type-only",
      "inline-type",
      "reexport",
      "reexport-all",
      "dynamic",
      "dynamic-template",
      "require",
      "require-template",
      "import-equals",
      "import-type",
      "backslash",
      "folder",
      "dot-segments",
      "sibling-folder",
      "sibling-prefix",
      "case-variant",
      "leaves-repository",
      "root-to-workspace",
    ];
    const requiredByTag: Record<string, string[]> = {
      "boundary:driver": required,
      "boundary:web-db": required,
      "boundary:ops": required,
      "boundary:tools": required,
      // Raw SQL and the public surface of @saas/db (decision note N71).
      "boundary:db-deep": requiredDeep,
      "boundary:relative-workspace": requiredRelativeWorkspace,
      // The jobs facade (ADR 0005 amendment of 2026-11-02): pg-boss only in packages/db, and the two entries of @saas/db.
      "boundary:pgboss": [
        ...required.filter((form) => form !== "relative"),
        "inline-type",
        "dynamic-template",
        "import-equals",
        "import-type",
        "subpath",
        "node-modules",
      ],
      // nodemailer only inside packages/core/src/mail (sub-step 6, decision D5, note N147): every import form.
      "boundary:nodemailer": [
        ...required.filter((form) => form !== "relative"),
        "inline-type",
        "dynamic-template",
        "import-equals",
        "import-type",
        "subpath",
        "node-modules",
      ],
      // packages/core (ADR 0007 amendment of 2026-11-02): server-side infrastructure that imports neither the data layer nor an
      // app, and that only the server apps import.
      "boundary:core-isolation": [
        ...required.filter((form) => form !== "relative"),
        "inline-type",
        "dynamic-template",
        "import-equals",
        "import-type",
        "node-modules",
      ],
      "boundary:core-users": [
        ...required.filter((form) => form !== "relative"),
        "inline-type",
        "dynamic-template",
        "import-equals",
        "import-type",
        "node-modules",
      ],
      // A log message is a fixed string (notes N29 and N162): every level, every shape of the message argument, and the
      // ways the call can be written.
      "server:static-log-messages": [
        "trace",
        "debug",
        "info",
        "warn",
        "error",
        "fatal",
        "template",
        "template-second",
        "concat",
        "concat-second",
        "nested-concat",
        "template-concat",
        "member-chain",
        "request-log",
        "optional-chain",
        "computed",
        "child",
      ],
      // No child logger in apps/api (note N188): every spelling, and the test folder, and the auth module (which lifts only the other rule).
      "server:no-child-logger": [
        "request-log",
        "app-log",
        "fastify-log",
        "reply-log",
        "this-log",
        "optional-chain",
        "computed-child",
        "computed-log",
        "computed-both",
        "reference",
        "chained",
        "factory-option",
        "set-factory",
        "test-folder",
        "auth-module",
      ],
      // Only the auth module may use the five sensitive data functions (notes N195 and N206): each function, every spelling, the worker.
      "auth:sensitive-callers": [
        "sessions-create",
        "credentials-set",
        "tokens-issue",
        "tokens-consume",
        "mark-verified",
        "computed-function",
        "computed-group",
        "computed-both",
        "optional-chain",
        "reference",
        "deep-object",
        "worker",
        "worker-mark-verified",
        "worker-issue",
        "token-file-session",
        "token-file-consume",
        "worker-store-hash",
        "auth-store-hash",
      ],
      "server:no-console": [
        "log",
        "info",
        "debug",
        "warn",
        "trace",
        "dir",
        "table",
        "computed",
        "reference",
        "optional-chain",
        "passed-on",
      ],
      "boundary:db-ops": [
        ...required.filter((form) => form !== "relative"),
        "inline-type",
        "dynamic-template",
        "import-equals",
        "import-type",
      ],
      "boundary:raw-sql": [
        ...requiredByName,
        "namespace",
        "among-others",
        "subpath",
        "deep-subpath",
        "reexport-all",
        "dynamic-subpath",
        "require-template",
        "new-sql",
      ],
      "boundary:connection": [
        ...requiredByName.filter((form) => form !== "alias"),
        "named",
        "namespace",
        "other-driver",
        "subpath",
        "node-modules",
        "reexport-all",
        "import-type",
      ],
      // No role compared by name outside the authorization module (ADR 0004 rule 1, authorization foundation stop 1):
      // every shape of comparison, a role name and a role value, the exemption's exact edges, and every workspace kind.
      "authz:role-name": [
        "eq",
        "neq",
        "loose-eq",
        "loose-neq",
        "literal-left",
        "template",
        "role-identifier",
        "role-property",
        "computed-property",
        "role-suffix",
        "optional-chain",
        "non-null",
        "as-cast",
        "role-constant",
        "object-is",
        "includes-arg",
        "includes-array",
        "includes-role",
        "roles-includes",
        "index-of",
        "last-index-of",
        "set-has",
        "has-arg",
        "optional-call",
        "computed-method",
        "switch-role",
        "switch-case",
        "switch-case-other",
        "shared-sibling",
        "shared-prefix",
        "web",
        "worker",
        "ops",
        "data-layer",
      ],
      // No cast to VerifiedContext outside the module that issues it (ADR 0011 rule 3, decision D7, authorization foundation
      // stop 2): every way to cast, every name the type can have, the exemption's exact edge, and the workspace kinds that can
      // import the type.
      "authz:verified-context-cast": [
        "as",
        "angle-bracket",
        "double-cast",
        "union",
        "generic",
        "alias-import",
        "type-alias",
        "alias-of-alias",
        "late-alias",
        "namespace",
        "import-type",
        "type-guard",
        "asserts",
        "worker",
        "data-layer",
        "context-prefix",
      ],
      // The same for the organization-bound JobContext (register row 24, orgs-and-invites stop 4a): the forms, and the data layer
      // outside the one issuing file.
      "authz:job-context-cast": [
        "as",
        "double-cast",
        "angle-bracket",
        "alias-import",
        "type-alias",
        "type-guard",
        "import-type",
        "data-layer",
      ],
      "boundary:raw-call": [
        "execute",
        "query",
        "computed",
        "optional-chain",
        "optional-call",
        "client",
        "computed-client",
      ],
    };
    const all = fixtures.flatMap((fixture) =>
      parseExpectations(readFileSync(path.join(fixturesDir, fixture), "utf8")),
    );

    it.each(Object.keys(requiredByTag))("%s has a fixture for each required form", (tag) => {
      const forms = new Set(
        all.filter((finding) => finding.tag === tag).map((finding) => finding.form),
      );
      expect([...new Set(requiredByTag[tag]!)].filter((form) => !forms.has(form))).toEqual([]);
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
      "packages/db/test/allowed-driver.ts",
      "packages/db/test/uses-sql-and-driver.ts",
      "packages/db/test/leak/allowed.ts",
      "packages/db/test/support/raw-sql-allowed.ts",
      "apps/api/src/relative-workspace-allowed.ts",
      "apps/api/vitest.config.ts",
      "tools/vitest.config.ts",
      "packages/db/src/allowed-in-src.ts",
      "apps/api/src/db-public-entry-allowed.ts",
      "apps/ops/src/db-ops-allowed.ts",
      "packages/core/src/core-allowed.ts",
      "apps/api/src/core-allowed.ts",
      "apps/worker/src/core-allowed.ts",
      "apps/ops/src/core-allowed.ts",
      "apps/web/src/core-lookalike-allowed.ts",
      "apps/api/src/console-error-allowed.ts",
      "apps/ops/src/console-allowed-in-ops.ts",
      "apps/api/src/static-log-allowed.ts",
      "apps/api/src/no-child-logger-allowed.ts",
      "apps/api/src/auth-callers-lookalike-allowed.ts",
      "apps/api/src/auth/auth-callers-allowed.ts",
      "apps/api/test/auth-callers-allowed-in-test.ts",
      "packages/db/src/pgboss-allowed.ts",
      "packages/db/test/pgboss-allowed.ts",
      "packages/core/src/mail/nodemailer-allowed.ts",
      "apps/web/src/allowed-imports.ts",
      "apps/api/src/clean.test.ts",
      "apps/api/src/not-a-test.ts",
      "apps/api/src/verified-context-cast-allowed.ts",
      "apps/api/test/verified-context-cast-in-test.ts",
      "apps/worker/src/job-context-cast-allowed.ts",
    ])("%s produces no boundary or skipped-test message", (fixture) => {
      expect(fixtures).toContain(fixture);
      expect(parseExpectations(sources.get(fixture)!)).toEqual([]);
      expect(actualFindings(fixture)).toEqual([]);
    });
  });

  describe("known gaps (each has a second guard)", () => {
    it("a computed specifier, new URL() and createRequire() into packages/db are not caught by the relative-workspace rule (note N18)", () => {
      const fixture = "packages/shared/src/relative-known-gaps.ts";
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
