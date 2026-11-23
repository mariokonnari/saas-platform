import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  VERIFY_MEMBERSHIP_ALLOWED,
  membershipCalls,
  readFrom,
  scanMembershipCallers,
  shippedSourceFiles,
} from "../src/policy/verify-membership-callers.js";

// Register row 23 (authorization foundation stop 2; the landing row of note N137): only the organization group's hook may call
// `verifyMembership`. The scan runs over the REAL file list; each fixture below replaces the text of one real file, so the
// fixture goes through exactly the path a real violation would (like audit-erasure-callers.test.ts).

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const files = shippedSourceFiles(repoRoot);
const read = readFrom(repoRoot);
const fake = (target: string, text: string) => (file: string) =>
  file === target ? text : read(file);
const outsideFiles = (reader: (file: string) => string) =>
  [...new Set(scanMembershipCallers(files, reader).outside.map((call) => call.file))].sort();

/** One fixture per import form, and a re-export. Each must be reported, in an API file and in a worker file. */
const VIOLATIONS: Record<string, string> = {
  named:
    'import { verifyMembership } from "@saas/db";\nawait verifyMembership(database, userId, id);',
  aliased:
    'import { verifyMembership as check } from "@saas/db";\nawait check(database, userId, id);',
  namespace: 'import * as db from "@saas/db";\nawait db.verifyMembership(database, userId, id);',
  "computed-string":
    'import * as db from "@saas/db";\nawait db["verifyMembership"](database, userId, id);',
  "optional-chain":
    'import * as db from "@saas/db";\nawait db?.verifyMembership?.(database, userId, id);',
  dynamic: 'const { verifyMembership } = await import("@saas/db");',
  "dynamic-member": 'await (await import("@saas/db")).verifyMembership(database, userId, id);',
  require: 'const check = require("@saas/db").verifyMembership;',
  "require-destructured": 'const { verifyMembership: check } = require("@saas/db");',
  "named-reexport": 'export { verifyMembership } from "@saas/db";',
  "aliased-reexport": 'export { verifyMembership as check } from "@saas/db";',
  "star-reexport": 'export * from "@saas/db";',
  "star-as-reexport": 'export * as db from "@saas/db";',
  "type-of": 'import type { verifyMembership } from "@saas/db";\ntype F = typeof verifyMembership;',
};

/** Look-alikes and mentions that are not uses. None may be reported. */
const CONTROLS: Record<string, string> = {
  "a comment":
    "// verifyMembership is called by the hook only\n/* verifyMembership */ const a = 1;",
  "a longer name": "const verifyMembershipLater = 1; const preverifyMembership = 2;",
  "another export of the package":
    'import { withOrganization } from "@saas/db";\nexport * from "./local.js";',
};

// Each CONTROL below scans every shipped source file again (157 files at orgs-and-invites stop 1), so its time grows with the load of the
// other test files running in parallel. Measured (note N332): 228 to 621 ms alone, 907 to 4027 ms in the whole tools workspace, and one
// timeout at 5035 ms, over Vitest's default 5000 ms, in a full run on 2026-11-20. An explicit limit, as the process tests have (note
// N238); the assertions are unchanged.
const SCAN_TEST_TIMEOUT_MS = 60_000;

describe(
  "register row 23: who may call verifyMembership",
  { timeout: SCAN_TEST_TIMEOUT_MS },
  () => {
    it("the scan reads the source of every workspace (so an empty list cannot pass)", () => {
      expect(files.length).toBeGreaterThan(80);
      for (const expected of [
        "apps/api/src/app.ts",
        "apps/api/src/organizations/membership-hook.ts",
        "apps/worker/src/main.ts",
        "apps/ops/src/cli.ts",
        "packages/db/src/index.ts",
        "packages/db/src/context.ts",
        "packages/shared/src/authorization.ts",
      ]) {
        expect(files).toContain(expected);
      }
      expect(files.some((file) => /\.test\.tsx?$/.test(file))).toBe(false);
    });

    it("in the real tree, only the hook, the defining module and the package entry name it, and each of them does", () => {
      const { outside, inside } = scanMembershipCallers(files, read);
      expect(outside).toEqual([]);
      expect([...new Set(inside.map((call) => call.file))].sort()).toEqual(
        [...VERIFY_MEMBERSHIP_ALLOWED].sort(),
      );
    });

    it("the hook calls it exactly once", () => {
      const hook = membershipCalls(
        "apps/api/src/organizations/membership-hook.ts",
        read("apps/api/src/organizations/membership-hook.ts"),
      );
      // The import and the one call.
      expect(hook.map((call) => call.form)).toEqual(["name", "name"]);
      expect(
        read("apps/api/src/organizations/membership-hook.ts").match(/\bverifyMembership\s*\(/g),
      ).toHaveLength(1);
    });

    it.each(Object.entries(VIOLATIONS))(
      "CONTROL: the %s form in an API handler and in the worker is reported",
      (_form, text) => {
        for (const target of ["apps/api/src/auth/routes.ts", "apps/worker/src/main.ts"]) {
          expect(outsideFiles(fake(target, text))).toEqual([target]);
        }
      },
    );

    it.each(Object.entries(VIOLATIONS))(
      "CONTROL: the %s form in another file of packages/db/src is reported too",
      (_form, text) => {
        expect(outsideFiles(fake("packages/db/src/database.ts", text))).toEqual([
          "packages/db/src/database.ts",
        ]);
      },
    );

    it.each(Object.entries(CONTROLS))("%s is not reported", (_name, text) => {
      expect(outsideFiles(fake("apps/api/src/auth/routes.ts", text))).toEqual([]);
    });

    it("a second call in the hook file is visible as a third use (the hook calls it once)", () => {
      const doubled = `${read("apps/api/src/organizations/membership-hook.ts")}\nawait verifyMembership(database, a, b);`;
      expect(
        membershipCalls("apps/api/src/organizations/membership-hook.ts", doubled),
      ).toHaveLength(3);
    });
  },
);
