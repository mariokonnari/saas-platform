// The pure half of the image check (going-public stop 3, notes N437 and N438): what the production image must contain and send, as
// functions of what was observed, so that each rule is unit-tested on its own (tools/test/image.test.ts) and main.ts only gathers the
// observations from Docker.

/** Every check passed. */
export const EXIT_OK = 0;
/** A check failed. */
export const EXIT_FAILED = 1;

/**
 * The exit codes the apps use, repeated on purpose and not imported (nothing may import an app; the signals check does the same):
 * an invalid configuration (78, do not restart) and a dependency that is not available at start (69, restartable).
 */
export const EXIT_CONFIG = 78;
export const EXIT_UNAVAILABLE = 69;
/** A process ended by SIGKILL, as `wait` reports it: 128 + 9. */
export const EXIT_KILLED = 137;

/** The Content-Security-Policy of deploy/Caddyfile, character for character. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * The headers every response of the container carries, its API answers included (the landing rows "The production host sends
 * Referrer-Policy: no-referrer on every response" and "Subdomain hosting needs CORS with credentials; the production Referrer-Policy, a
 * CSP and the other security headers are not set"; ADR 0016's amendment of 2026-12-04 for X-Robots-Tag). Exact values: a header sent
 * twice arrives joined with ", " and fails.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "strict-transport-security": "max-age=31536000",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
};

/** robots.txt asks every crawler to stay away from every path. Caddy's heredoc ends without a final newline, which robots.txt allows. */
export const ROBOTS_TXT = "User-agent: *\nDisallow: /";

/** The problems with one response's headers: a security header missing or with another value, or a `Server` header. */
export function securityHeaderProblems(
  path: string,
  headers: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = [];
  for (const [name, expected] of Object.entries(SECURITY_HEADERS)) {
    const actual = headers[name];
    if (actual === undefined) problems.push(`${path}: no ${name}`);
    else if (actual !== expected) problems.push(`${path}: ${name} is "${actual}"`);
  }
  if (headers["server"] !== undefined) {
    problems.push(`${path}: a Server header ("${headers["server"]}")`);
  }
  return problems;
}

/** One request to the container and what its answer must be, beyond the security headers. */
export interface ResponseExpectation {
  /** A label for the report. */
  name: string;
  method: "GET" | "POST";
  path: string;
  /** For a POST: sent as JSON with the app's own Origin, as the SPA sends it. */
  body?: unknown;
  status: number;
  /** A header that must have this exact value (lower-case name). */
  header?: readonly [string, string];
  /** The body must contain this text. */
  bodyIncludes?: string;
  /** The body must be exactly this text. */
  bodyEquals?: string;
  /** The body must NOT contain this text (an API path must not answer with the page). */
  bodyExcludes?: string;
}

/** The marker of the SPA's page in its built index.html. */
export const PAGE_MARKER = '<div id="root"></div>';

/**
 * The requests made against the running container. `{script}`, `{style}` and `{font}` are replaced by the built asset paths read from
 * the page and its stylesheet, so no hashed name is written here.
 */
