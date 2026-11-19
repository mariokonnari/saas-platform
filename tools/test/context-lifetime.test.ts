import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOOK_FILE, lifetimeFindings, type LifetimeForm } from "../src/policy/context-lifetime.js";
import { readFrom, shippedSourceFiles } from "../src/policy/verify-membership-callers.js";

// The landing row "A VerifiedContext lives for one request" (note N139; authorization foundation stop 2). The scan runs over the
// real shipped sources; one violating fixture per form, each run as if it were a real file of the API, and a control beside each.
// The observable property (a removed member gets the 404 on the very next request) is proved through HTTP in
// packages/db/test/api-organizations.test.ts.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const files = shippedSourceFiles(repoRoot);
const read = readFrom(repoRoot);
const API_FILE = "apps/api/src/auth/routes.ts";
const formsOf = (source: string, file = API_FILE) =>
  lifetimeFindings(file, source).map((f) => f.form);

const IMPORT = 'import type { VerifiedContext } from "@saas/db";\n';

/** One fixture per form and per name the type can have. Each must give exactly the listed forms. */
const VIOLATIONS: [name: string, source: string, forms: LifetimeForm[]][] = [
  [
    "a module-level variable",
    `${IMPORT}let current: VerifiedContext | null = null;`,
    ["module-variable"],
  ],
  [
    "a module-level const of the type",
    `${IMPORT}export const last = null as unknown as VerifiedContext;`,
    ["module-variable"],
  ],
  [
    "a module-level cache",
    `${IMPORT}const cache = new Map<string, VerifiedContext>();`,
    ["module-variable"],
  ],
  [
    "a module-level WeakMap keyed by a session",
    `${IMPORT}const bySession = new WeakMap<object, VerifiedContext>();`,
    ["module-variable"],
  ],
  ["a module-level array", `${IMPORT}const seen: VerifiedContext[] = [];`, ["module-variable"]],
  [
    "an aliased import",
    'import type { VerifiedContext as Ctx } from "@saas/db";\nlet kept: Ctx | undefined;',
    ["module-variable"],
  ],
  [
    "a type alias",
    `${IMPORT}type Pass = Readonly<VerifiedContext>;\nlet kept: Pass | undefined;`,
    ["module-variable"],
  ],
  [
    "an alias of an alias",
    `${IMPORT}type A = VerifiedContext;\ntype B = A | null;\nlet kept: B = null;`,
    ["module-variable"],
  ],
  [
    "a qualified name",
    'import type * as db from "@saas/db";\nlet kept: db.VerifiedContext | null = null;',
    ["module-variable"],
  ],
  [
    "an import type",
    'let kept: import("@saas/db").VerifiedContext | null = null;',
    ["module-variable"],
  ],
  [
    "a class field",
    `${IMPORT}class Service {\n  private context: VerifiedContext | null = null;\n}`,
    ["class-field"],
  ],
  [
    "a class field holding a map",
    `${IMPORT}class Store {\n  readonly byId = new Map<string, VerifiedContext>();\n}`,
    ["class-field"],
  ],
  [
    "a constructor parameter property",
    `${IMPORT}class Service {\n  constructor(private readonly context: VerifiedContext) {}\n}`,
    ["class-field"],
  ],
  [
    "an augmentation of FastifyInstance (app lifetime)",
    `${IMPORT}declare module "fastify" {\n  interface FastifyInstance {\n    lastContext: VerifiedContext | null;\n  }\n}`,
    ["augmentation"],
  ],
  [
    "an augmentation of a session type",
    `${IMPORT}declare module "./session.js" {\n  interface Session {\n    organization?: VerifiedContext;\n  }\n}`,
    ["augmentation"],
  ],
  [
    "request.organization set outside the hook",
    "export const f = (request: R) => { request.organization = other; };",
    ["set-elsewhere"],
  ],
  [
    "stored on a session object",
    "export const f = (request: R, session: S) => { session.context = request.organization; };",
    ["stored"],
  ],
  [
    "stored in an element",
    "export const f = (request: R) => { store[request.id] = request.organization; };",
    ["stored"],
  ],
  [
    "stored in a module variable",
    "let kept: unknown;\nexport const f = (request: R) => { kept = request.organization; };",
    ["stored"],
  ],
  [
    "stored with a cast",
    "export const f = (req: R) => { cache.entry = req.organization as unknown; };",
    ["stored"],
  ],
  [
    "put in a Map",
    "export const f = (request: R) => { cache.set(request.id, request.organization); };",
    ["stored"],
  ],
  [
    "put in a Set",
    "export const f = (request: R) => { seen.add(request.organization!); };",
    ["stored"],
  ],
  [
    "pushed on a list",
    "export const f = (request: R) => { seen.push(request.organization); };",
    ["stored"],
  ],
  [
    "kept in browser-like storage",
    "export const f = (request: R) => { storage.setItem(k, request.organization); };",
    ["stored"],
  ],
  [
    "stored from this.request",
    "class H {\n  run() {\n    this.saved = this.request.organization;\n  }\n}",
    ["stored"],
  ],
];

