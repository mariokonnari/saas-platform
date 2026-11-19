import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MATRIX_MODULE,
  MATRIX_NAMES,
  ROLE_READ_ALLOWED,
  reachFindings,
} from "../src/policy/authorization-reach.js";
import { readFrom, shippedSourceFiles } from "../src/policy/verify-membership-callers.js";

// The plan's section 3 guards (authorization foundation stop 2): only the organization group's hook reads a membership's role in
// the apps, and only the authorization module names the matrix and its factories. Run over the real shipped sources, with one
// violating fixture per form and a control beside each.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const files = shippedSourceFiles(repoRoot);
const read = readFrom(repoRoot);
const formsIn = (file: string, source: string) => reachFindings(file, source).map((f) => f.form);

const ROLE_READS: Record<string, string> = {
  property: "if (authorize({ userId, role: membership.role }, p)) go();",
  "optional-chain": "const r = request.organization?.role;",
  computed: 'const r = membership["role"];',
  "computed-template": "const r = membership[`role`];",
  "after-call": "const r = (await find()).role;",
  "after-index": "const r = rows[0].role;",
  spaced: "const r = membership . role;",
};
const ROLE_CONTROLS: Record<string, string> = {
  "an object literal key": 'send({ role: "member" });',
  "a longer property": "const r = membership.roleName + membership.roles;",
  "a bare identifier": "const role = parsed; use(role);",
  "a comment": "// membership.role is read by the hook only\nconst a = 1;",
};
const MATRIX_USES: Record<string, string> = Object.fromEntries(
  MATRIX_NAMES.map((name) => [
    name,
    `import { ${name} } from "./authorization.js";\nuse(${name});`,
  ]),
);

describe("only the hook reads a role in the apps, and only the authorization module names the matrix", () => {
  it("the scan reads every shipped source file of every workspace", () => {
    expect(files.length).toBeGreaterThan(80);
    expect(files).toContain(MATRIX_MODULE);
    for (const file of ROLE_READ_ALLOWED) expect(files).toContain(file);
  });

  it("the real tree: no finding anywhere", () => {
    expect(files.flatMap((file) => reachFindings(file, read(file)))).toEqual([]);
  });

  it("the controls of the real tree: the hook does read the role, and the module does name the matrix", () => {
    const hook = ROLE_READ_ALLOWED[0]!;
    expect(formsIn("apps/api/src/app.ts", read(hook))).toContain("role-read");
    expect(formsIn("packages/shared/src/index.ts", read(MATRIX_MODULE))).toContain("matrix-name");
  });

  it.each(Object.entries(ROLE_READS))(
    "CONTROL: a %s role read in an API handler and in the worker is reported",
    (_form, text) => {
      expect(formsIn("apps/api/src/auth/routes.ts", text)).toEqual(["role-read"]);
      expect(formsIn("apps/worker/src/main.ts", text)).toEqual(["role-read"]);
    },
  );

  it.each(Object.entries(ROLE_CONTROLS))("%s is not a role read", (_name, text) => {
    expect(formsIn("apps/api/src/auth/routes.ts", text)).toEqual([]);
  });

  it("a role read outside the apps is not this scan's (the data layer builds the context from the row)", () => {
    expect(formsIn("packages/db/src/context.ts", ROLE_READS["property"]!)).toEqual([]);
  });

  it.each(Object.entries(MATRIX_USES))(
    "CONTROL: %s named beside the module, in an app and in the data layer, is reported",
    (_name, text) => {
      for (const file of [
        "packages/shared/src/index.ts",
        "apps/api/src/app.ts",
        "packages/db/src/database.ts",
      ]) {
        expect(formsIn(file, text)).toEqual(["matrix-name", "matrix-name"]);
      }
    },
  );

  it("the public names are not the matrix: authorize, holdsAtSomeScope and PERMISSIONS may be used anywhere", () => {
    expect(
      formsIn(
        "apps/api/src/app.ts",
        "use(authorize, holdsAtSomeScope, PERMISSIONS, PERMISSION_MATRIXES);",
      ),
    ).toEqual([]);
  });
});
