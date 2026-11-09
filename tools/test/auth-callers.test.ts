import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AUTH_CALLER_EXCEPTIONS,
  isAuthCallerException,
  scanAuthCallers,
  sensitiveCalls,
} from "../src/policy/auth-callers.js";

// Auth stop 3, item 5 (notes N195 and N206): only apps/api/src/auth may use the five sensitive data functions. This scan is the
// second guard behind the lint tag `auth:sensitive-callers` (proved on fixtures in lint-boundaries.test.ts). Every shape has a
// violating sample and a legitimate one (the controls), and the real tree is pinned.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const found = (source: string) => sensitiveCalls("apps/api/src/x.ts", source).map((c) => c.call);

describe("what the scan sees", () => {
  it.each([
    ["scope.sessions.create({ userId })", ["sessions.create"]],
    ["scope.credentials.set({ userId })", ["credentials.set"]],
    ["scope.authTokens.issue({ userId })", ["authTokens.issue"]],
    ["scope.authTokens.consume({ hash })", ["authTokens.consume"]],
    ["scope.users.markEmailVerified({ userId })", ["users.markEmailVerified"]],
    ["scope.sessions?.create(x)", ["sessions.create"]],
    ['scope.sessions["create"](x)', ["sessions.create"]],
    ['scope["sessions"].create(x)', ["sessions.create"]],
    ['scope["authTokens"]["consume"](x)', ["authTokens.consume"]],
    ["const f = scope.sessions.create;", ["sessions.create"]],
    ["a.b.c.users.markEmailVerified(x)", ["users.markEmailVerified"]],
    ["scope\n  .sessions\n  .create(x)", ["sessions.create"]],
    ["getScope().sessions.create(x)", ["sessions.create"]],
  ])("flags %j", (source, expected) => {
    expect(found(source)).toEqual(expected);
  });

  it.each([
    ["a bare sessions.create (no object)", "sessions.create(x)"],
    ["another function of the same group", "scope.sessions.revoke(x)"],
    ["the same function name on another group", "scope.cache.create(x)"],
    ["a group name in a different position", "scope.users.create(x)"],
    ["credentials.get", "scope.credentials.get(x)"],
    ["a comment", "// scope.sessions.create(x)\n/* scope.users.markEmailVerified(x) */"],
    ["a longer name", "scope.mysessions.create(x)"],
    ["a longer function name", "scope.sessions.createdAt(x)"],
  ])("does not flag %s", (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  it("states its limit: a destructured alias is NOT seen", () => {
    expect(found("const { create } = scope.sessions; create(x);")).toEqual([]);
    expect(found("const { sessions } = scope; sessions.create(x);")).toEqual([]);
  });

  it("reports the line", () => {
    expect(sensitiveCalls("f.ts", "a;\nb;\nscope.sessions.create(x);")[0]?.line).toBe(3);
  });
});

describe("the real tree", () => {
  it("reads a real list of files (so an empty list cannot pass)", () => {
    expect(scanAuthCallers(repoRoot).filesRead).toBeGreaterThan(20);
  });

  it("has no caller outside apps/api/src/auth", () => {
    expect(scanAuthCallers(repoRoot).outside).toEqual([]);
  });

  it("the callers inside the auth module are listed", () => {
    // Stop 5 adds the flows; each caller is then a visible edit of this list.
    expect(
      scanAuthCallers(repoRoot).inside.map((c) => `${path.basename(c.file)}: ${c.call}`),
    ).toEqual([
      "routes.ts: credentials.set",
      "routes.ts: credentials.set",
      "routes.ts: authTokens.consume",
      "routes.ts: users.markEmailVerified",
      "session.ts: sessions.create",
    ]);
  });
});

describe("the one exception (the owner's decision, note N221)", () => {
  const FILE = "apps/worker/src/verification-token.ts";

  it("is exactly one file and one function", () => {
    expect(AUTH_CALLER_EXCEPTIONS).toEqual([{ file: FILE, call: "authTokens.issue" }]);
  });

  it("the real file makes that call once, and it is the only call of the five in the worker", () => {
    const source = readFileSync(path.join(repoRoot, FILE), "utf8");
    expect(sensitiveCalls(FILE, source).map((c) => c.call)).toEqual(["authTokens.issue"]);
  });

  it.each([
    ["the same file, another function", FILE, "credentials.set"],
    ["the same file, the other token function", FILE, "authTokens.consume"],
    ["another worker file, the same function", "apps/worker/src/handlers.ts", "authTokens.issue"],
    ["another app, the same function", "apps/ops/src/main.ts", "authTokens.issue"],
  ])("%s is not excepted", (_name, file, call) => {
    expect(isAuthCallerException({ file, call })).toBe(false);
  });

  it("the file and the function together are excepted (control)", () => {
    expect(isAuthCallerException({ file: FILE, call: "authTokens.issue" })).toBe(true);
  });
});
