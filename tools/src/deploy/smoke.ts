import { randomInt } from "node:crypto";
import http from "node:http";
import https from "node:https";
import {
  assetPaths,
  RESPONSE_EXPECTATIONS,
  responseProblems,
  SECURITY_HEADERS,
  type ResponseExpectation,
} from "../image/check.js";

// The smoke test of the live service after a deploy (going-public stop 5, note N446; ADR 0016, the amendment for stop 5): the requests
// and the judgement. smoke-main.ts runs it, retries it once and adds the browser half.
//
// It never logs in and never counts against a limit: the two POSTs go to the login route but are refused by the CSRF guard, which runs
// before the limiter (the test "a request refused by CSRF is not counted").

/** The one address this smoke test may be pointed at. It is public: the README's reader visits it. */
export const LIVE_ORIGIN = "https://saas-platform-demo-nbri.onrender.com";

/**
 * `full`: this release, checked value by value.
 * `restored`: an older version that was put back. It may differ from today's exact values (a header's text, robots.txt's bytes), so
 * only what every version must do is checked.
 */
export type SmokeMode = "full" | "restored";

export interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}
export type Send = (
  method: "GET" | "POST",
  path: string,
  headers?: Record<string, string>,
  body?: string,
) => Promise<Answer>;

/** One request with Node's own client, which sends exactly the headers it is given (fetch decides on Sec-Fetch-* by itself). */
export function senderFor(origin: string, timeoutMs = 60_000): Send {
  const client = origin.startsWith("https:") ? https : http;
  return (method, path, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const request = client.request(
        new URL(path, origin),
        { method, headers, agent: false, signal: AbortSignal.timeout(timeoutMs) },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: Object.fromEntries(
                Object.entries(response.headers).map(([name, value]) => [name, String(value)]),
              ),
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      request.on("error", reject);
      request.end(body);
    });
}

/** The image check's expectations that hold on the live service too. `{script}`, `{style}` and `{font}` are filled from the page. */
const LIVE_NAMES = [
  "a deep link is the page",
  "the script",
  "the stylesheet",
  "a font",
  "a missing asset is a 404, not the page",
  "robots.txt disallows every crawler",
  "/api/health is the API's /health (the prefix stripped)",
  "/api/auth/options says sign-up is off",
  "an unknown API path is the API's 404, not the page",
];
const LOGIN_PAGE: ResponseExpectation = {
  ...RESPONSE_EXPECTATIONS.find(({ name }) => name === "the page")!,
  name: "the login page",
  path: "/login",
};
const RESTORED_NAMES = [
  "/api/health is the API's /health (the prefix stripped)",
  "/api/auth/options says sign-up is off",
];

function expectationsOf(names: readonly string[]): ResponseExpectation[] {
  return names.map((name) => {
    const found = RESPONSE_EXPECTATIONS.find((expectation) => expectation.name === name);
    if (found === undefined) throw new Error(`no expectation called "${name}"`);
    return found;
  });
}

/** The five headers. The live edge adds a Server header of its own, so that one is not judged here (the image check does). */
function headerProblems(where: string, mode: SmokeMode, headers: Answer["headers"]): string[] {
  return Object.entries(SECURITY_HEADERS).flatMap(([name, expected]) => {
    const actual = headers[name];
    if (actual === undefined) return [`${where}: no ${name}`];
    return mode === "full" && actual !== expected ? [`${where}: ${name} is "${actual}"`] : [];
  });
}

/** robots.txt read as a crawler reads it: comments and blank lines apart, every crawler is told to stay out of everything. */
export function disallowsEverything(robots: string): boolean {
  const lines = robots
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/#.*$/, "")
        .trim()
        .toLowerCase()
        .replace(/\s*:\s*/, ":"),
    )
    .filter((line) => line !== "");
  return lines.length === 2 && lines[0] === "user-agent:*" && lines[1] === "disallow:/";
}