/** Uses that keep the context inside one request. None may be reported. */
const CONTROLS: [name: string, source: string][] = [
  [
    "a parameter",
    `${IMPORT}export function scoped(context: VerifiedContext) {\n  return context.organizationId;\n}`,
  ],
  [
    "a local variable",
    `${IMPORT}export function f(request: R) {\n  const context: VerifiedContext | null = request.organization;\n  return context;\n}`,
  ],
  [
    "a local map",
    `${IMPORT}export function f() {\n  const local = new Map<string, VerifiedContext>();\n  return local.size;\n}`,
  ],
  [
    "a variable inside a constructor",
    `${IMPORT}class C {\n  constructor(r: R) {\n    const c: VerifiedContext | null = r.organization;\n    void c;\n  }\n}`,
  ],
  [
    "passing it to the scoped layer",
    "export const f = (request: R) => withOrganization(database, request.organization!, run);",
  ],
  [
    "passing it to authorize",
    "export const f = (request: R) => authorize(request.organization!, permission);",
  ],
  [
    "a type of a function",
    `${IMPORT}export type Handler = (context: VerifiedContext) => Promise<void>;`,
  ],
  [
    "an interface for a parameter object",
    `${IMPORT}export interface Input {\n  context: VerifiedContext;\n}`,
  ],
  [
    "the FastifyRequest augmentation (request lifetime)",
    `${IMPORT}declare module "fastify" {\n  interface FastifyRequest {\n    organization: VerifiedContext | null;\n  }\n}`,
  ],
  [
    "another property named organization",
    "export const f = (row: Row) => { row.organization = name; };",
  ],
  ["a name that is not the type", "let VerifiedContexts = 1; let kept: VerifiedContextual = 2;"],
  ["a comment", "// let current: VerifiedContext\nconst a = 1;"],
];

describe("a VerifiedContext lives for one request: nothing keeps it longer", () => {
  it("the scan reads every shipped source file, the hook's included", () => {
    expect(files.length).toBeGreaterThan(80);
    expect(files).toContain(HOOK_FILE);
    expect(files).toContain("packages/db/src/context.ts");
  });

  it("the real tree keeps no context anywhere", () => {
    expect(files.flatMap((file) => lifetimeFindings(file, read(file)))).toEqual([]);
  });

  it("the hook really does set request.organization, and only the hook may (control for set-elsewhere)", () => {
    const hook = read(HOOK_FILE);
    expect(hook).toMatch(/request\.organization = context;/);
    expect(lifetimeFindings(HOOK_FILE, hook)).toEqual([]);
    expect(formsOf(hook, API_FILE)).toEqual(["set-elsewhere"]);
  });

  it.each(VIOLATIONS)("CONTROL: %s is reported", (_name, source, forms) => {
    expect(formsOf(source)).toEqual(forms);
    // And it is reported in the worker too: the rule is about the type, not about the API.
    expect(formsOf(source, "apps/worker/src/main.ts")).toEqual(forms);
  });

  it.each(CONTROLS)("%s is not reported", (_name, source) => {
    expect(formsOf(source)).toEqual([]);
  });

  it("each violation is reported on its own line", () => {
    const findings = lifetimeFindings(
      API_FILE,
      `${IMPORT}\n\nlet current: VerifiedContext | null = null;`,
    );
    expect(findings).toEqual([{ file: API_FILE, line: 4, form: "module-variable" }]);
  });
});