export const RESPONSE_EXPECTATIONS: readonly ResponseExpectation[] = [
  {
    name: "the page",
    method: "GET",
    path: "/",
    status: 200,
    header: ["cache-control", "no-cache"],
    bodyIncludes: PAGE_MARKER,
  },
  {
    name: "a deep link is the page",
    method: "GET",
    path: "/organizations/a/projects",
    status: 200,
    header: ["cache-control", "no-cache"],
    bodyIncludes: PAGE_MARKER,
  },
  {
    name: "the script",
    method: "GET",
    path: "{script}",
    status: 200,
    header: ["cache-control", "public, max-age=31536000, immutable"],
  },
  {
    name: "the stylesheet",
    method: "GET",
    path: "{style}",
    status: 200,
    header: ["cache-control", "public, max-age=31536000, immutable"],
  },
  {
    name: "a font",
    method: "GET",
    path: "{font}",
    status: 200,
    header: ["cache-control", "public, max-age=31536000, immutable"],
  },
  {
    name: "a missing asset is a 404, not the page",
    method: "GET",
    path: "/assets/missing-0000.js",
    status: 404,
    bodyExcludes: PAGE_MARKER,
  },
  {
    name: "robots.txt disallows every crawler",
    method: "GET",
    path: "/robots.txt",
    status: 200,
    bodyEquals: ROBOTS_TXT,
  },
  {
    name: "/api/health is the API's /health (the prefix stripped)",
    method: "GET",
    path: "/api/health",
    status: 200,
    bodyEquals: '{"status":"ok"}',
  },
  {
    name: "/api/auth/options says sign-up is off",
    method: "GET",
    path: "/api/auth/options",
    status: 200,
    bodyEquals: '{"signUp":false}',
  },
  {
    name: "an unknown API path is the API's 404, not the page",
    method: "GET",
    path: "/api/no-such-route",
    status: 404,
    bodyExcludes: PAGE_MARKER,
  },
  {
    name: "/apix is not the API: it is the page",
    method: "GET",
    path: "/apix",
    status: 200,
    bodyIncludes: PAGE_MARKER,
  },
  {
    name: "sign-up is not registered (SIGNUP_ENABLED=false)",
    method: "POST",
    path: "/api/auth/sign-up",
    body: { name: "Image Check", email: "nobody@image-check.test" },
    status: 404,
    bodyExcludes: PAGE_MARKER,
  },
];

/** The problems of one answer against its expectation (status, the named header, the body). */
export function responseProblems(
  expectation: ResponseExpectation,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string,
): string[] {
  const where = `${expectation.method} ${expectation.path}`;
  const problems: string[] = [];
  if (status !== expectation.status) {
    problems.push(`${where}: status ${status}, expected ${expectation.status}`);
  }
  if (expectation.header !== undefined) {
    const [name, value] = expectation.header;
    if (headers[name] !== value) problems.push(`${where}: ${name} is "${headers[name] ?? ""}"`);
  }
  if (expectation.bodyIncludes !== undefined && !body.includes(expectation.bodyIncludes)) {
    problems.push(
      `${where}: the body does not contain ${JSON.stringify(expectation.bodyIncludes)}`,
    );
  }
  if (expectation.bodyEquals !== undefined && body !== expectation.bodyEquals) {
    problems.push(`${where}: the body is ${JSON.stringify(body.slice(0, 200))}`);
  }
  if (expectation.bodyExcludes !== undefined && body.includes(expectation.bodyExcludes)) {
    problems.push(`${where}: the body contains ${JSON.stringify(expectation.bodyExcludes)}`);
  }
  return problems;
}

/** The built asset paths the page and its stylesheet name: the module script, the stylesheet and the first font. */
export function assetPaths(
  page: string,
  stylesheet: string | undefined,
): { script?: string; style?: string; font?: string } {
  const script = /<script type="module"[^>]* src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
  const style = /<link rel="stylesheet"[^>]* href="(\/assets\/[^"]+\.css)"/.exec(page)?.[1];
  const font =
    stylesheet === undefined ? undefined : /url\((\/assets\/[^)]+\.woff2)\)/.exec(stylesheet)?.[1];
  return {
    ...(script === undefined ? {} : { script }),
    ...(style === undefined ? {} : { style }),
    ...(font === undefined ? {} : { font }),
  };
}

/** Files the image must hold: the three programs' entry points, the migrations' journal and the built page. */
export const REQUIRED_FILES = [
  "/app/apps/api/dist/src/main.js",
  "/app/apps/worker/dist/src/main.js",
  "/app/apps/ops/dist/src/main.js",
  "/app/packages/db/drizzle/meta/_journal.json",
  "/app/web/index.html",
] as const;

/**
 * The problems with the image's file list under /app (node_modules left out by the caller): a required file missing, or anything that
 * is a test, test support, development-only code (the demo command, note N184) or a spike. Matched by path segment and file name, so
 * `apps/worker/dist/src/dev/demo-email.js` and `packages/shared/dist/roles.test.js` are both caught.
 */
