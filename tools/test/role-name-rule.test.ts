import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error eslint.config.js is plain JavaScript with JSDoc types, outside this project.
import { AUTHORIZATION_MODULE } from "../../eslint.config.js";

// `authz:role-name` (ADR 0004 rule 1, authorization foundation stop 1), beyond the fixtures of lint-boundaries.test.ts:
// the rule's list of roles is the real one, its one exemption is the real authorization module and nothing more, and
// the rule is on for the real files around it. The fixtures prove what the rule flags; this file proves it is aimed at
// the right files and the right names.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const RULE_ID = "authz/no-role-check";
/** Like lint-leak-profile and lint-db-exceptions: under the full run (every tools file at once) one config lookup can take
 * seconds, so the ESLint tests get the same budget as theirs, and they share ONE instance, which loads the config once. */
// ESLint's cold start runs in the beforeAll hook below, which keeps its own limit; the tests use the workspace's default (note N334).
let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ cwd: repoRoot });
}, 60_000);

const { ROLE_NAMES, isRoleKey } = (await import(
  pathToFileURL(path.join(repoRoot, "eslint-rules", "role-name.js")).href
)) as { ROLE_NAMES: readonly string[]; isRoleKey: (name: string | undefined) => boolean };

/** The ROLES array of packages/shared, read as text: tools does not depend on @saas/shared (no lockfile change). */
function sharedRoles(): string[] {
  const source = readFileSync(path.join(repoRoot, "packages/shared/src/roles.ts"), "utf8");
  const match = /export const ROLES = \[([^\]]*)\] as const;/.exec(source);
  if (!match) throw new Error("ROLES not found in packages/shared/src/roles.ts");
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

async function ruleSetting(file: string): Promise<unknown> {
  const config = (await eslint.calculateConfigForFile(path.join(repoRoot, file))) as {
    rules?: Record<string, unknown>;
  };
  return config.rules?.[RULE_ID];
}

describe("authz:role-name is aimed at the real roles and the real module", () => {
  it("the rule's role names are exactly ROLES of packages/shared, in order", () => {
    expect(sharedRoles()).toEqual(["owner", "admin", "member", "viewer"]);
    expect([...ROLE_NAMES]).toEqual(sharedRoles());
  });

  it("the exemption is one exact path, the file that holds authorize", () => {
    expect(AUTHORIZATION_MODULE).toBe("packages/shared/src/authorization.ts");
    expect(AUTHORIZATION_MODULE).not.toMatch(/[*?{}[\]!]/);
    const file = path.join(repoRoot, AUTHORIZATION_MODULE);
    expect(existsSync(file)).toBe(true);
    const source = readFileSync(file, "utf8");
    expect(source).toContain(
      "export const authorize: Authorize = createAuthorizer(PERMISSION_MATRIX);",
    );
    expect(source).toContain("export const PERMISSION_MATRIX");
  });

  it("the rule is off for the authorization module and the tests", async () => {
    expect(await ruleSetting(AUTHORIZATION_MODULE)).toBeUndefined();
    expect(await ruleSetting("packages/shared/src/authorization.test.ts")).toBeUndefined();
    expect(await ruleSetting("apps/api/test/route-policy.test.ts")).toBeUndefined();
  });

  it.each([
    "packages/shared/src/roles.ts",
    "packages/shared/src/index.ts",
    "packages/db/src/context.ts",
    "apps/api/src/app.ts",
    "apps/api/src/auth/routes.ts",
    "apps/worker/src/main.ts",
    "apps/ops/src/main.ts",
    "apps/web/src/main.tsx",
    "eslint-rules/role-name.js",
    "eslint.config.js",
  ])("the rule is an error for %s", async (file) => {
    expect(existsSync(path.join(repoRoot, file)), `${file} exists`).toBe(true);
    expect(await ruleSetting(file)).toEqual([2]);
  });
});

describe("authz:role-name: which names are role values", () => {
  it.each(["role", "currentRole", "newRole", "targetRole", "membershipRole", "invited_Role"])(
    "%s is a role value",
    (name) => {
      expect(isRoleKey(name)).toBe(true);
    },
  );
  it.each(["roles", "Role", "ROLE", "parole", "roleName", "roleSchema", "controle", "", undefined])(
    "%s is not",
    (name) => {
      expect(isRoleKey(name)).toBe(false);
    },
  );
});
