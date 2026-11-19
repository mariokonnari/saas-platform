import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error eslint.config.js is plain JavaScript with JSDoc types, outside this project.
import { CONTEXT_MODULE } from "../../eslint.config.js";

// `authz:verified-context-cast` (ADR 0011 rule 3, decision D7, authorization foundation stop 2), beyond the fixtures of
// lint-boundaries.test.ts: the rule's type name is the real one, its one exemption is the real context module and nothing more,
// and the rule is on for the real files around it. The fixtures prove what the rule flags; this file proves where it is aimed.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const RULE_ID = "authzContext/no-verified-context-cast";
/** The convention of note N302 (and of lint-leak-profile and lint-db-exceptions): under the full run one config lookup can
 * take seconds, so the ESLint tests share ONE instance, which loads the config once, and get 180 s each. */
const TIMEOUT = 180_000;
let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ cwd: repoRoot });
}, 60_000);

const { TYPE_NAME } = (await import(
  pathToFileURL(path.join(repoRoot, "eslint-rules", "verified-context-cast.js")).href
)) as { TYPE_NAME: string };

async function ruleSetting(file: string): Promise<unknown> {
  const config = (await eslint.calculateConfigForFile(path.join(repoRoot, file))) as {
    rules?: Record<string, unknown>;
  };
  return config.rules?.[RULE_ID];
}

describe("authz:verified-context-cast is aimed at the real type and the real module", () => {
  it("the rule's type name is the branded type that context.ts exports", () => {
    const source = readFileSync(path.join(repoRoot, "packages/db/src/context.ts"), "utf8");
    expect(TYPE_NAME).toBe("VerifiedContext");
    expect(source).toContain(`export type ${TYPE_NAME} = Readonly<`);
    expect(source).toContain("readonly [verified]: true;");
  });

  it("the exemption is one exact path, the file that issues contexts", () => {
    expect(CONTEXT_MODULE).toBe("packages/db/src/context.ts");
    expect(CONTEXT_MODULE).not.toMatch(/[*?{}[\]!]/);
    const source = readFileSync(path.join(repoRoot, CONTEXT_MODULE), "utf8");
    expect(source).toContain("export async function verifyMembership(");
    expect(source).toContain("const issued = new WeakSet<object>();");
  });

  it(
    "the rule is off for the context module and the tests",
    async () => {
      expect(await ruleSetting(CONTEXT_MODULE)).toBeUndefined();
      expect(await ruleSetting("packages/db/test/context.test.ts")).toBeUndefined();
      expect(await ruleSetting("packages/db/test/leak/verify.test.ts")).toBeUndefined();
      expect(await ruleSetting("apps/api/test/organization-routes.test.ts")).toBeUndefined();
    },
    TIMEOUT,
  );

  it.each([
    "packages/db/src/database.ts",
    "packages/db/src/jobs/layer.ts",
    "packages/db/src/index.ts",
    "packages/db/src/repositories/scope.ts",
    "apps/api/src/organizations/membership-hook.ts",
    "apps/api/src/organizations/group.ts",
    "apps/api/src/app.ts",
    "apps/worker/src/main.ts",
    "apps/ops/src/main.ts",
    "apps/web/src/main.tsx",
    "packages/shared/src/authorization.ts",
    "eslint.config.js",
  ])(
    "the rule is an error for %s",
    async (file) => {
      expect(existsSync(path.join(repoRoot, file)), `${file} exists`).toBe(true);
      expect(await ruleSetting(file)).toEqual([2]);
    },
    TIMEOUT,
  );

  it(
    "the real tree has no cast outside the context module: linting the shipped sources reports none",
    async () => {
      const results = await eslint.lintFiles([
        "apps/api/src/**/*.ts",
        "apps/worker/src/**/*.ts",
        "apps/ops/src/**/*.ts",
        "packages/db/src/**/*.ts",
        "packages/core/src/**/*.ts",
      ]);
      const casts = results.flatMap((result) =>
        result.messages
          .filter((message) => message.ruleId === RULE_ID)
          .map((message) => `${path.relative(repoRoot, result.filePath)}:${message.line}`),
      );
      expect(results.length).toBeGreaterThan(50);
      expect(casts).toEqual([]);
    },
    TIMEOUT,
  );
});