export function inventoryProblems(paths: readonly string[]): string[] {
  const problems: string[] = [];
  const present = new Set(paths);
  for (const file of REQUIRED_FILES) {
    if (!present.has(file)) problems.push(`missing ${file}`);
  }
  const forbiddenSegment = /^(test|tests|__tests__|test-support|dev|spike|e2e)$/;
  const forbiddenFile = /\.(test|spec)\.[cm]?[jt]sx?$/;
  for (const file of paths) {
    const segments = file.split("/");
    const name = segments.at(-1) ?? "";
    if (segments.slice(0, -1).some((segment) => forbiddenSegment.test(segment))) {
      problems.push(`not allowed in the image: ${file}`);
    } else if (forbiddenFile.test(name) || forbiddenSegment.test(name)) {
      problems.push(`not allowed in the image: ${file}`);
    }
  }
  return problems;
}

/** The supervisor's "started <name> (pid <n>)" lines: each process's pid in the container. */
export function startedPids(log: string): Map<string, number> {
  const pids = new Map<string, number>();
  for (const match of log.matchAll(/^supervisor: started (caddy|api|worker) \(pid (\d+)\)$/gm)) {
    pids.set(match[1]!, Number(match[2]));
  }
  return pids;
}

/** The supervisor's "<name> (pid <n>) exited with code <c>" lines, in order. */
export function exitedProcesses(log: string): Array<{ name: string; code: number }> {
  return [
    ...log.matchAll(/^supervisor: (caddy|api|worker) \(pid \d+\) exited with code (\d+)$/gm),
  ].map((match) => ({ name: match[1]!, code: Number(match[2]) }));
}

export const PROCESS_NAMES = ["caddy", "api", "worker"] as const;
export type ProcessName = (typeof PROCESS_NAMES)[number];

/**
 * One process was killed: the container must stop by itself, with the killed process's code (137), after the two others were stopped
 * and exited cleanly (0), within the deadline.
 */
export function judgeKillRun(
  killed: ProcessName,
  run: { exitCode: number | undefined; log: string; seconds: number; deadlineSeconds: number },
): string[] {
  const problems: string[] = [];
  if (run.exitCode === undefined) {
    return [
      `the container did not stop within ${run.deadlineSeconds} s after ${killed} was killed`,
    ];
  }
  if (run.exitCode !== EXIT_KILLED) {
    problems.push(`the container exited with ${run.exitCode}, expected ${EXIT_KILLED}`);
  }
  const exits = exitedProcesses(run.log);
  if (exits[0]?.name !== killed || exits[0]?.code !== EXIT_KILLED) {
    problems.push(
      `the first exit was not ${killed} with ${EXIT_KILLED}: ${JSON.stringify(exits[0])}`,
    );
  }
  for (const other of PROCESS_NAMES.filter((name) => name !== killed)) {
    const exit = exits.find((entry) => entry.name === other);
    if (exit === undefined) problems.push(`${other} never exited`);
    else if (exit.code !== 0) problems.push(`${other} exited with ${exit.code}, not cleanly`);
  }
  if (!run.log.includes(`supervisor: ${killed} exited on its own: stopping the container`)) {
    problems.push("the supervisor did not say why it stopped the container");
  }
  return problems;
}

/** SIGTERM to the container: each process exits 0, the container exits 0, within the deadline. */
export function judgeTermRun(run: {
  exitCode: number | undefined;
  log: string;
  deadlineSeconds: number;
}): string[] {
  if (run.exitCode === undefined) {
    return [`the container did not stop within ${run.deadlineSeconds} s of SIGTERM`];
  }
  const problems: string[] = [];
  if (run.exitCode !== 0) problems.push(`the container exited with ${run.exitCode}, expected 0`);
  if (!run.log.includes("supervisor: received SIGTERM: stopping all processes")) {
    problems.push("the supervisor did not log the SIGTERM");
  }
  const exits = exitedProcesses(run.log);
  for (const name of PROCESS_NAMES) {
    const exit = exits.find((entry) => entry.name === name);
    if (exit === undefined) problems.push(`${name} never exited`);
    else if (exit.code !== 0) problems.push(`${name} exited with ${exit.code}`);
  }
  if (!run.log.includes("supervisor: every process stopped cleanly")) {
    problems.push("the supervisor did not report a clean stop");
  }
  return problems;
}

