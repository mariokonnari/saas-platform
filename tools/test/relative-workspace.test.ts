import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// The path arithmetic behind `boundary:relative-workspace` (decision note N18, eslint-rules/
// relative-workspace.js), tested without ESLint. The lint fixtures (lint-boundaries.test.ts) prove the rule
// end to end for every import form; this file proves the arithmetic for every shape of path, including the
// Windows ones, which is where a hand-written rule goes wrong.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

interface Crossing {
  from: string | null;
  target: string;
}
const { crossing, workspaceOf, isRelativeSpecifier } = (await import(
  pathToFileURL(path.join(repoRoot, "eslint-rules", "relative-workspace.js")).href
)) as {
  crossing: (fromFile: string, specifier: string) => Crossing | null;
  workspaceOf: (repoPath: string) => string | null;
  isRelativeSpecifier: (specifier: string) => boolean;
};

describe("N18: which workspace a path is in", () => {
  it.each([
    ["apps/api/src/app.ts", "apps/api"],
    ["packages/db", "packages/db"],
    ["packages/db/src/index.ts", "packages/db"],
    ["tools/test/x.ts", "tools"],
    ["tools", "tools"],
    ["APPS/API/src/app.ts", "apps/api"],
    ["vitest.base.ts", null],
    ["docs/project-brief.md", null],
    ["apps", null],
    ["apps/node_modules/x/index.js", null],
    ["toolsbox/x.ts", null],
    ["tools-extra/x.ts", null],
  ])("%s is in %s", (repoPath, workspace) => {
    expect(workspaceOf(repoPath)).toBe(workspace);
  });

  it("a workspace name is a whole path segment: apps/api-x is not apps/api", () => {
    expect(workspaceOf("apps/api-x/src/x.ts")).toBe("apps/api-x");
    expect(workspaceOf("apps/api-x/src/x.ts")).not.toBe(workspaceOf("apps/api/src/x.ts"));
  });
});

describe("N18: which specifiers are relative", () => {
  it.each(["./a", "../a", ".", "..", "..\\a", ".\\a", "../../a/b"])(
    "%s is relative",
    (specifier) => {
      expect(isRelativeSpecifier(specifier)).toBe(true);
    },
  );
  it.each(["@saas/shared", "pg", "node:path", ".hidden/x", "..a", "...", "/abs/path", "C:\\x"])(
    "%s is not relative",
    (specifier) => {
      expect(isRelativeSpecifier(specifier)).toBe(false);
    },
  );
});

describe("N18: where a relative import lands", () => {
  const violations: [string, string, string][] = [
    ["a static path", "apps/api/src/app.ts", "../../../packages/shared/src/index.js"],
    ["a package folder", "apps/api/src/app.ts", "../../../packages/shared"],
    ["a trailing slash", "apps/api/src/app.ts", "../../../packages/shared/"],
    ["a sibling folder", "apps/api/src/app.ts", "../../web/src/main.js"],
    ["a sibling folder whose name starts like ours", "apps/api/src/app.ts", "../../api-x/src/x.js"],
    ["the same folder in another case (Windows)", "apps/api/src/app.ts", "../../WEB/src/main.js"],
    ["backslashes", "apps/api/src/app.ts", "..\\..\\..\\packages\\shared\\src\\index.js"],
    ["backslashes in the importing path", "apps\\api\\src\\app.ts", "../../web/src/main.js"],
    ["dot segments in the middle", "apps/api/src/app.ts", "./sub/../../../../packages/shared/x.js"],
    ["tools reaching a package", "tools/test/x.ts", "../../packages/db/src/index.js"],
    ["a package reaching tools", "packages/db/src/x.ts", "../../../tools/src/x.js"],
    ["a root file reaching a workspace", "vitest.base.ts", "./apps/api/src/app.ts"],
    ["leaving the repository", "apps/api/src/app.ts", "../../../../elsewhere/x.js"],
    [
      "a deep folder of the same workspace, then out",
      "apps/api/test/spike/x.ts",
      "../../../web/x.js",
    ],
  ];
  it.each(violations)("flags %s", (_what, fromFile, specifier) => {
    expect(crossing(fromFile, specifier), `${fromFile} -> ${specifier}`).not.toBeNull();
  });

  const allowed: [string, string, string][] = [
    ["the same folder", "apps/api/src/app.ts", "./local.js"],
    ["a parent folder of the same workspace", "apps/api/src/app.ts", "../parent.js"],
    ["another folder of the same workspace", "apps/api/src/app.ts", "../test/support.js"],
    ["its own workspace by its own name", "apps/api/src/app.ts", "../../api/src/self.js"],
    [
      "its own workspace by its own name, in another case",
      "apps/api/src/app.ts",
      "../../API/src/self.js",
    ],
    ["the workspace folder itself", "apps/api/src/app.ts", ".."],
    ["a root file from an app config", "apps/api/vitest.config.ts", "../../vitest.base.js"],
    ["a root file from the tools config", "tools/vitest.config.ts", "../vitest.base.js"],
    ["a root folder that is not a workspace", "apps/api/src/app.ts", "../../../docs/readme.js"],
    ["a folder that is not a workspace", "apps/api/src/app.ts", "../../node_modules/x/index.js"],
    ["a package name", "apps/api/src/app.ts", "@saas/shared"],
    ["a node builtin", "apps/api/src/app.ts", "node:path"],
    ["a root file from a root file", "vitest.base.ts", "./eslint.config.js"],
    ["backslashes inside the same workspace", "apps\\api\\src\\app.ts", "..\\test\\x.js"],
  ];
  it.each(allowed)("allows %s", (_what, fromFile, specifier) => {
    expect(crossing(fromFile, specifier), `${fromFile} -> ${specifier}`).toBeNull();
  });

  it("says where it landed", () => {
    expect(crossing("apps/api/src/app.ts", "../../../packages/shared/src/index.js")).toEqual({
      from: "apps/api",
      target: "packages/shared/src/index.js",
    });
    expect(crossing("vitest.base.ts", "./apps/api/src/app.ts")).toEqual({
      from: null,
      target: "apps/api/src/app.ts",
    });
  });
});
