import { stripComments } from "./db-scoped-layer.js";

// One wiring rule of apps/worker/src/main.ts (jobs-and-email sub-step 5b; notes N166 (4), N168 and N170 (2)): the
// `Database` that the job handlers run their transactions on is sized by the worker's rule, `jobWorkerPoolSize()` (the
// total concurrency of the system queues plus headroom). The rule is tested where it lives (packages/db), but nothing
// tested that the application USES it, so a literal number in `main.ts` would have gone unnoticed (the mutation `max: 2`
// survived in 5a). `main.ts` is wiring with no test of its own, so this is a text scan of that one call.
//
// The rule: `main.ts` imports `jobWorkerPoolSize` from "@saas/db", and its one `createDatabase({ ... })` call has the
// property `max: jobWorkerPoolSize()`, written directly. What a text scan cannot see: a second `Database` made
// elsewhere, and a `max` that is computed in a way that merely looks the same.

/** The text between the parentheses of the first call of `name`, balanced, or undefined. Comments are already removed. */
export function callArguments(code: string, name: string): string | undefined {
  const start = new RegExp(`(?<![\\w$.])${name}\\s*\\(`).exec(code);
  if (start === null) return undefined;
  let depth = 1;
  for (let i = start.index + start[0].length; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return code.slice(start.index + start[0].length, i);
    }
  }
  return undefined;
}

/** What is wrong with the way `main.ts` sizes its Database, one sentence each, or an empty list. */
export function poolWiringProblems(source: string): string[] {
  const code = stripComments(source);
  const problems: string[] = [];
  if (!/\bimport\s*\{[^}]*\bjobWorkerPoolSize\b[^}]*\}\s*from\s*["']@saas\/db["']/.test(code)) {
    problems.push('jobWorkerPoolSize is not imported from "@saas/db"');
  }
  const args = callArguments(code, "createDatabase");
  if (args === undefined) {
    problems.push("there is no createDatabase(...) call");
  } else if (!/(?<![\w$.])max\s*:\s*jobWorkerPoolSize\s*\(\s*\)/.test(args)) {
    problems.push(
      "the createDatabase call does not have the property `max: jobWorkerPoolSize()` (a literal, a variable or no `max` sizes the pool by hand)",
    );
  }
  return problems;
}