/** Every problem of the live service; empty when it is well. */
export async function smokeProblems(
  origin: string,
  send: Send,
  mode: SmokeMode,
): Promise<string[]> {
  const problems: string[] = [];
  const ask = async (...request: Parameters<Send>): Promise<Answer | undefined> => {
    const where = `${request[0]} ${request[1]}`;
    try {
      const answer = await send(...request);
      problems.push(...headerProblems(where, mode, answer.headers));
      return answer;
    } catch (error) {
      const { name, code } = error as { name?: string; code?: string };
      problems.push(`${where}: no answer (${code ?? name ?? "unknown"})`);
      return undefined;
    }
  };
  const judge = (expectation: ResponseExpectation, answer: Answer | undefined) => {
    if (answer === undefined) return;
    problems.push(...responseProblems(expectation, answer.status, answer.headers, answer.body));
  };

  const page = await ask("GET", LOGIN_PAGE.path);
  judge(LOGIN_PAGE, page);

  if (mode === "full") {
    const { script, style } = assetPaths(page?.body ?? "", undefined);
    let font: string | undefined;
    for (const expectation of expectationsOf(LIVE_NAMES)) {
      const path = { "{script}": script, "{style}": style, "{font}": font }[expectation.path];
      if (expectation.path.startsWith("{") && path === undefined) {
        problems.push(`${expectation.name}: the page or its stylesheet does not name one`);
        continue;
      }
      const answer = await ask(expectation.method, path ?? expectation.path);
      judge({ ...expectation, path: path ?? expectation.path }, answer);
      if (expectation.path === "{style}") font = assetPaths("", answer?.body).font;
    }
  } else {
    for (const expectation of expectationsOf(RESTORED_NAMES)) {
      judge(expectation, await ask(expectation.method, expectation.path));
    }
    const robots = await ask("GET", "/robots.txt");
    if (robots !== undefined && !(robots.status === 200 && disallowsEverything(robots.body))) {
      problems.push("GET /robots.txt: it does not disallow every crawler");
    }
  }

  for (const [what, headers] of [
    ["a foreign Origin", { origin: "https://smoke-test.example" }],
    ["Sec-Fetch-Site: cross-site", { origin, "sec-fetch-site": "cross-site" }],
  ] as const) {
    // An empty object: were the guard gone, the route would refuse the body and still log nobody in.
    const answer = await ask(
      "POST",
      "/api/auth/login",
      { ...headers, "content-type": "application/json" },
      "{}",
    );
    if (answer !== undefined && answer.status !== 403) {
      problems.push(`POST /api/auth/login with ${what}: status ${answer.status}, expected 403`);
    }
  }

  // The edge refuses a request that carries a CF-Connecting-IP of its own (going-public stop 5b, note N447): the property that lets the
  // API believe that header (apps/api/src/client-address.ts). Refused BY THE EDGE means a 403 without our CSP, which Caddy puts on every
  // answer of ours. Both modes: it is the edge's behaviour, not the image's. A TEST-NET-3 value (RFC 5737), a different one each run.
  const forged = { "cf-connecting-ip": `203.0.113.${randomInt(1, 255)}` };
  try {
    const answer = await send("GET", "/api/health", forged);
    const ours = answer.headers["content-security-policy"] !== undefined;
    if (answer.status !== 403 || ours) {
      problems.push(
        `GET /api/health with a CF-Connecting-IP of the client's: status ${answer.status}${ours ? " with our CSP" : ""}, expected the edge's 403 without it`,
      );
    }
  } catch (error) {
    const { name, code } = error as { name?: string; code?: string };
    problems.push(
      `GET /api/health with a CF-Connecting-IP of the client's: no answer (${code ?? name ?? "unknown"})`,
    );
  }
  return problems;
}

/**
 * The smoke test, and once more after a wait when it failed (the owner's refinement of D3): only two failures in a row are a verdict,
 * so a lost packet does not undo a good release. The first failure is reported either way.
 */
export async function twice(
  attempt: () => Promise<string[]>,
  report: (attempt: number, problems: string[]) => void,
  wait: () => Promise<void>,
): Promise<boolean> {
  const first = await attempt();
  report(1, first);
  if (first.length === 0) return true;
  await wait();
  const second = await attempt();
  report(2, second);
  return second.length === 0;
}
