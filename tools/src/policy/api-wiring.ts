import { readFileSync } from "node:fs";
import path from "node:path";
import { listTs } from "./core-rules.js";
import { stripComments } from "./db-scoped-layer.js";
import { callArguments } from "./worker-wiring.js";

// Wiring rules for the entry points of the API and the worker (auth stop 3a, item 6). `main.ts` is wiring with no test of its
// own, so these are text scans of the one thing each must do (or must not do), like the worker's pool wiring.
//
//   API     main.ts imports `warmUpPasswords` from "@saas/core", calls `warmUpOrExit` with it, and the `await` of that call comes
//           BEFORE `app.listen`. A warm-up after listen would let a login arrive before the dummy hash exists.
//   WORKER  main.ts names the password module nowhere: the worker never hashes a password and must not pay for the dummy.
//
// What a text scan cannot see: a second listen call, or a warm-up wrapped in a function that is never called.

export function apiWarmUpProblems(mainSource: string): string[] {
  const code = stripComments(mainSource);
  const problems: string[] = [];
  if (!/\bimport\s*\{[^}]*\bwarmUpPasswords\b[^}]*\}\s*from\s*["']@saas\/core["']/.test(code)) {
    problems.push('warmUpPasswords is not imported from "@saas/core"');
  }
  const call = /\bawait\s+warmUpOrExit\s*\(\s*\{[^}]*\bwarmUp\s*:\s*warmUpPasswords\b/.exec(code);
  if (call === null) {
    problems.push("there is no `await warmUpOrExit({ warmUp: warmUpPasswords ... })`");
  }
  const listen = /\bapp\s*\.\s*listen\s*\(/.exec(code);
  if (listen === null) problems.push("there is no app.listen call");
  if (call !== null && listen !== null && call.index > listen.index) {
    problems.push("the warm-up comes after app.listen");
  }
  return problems;
}

export function workerWarmUpProblems(mainSource: string): string[] {
  return /\bwarmUpPasswords\b|\bhashPassword\b|\bcheckPassword\b/.test(stripComments(mainSource))
    ? ["the worker's main.ts uses the password module"]
    : [];
}

/**
 * How main.ts builds the app. `buildApp` has two parameters a deployment must not reach or lose: `plugins` is a seam for tests
 * (a route added through it runs in the real app), and `trustProxyHops` must really come from TRUSTED_PROXY_HOPS. So the one call
 * in main.ts must be EXACTLY its eight properties, written directly: no `plugins`, no spread, no variable holding the options. The
 * seventh, `signUp` (going-public stop 2, ADR 0016 D4), must come from SIGNUP_ENABLED: a hard-coded `true` would open sign-up in production.
 * The eighth, `demo` (going-public stop 6.2), must come from DEMO_ENABLED, for the same reason; and `demoStorageRead`, the storage fuse's
 * test seam, must not appear at all.
 */
export function apiBuildAppProblems(mainSource: string): string[] {
  const args = callArguments(stripComments(mainSource), "buildApp");
  if (args === undefined) return ["there is no buildApp(...) call"];
  const exact =
    /^\s*\{\s*logLevel\s*:\s*env\.LOG_LEVEL\s*,\s*trustProxyHops\s*:\s*env\.TRUSTED_PROXY_HOPS\s*,\s*database\s*,\s*session\s*:\s*sessionSettingsFrom\(env\)\s*,\s*appOrigin\s*:\s*appOriginFrom\(env\)\s*,\s*rateLimitKey\s*:\s*env\.RATE_LIMIT_KEY_SECRET\s*,\s*signUp\s*:\s*env\.SIGNUP_ENABLED\s*,\s*demo\s*:\s*env\.DEMO_ENABLED\s*,?\s*\}\s*$/;
  return exact.test(args)
    ? []
    : [
        "buildApp must be called with exactly logLevel, trustProxyHops, database, session, appOrigin, rateLimitKey, signUp and demo, each from the environment",
      ];
}

/** The shipped files (no tests) that call `buildApp`. Only apps/api/src/main.ts may. The definition is not a call. */
export function buildAppCallers(repoRoot: string): string[] {
  return ["apps/api/src", "apps/worker/src", "apps/ops/src"]
    .flatMap((dir) => listTs(repoRoot, dir))
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .filter((file) => {
      const code = stripComments(readFileSync(path.join(repoRoot, file), "utf8"));
      return /(?<![\w$.])buildApp\s*\(/.test(code.replace(/\bfunction\s+buildApp\s*\(/g, ""));
    })
    .sort();
}
