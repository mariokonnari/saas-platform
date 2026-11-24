import { readFileSync } from "node:fs";
import path from "node:path";
import { listTs } from "./core-rules.js";
import { stripComments } from "./db-scoped-layer.js";

// Auth stop 3, item 5 (landing row of stop 1b; notes N195 and N206): only the API's auth module may use `sessions.create`,
// `credentials.set`, `credentials.replaceIfUnchanged` (stop 5b, note N226), `authTokens.issue`, `authTokens.consume` and
// `users.markEmailVerified`. Each is an account takeover when
// reached from the wrong place (it takes a user id or a hash and cannot know who is asking).
//
// This is the SECOND guard behind the lint tag `auth:sensitive-callers`: lint reads one file under its own configuration, and a
// mutation of that configuration could switch the rule off; this scan reads the files itself and the test pins the list of
// callers, so a new caller is a visible change of a test.
//
// What it reads: code with the comments removed, `<group>.<function>` with a dot, an optional-chain dot or a bracket string on
// either side, with something before the group (an object). What it CANNOT see (a stated limit): a destructured alias
// (`const { create } = scope.sessions`), a function held in a variable (`const g = scope.sessions; g.create()` is seen only
// as `g.create`, which is not a pair), a name built at run time (`scope[group][fn]`), and a call through `Reflect` or `apply`.
// The package that defines them (packages/db) and the tests are outside the scan: the definition is not a caller, and a test is
// not shipped.

export const SENSITIVE_FUNCTIONS: readonly (readonly [group: string, fn: string])[] = [
  ["sessions", "create"],
  ["credentials", "set"],
  ["credentials", "replaceIfUnchanged"],
  ["authTokens", "issue"],
  ["authTokens", "consume"],
  ["users", "markEmailVerified"],
  // The invitation token's hash (orgs-and-invites stop 4a, the owner's decision N355): not even the auth module; only the worker's token file.
  ["invitations", "storeTokenHash"],
];

/** Sensitive functions the API's auth module may NOT use either: their one caller is an exception file (N355). */
export const NOT_IN_AUTH_MODULE: readonly string[] = ["invitations.storeTokenHash"];

/** The folder whose files may use them. */
export const AUTH_MODULE_DIR = "apps/api/src/auth/";

/** The one exception outside that folder (the owner's decisions, notes N221 and N226): an exact file and an exact function. */
export const AUTH_CALLER_EXCEPTIONS: readonly { file: string; call: string }[] = [
  { file: "apps/worker/src/email-tokens.ts", call: "authTokens.issue" },
  { file: "apps/worker/src/email-tokens.ts", call: "invitations.storeTokenHash" },
];

/**
 * The purposes the exception file may issue, one call each, written as literals (the owner's decision (4), note N226): a function of that
 * file fixes its purpose, so no template can ask it for another one.
 */
export const EXCEPTION_ISSUE_PURPOSES: readonly string[] = ["email_verification", "password_reset"];

/** True when a call outside the auth module is the exact file and function of an exception. */
export const isAuthCallerException = (call: Pick<AuthCaller, "file" | "call">): boolean =>
  AUTH_CALLER_EXCEPTIONS.some(({ file, call: name }) => file === call.file && name === call.call);

export interface AuthCaller {
  file: string;
  line: number;
  call: string;
}

/** `.name`, `?.name` or `["name"]` (with the usual white space), and the name must end there. */
const access = (name: string): string =>
  String.raw`(?:\s*(?:\?\.|\.)\s*${name}\b|\s*(?:\?\.)?\s*\[\s*["'` +
  "`" +
  String.raw`]${name}["'` +
  "`" +
  String.raw`]\s*\])`;

/** `file` is repository-relative with forward slashes. */
export function sensitiveCalls(file: string, source: string): AuthCaller[] {
  const code = stripComments(source);
  return SENSITIVE_FUNCTIONS.flatMap(([group, fn]) => {
    // The lookbehind wants an object before the group: a word character, `$`, `)` or `]`. A bare `sessions.create` has none.
    const pattern = new RegExp(String.raw`(?<=[\w$)\]])${access(group)}${access(fn)}`, "g");
    return [...code.matchAll(pattern)].map((match) => ({
      file,
      line: code.slice(0, match.index).split("\n").length,
      call: `${group}.${fn}`,
    }));
  });
}

/** The shipped source folders that must not use them (the auth module's own folder is listed separately). */
export const SCANNED_DIRS = [
  "apps/api/src",
  "apps/worker/src",
  "apps/ops/src",
  "apps/web/src",
  "packages/core/src",
  "packages/shared/src",
] as const;

export function scanAuthCallers(repoRoot: string): {
  outside: AuthCaller[];
  inside: AuthCaller[];
  filesRead: number;
} {
  const files = SCANNED_DIRS.flatMap((dir) => listTs(repoRoot, dir)).filter(
    (file) => !/\.test\.tsx?$/.test(file),
  );
  const calls = files.flatMap((file) =>
    sensitiveCalls(file, readFileSync(path.join(repoRoot, file), "utf8")),
  );
  return {
    outside: calls.filter(
      (call) =>
        !(call.file.startsWith(AUTH_MODULE_DIR) && !NOT_IN_AUTH_MODULE.includes(call.call)) &&
        !isAuthCallerException(call),
    ),
    inside: calls.filter(
      (call) => call.file.startsWith(AUTH_MODULE_DIR) && !NOT_IN_AUTH_MODULE.includes(call.call),
    ),
    filesRead: files.length,
  };
}

/**
 * The `purpose` of every `authTokens.issue(...)` call in `source`, in order: the text of a string literal, or `null` when the call has no
 * `purpose` property written as `purpose: "<lower_case_literal>"` (a variable, a shorthand `purpose,`, a spread, a template expression). It reads the call's
 * argument up to the matching parenthesis, with the comments removed. Like `sensitiveCalls`, it sees names, not values that flow.
 */
export function issuePurposes(source: string): (string | null)[] {
  const code = stripComments(source);
  const call = new RegExp(
    String.raw`(?<=[\w$)\]])${access("authTokens")}${access("issue")}\s*\(`,
    "g",
  );
  return [...code.matchAll(call)].map((match) => {
    let depth = 1;
    let end = match.index + match[0].length;
    for (; end < code.length && depth > 0; end += 1) {
      if (code[end] === "(") depth += 1;
      else if (code[end] === ")") depth -= 1;
    }
    const argument = code.slice(match.index + match[0].length, end - 1);
    const purposes = [...argument.matchAll(/(?<![\w$])purpose\s*:\s*(["'`])([a-z_]+)\1\s*[,}]/g)];
    const others = [...argument.matchAll(/(?<![\w$])purpose(?![\w$])/g)].length;
    // Exactly one literal purpose, the word nowhere else in the argument (a second `purpose: x` would override the first), and no spread
    // (`{ purpose: "a", ...input }` lets `input` choose).
    const spread = argument.includes("...");
    return purposes.length === 1 && others === 1 && !spread ? (purposes[0]?.[2] ?? null) : null;
  });
}