/** The container refused to start: it stopped by itself with this code, and its output never holds a secret. */
export function judgeRefusalRun(
  expectedCode: number,
  run: { exitCode: number | undefined; log: string; deadlineSeconds: number },
  mustSay: string,
  secrets: readonly string[],
): string[] {
  if (run.exitCode === undefined) {
    return [`the container did not stop within ${run.deadlineSeconds} s`];
  }
  const problems: string[] = [];
  if (run.exitCode !== expectedCode) {
    problems.push(`the container exited with ${run.exitCode}, expected ${expectedCode}`);
  }
  if (!run.log.includes(mustSay))
    problems.push(`the output does not say ${JSON.stringify(mustSay)}`);
  for (const secret of secrets) {
    if (secret !== "" && run.log.includes(secret)) problems.push("the output holds a secret value");
  }
  return problems;
}

/** Every case the check must run, by label, so that a case dropped from main.ts is a failure and not a shorter green list. */
export const EXPECTED_CASES = [
  "image: built",
  "image: no test, no dev code, required files present",
  "image: runs as a user that is not root",
  "secrets: the scan finds what is planted (a default rule, the URL rule, a .env, an environment name, in a deleted layer)",
  "secrets: the image holds none (every layer's files and contents, and its environment)",
  "database: ops bootstrap from the image over verify-full",
  "database: ops migrate from the image over verify-full",
  "container: starts with the production settings",
  "headers and routes",
  "worker: takes a job and sends the email through the HTTPS API",
  "browser: the login page renders with no CSP violation",
  "memory: information only",
  "SIGTERM: a request held open finishes, then every process exits 0",
  "kill caddy: the container stops",
  "kill api: the container stops",
  "kill worker: the container stops",
  "refusal: a superuser URL stops the container with 78",
  "refusal: no trusted CA stops the container with 69 (verify-full is real)",
  "refusal: no CADDY_TRUSTED_PROXIES stops the container with 78",
  "refusal: a wrong mail API key stops the container with 69",
] as const;

/**
 * What the fake provider accepted for `address` (going-public stop 7): exactly one message, to that address alone, from the test sender,
 * with a Message-ID header that is also the idempotency key (so a retried job is sent once), and the worker's user agent.
 */
export function receivedMailProblems(accepted: unknown, address: string): string[] {
  if (!Array.isArray(accepted)) return ["the fake provider's list is not an array"];
  const forAddress = accepted.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      JSON.stringify((entry as Record<string, unknown>)["to"]) === JSON.stringify([address]),
  );
  if (forAddress.length !== 1) {
    return [`expected one message to the address alone, found ${forAddress.length}`];
  }
  const mail = forAddress[0]!;
  const problems: string[] = [];
  if (mail["from"] !== "onboarding@resend.dev") problems.push("the sender is not the test sender");
  const messageId = mail["messageIdHeader"];
  if (typeof messageId !== "string" || !/^<[^<>@\s]+@resend\.dev>$/.test(messageId)) {
    problems.push("the Message-ID header is missing or not <id@resend.dev>");
  } else if (mail["idempotencyKey"] !== messageId) {
    problems.push("the idempotency key is not the Message-ID");
  }
  if (mail["userAgent"] !== "saas-platform-worker")
    problems.push("the user agent is not the worker's");
  return problems;
}

/** The expected cases that were not run. */
export function missingCases(ran: readonly string[]): string[] {
  return EXPECTED_CASES.filter((label) => !ran.includes(label));
}

/**
 * The memory log of going-public stop 4 (the owner's Q3 = B, N444): the container's log holds a "memory" line from the API and one from
 * the worker, each with a positive resident size in MiB. Each Node process writes one at start, so a ready container has both.
 */
export function memoryLogProblems(log: string): string[] {
  const seen = new Set<string>();
  for (const line of log.split("\n")) {
    if (!line.startsWith("{")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry["msg"] === "memory" && typeof entry["rssMiB"] === "number" && entry["rssMiB"] > 0) {
      seen.add(String(entry["service"]));
    }
  }
  return ["api", "worker"]
    .filter((service) => !seen.has(service))
    .map((service) => `no memory line from the ${service}`);
}
