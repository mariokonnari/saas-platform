import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  disallowsEverything,
  LIVE_ORIGIN,
  senderFor,
  smokeProblems,
  twice,
  type SmokeMode,
} from "../src/deploy/smoke.js";
import { PAGE_MARKER, ROBOTS_TXT, SECURITY_HEADERS } from "../src/image/check.js";

// The live smoke test (going-public stop 5, note N446) against a small server on this machine that answers like the live service, and
// then with one thing wrong at a time. Nothing here opens a connection to the live service.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
}
type Spoil = (request: http.IncomingMessage, reply: Reply) => void;

const ASSET = { "cache-control": "public, max-age=31536000, immutable" };
const PAGE = `<script type="module" crossorigin src="/assets/app-1.js"></script><link rel="stylesheet" crossorigin href="/assets/app-1.css">${PAGE_MARKER}`;

let server: http.Server;
let origin: string;
let spoil: Spoil = () => undefined;
const seen: string[] = [];

function replyTo(request: http.IncomingMessage): Reply {
  const ok = (body: string, headers: Record<string, string> = {}): Reply => ({
    status: 200,
    headers,
    body,
  });
  const refused = (status: number): Reply => ({ status, headers: {}, body: '{"error":"no"}' });
  if (request.method === "POST" && request.url === "/api/auth/login") {
    const foreign = request.headers.origin !== origin;
    return refused(foreign || request.headers["sec-fetch-site"] === "cross-site" ? 403 : 400);
  }
  switch (request.url) {
    case "/assets/app-1.js":
      return ok("js", ASSET);
    case "/assets/app-1.css":
      return ok("src: url(/assets/f.woff2)", ASSET);
    case "/assets/f.woff2":
      return ok("font", ASSET);
    case "/robots.txt":
      return ok(ROBOTS_TXT);
    case "/api/health":
      return ok('{"status":"ok"}');
    case "/api/auth/options":
      return ok('{"signUp":false}');
  }
  if (/^\/(api|assets)\//.test(request.url ?? "")) return refused(404);
  return ok(PAGE, { "cache-control": "no-cache" });
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const viaHeader = "cf-connecting-ip" in request.headers;
    seen.push(`${request.method} ${request.url}${viaHeader ? " (cf-connecting-ip)" : ""}`);
    let reply: Reply;
    if (viaHeader) {
      // The edge refuses a client's own CF-Connecting-IP before our origin: none of our headers (going-public stop 5b, N447).
      reply = { status: 403, headers: { server: "cloudflare" }, body: "error code: 1000" };
    } else {
      reply = replyTo(request);
      // The live edge adds its own Server header, which the smoke test must accept.
      reply.headers = { ...SECURITY_HEADERS, server: "cloudflare", ...reply.headers };
    }
    spoil(request, reply);
    response.writeHead(reply.status, reply.headers).end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

async function check(mode: SmokeMode, change: Spoil = () => undefined): Promise<string[]> {
  spoil = change;
  seen.length = 0;
  return smokeProblems(origin, senderFor(origin, 5_000), mode);
}
/** Spoils OUR ORIGIN's answer on one path. The request with a client's CF-Connecting-IP is the edge's to answer, so it is left alone. */
const on =
  (url: string, change: (reply: Reply) => void): Spoil =>
  (request, reply) => {
    if (request.url === url && !("cf-connecting-ip" in request.headers)) change(reply);
  };
const status = (value: number) => (reply: Reply) => {
  reply.status = value;
};
const body = (value: string) => (reply: Reply) => {
  reply.body = value;
};
const header = (name: string, value: string | undefined) => (reply: Reply) => {
  if (value === undefined) delete reply.headers[name];
  else reply.headers[name] = value;
};

describe("a healthy service", () => {
  it.each(["full", "restored"] as const)(
    "has no problem (%s), and the only POSTs are the two the guard refuses",
    async (mode) => {
      expect(await check(mode)).toEqual([]);
      expect(seen.filter((line) => line.startsWith("POST"))).toEqual([
        "POST /api/auth/login",
        "POST /api/auth/login",
      ]);
      const assets = seen.filter((line) => /app-1|f\.woff2/.test(line));
      expect(assets).toHaveLength(mode === "full" ? 3 : 0);
      expect(seen.filter((line) => line.endsWith("(cf-connecting-ip)"))).toEqual([
        "GET /api/health (cf-connecting-ip)",
      ]);
    },
  );
});

describe("negative controls: one thing wrong", () => {
  const COMMENTED = `# rollback drill\n${ROBOTS_TXT}`;

  it.each<[string, Spoil, string]>([
    ["the page is down", on("/login", status(502)), "GET /login: status 502"],
    ["the API is down", on("/api/health", status(502)), "GET /api/health: status 502"],
    ["sign-up is on", on("/api/auth/options", body('{"signUp":true}')), "GET /api/auth/options"],
    [
      "robots.txt lets crawlers in",
      on("/robots.txt", body("User-agent: *\nDisallow:")),
      "GET /robots.txt",
    ],
    [
      "one header is missing",
      on("/api/health", header("x-robots-tag", undefined)),
      "GET /api/health: no x-robots-tag",
    ],
    ["the script is missing", on("/assets/app-1.js", status(404)), "/assets/app-1.js: status 404"],
    [
      "the font's cache header changed",
      on("/assets/f.woff2", header("cache-control", "no-store")),
      "/assets/f.woff2: cache-control",
    ],
    [
      "the page names no script",
      on("/login", body(PAGE_MARKER)),
      "the script: the page or its stylesheet does not name one",
    ],
    [
      "an API path answers with the page",
      on("/api/no-such-route", body(PAGE)),
      "/api/no-such-route: the body contains",
    ],
  ])("%s", async (_what, change, expected) => {
    expect((await check("full", change)).join("\n")).toContain(expected);
  });

  it("the CSRF guard gone: each of the two requests is a problem of its own", async () => {
    const cases: Array<[string, (request: http.IncomingMessage) => boolean]> = [
      ["a foreign Origin", (request) => request.headers.origin !== origin],
      ["Sec-Fetch-Site: cross-site", (request) => "sec-fetch-site" in request.headers],
    ];
    for (const [what, isIt] of cases) {
      const problems = await check("full", (request, reply) => {
        if (request.method === "POST" && isIt(request)) reply.status = 400;
      });
      expect(problems).toEqual([`POST /api/auth/login with ${what}: status 400, expected 403`]);
    }
  });

  // Going-public stop 5b (N447): the edge's refusal that the API relies on, checked in both modes.
  const viaHeader = (request: http.IncomingMessage) => "cf-connecting-ip" in request.headers;
  it.each(["full", "restored"] as const)(
    "%s: the edge lets a client's CF-Connecting-IP through to our origin",
    async (mode) => {
      const problems = await check(mode, (request, reply) => {
        if (!viaHeader(request)) return;
        Object.assign(reply, {
          status: 200,
          headers: { ...SECURITY_HEADERS },
          body: '{"status":"ok"}',
        });
      });
      expect(problems).toEqual([
        "GET /api/health with a CF-Connecting-IP of the client's: status 200 with our CSP, expected the edge's 403 without it",
      ]);
    },
  );

  it.each(["full", "restored"] as const)(
    "%s: a 403 from our origin, not from the edge, is not the edge's refusal",
    async (mode) => {
      const problems = await check(mode, (request, reply) => {
        if (viaHeader(request)) reply.headers = { ...SECURITY_HEADERS };
      });
      expect(problems).toEqual([
        "GET /api/health with a CF-Connecting-IP of the client's: status 403 with our CSP, expected the edge's 403 without it",
      ]);
    },
  );

  it("the edge answers that request with another status: a problem", async () => {
    const problems = await check("full", (request, reply) => {
      if (viaHeader(request)) reply.status = 400;
    });
    expect(problems).toEqual([
      "GET /api/health with a CF-Connecting-IP of the client's: status 400, expected the edge's 403 without it",
    ]);
  });

  it("no connection at all is a list of problems, not a crash", async () => {
    const nowhere = "http://127.0.0.1:1";
    const problems = await smokeProblems(nowhere, senderFor(nowhere, 2_000), "restored");
    expect(problems.length).toBeGreaterThan(3);
    expect(problems[0]).toMatch(/^GET \/login: no answer \(/);
  });

  it("the drill's image (robots.txt with a comment line added) fails the full check and passes the restored one: harmless, but caught", async () => {
    const drill = on("/robots.txt", body(COMMENTED));
    expect(await check("full", drill)).toEqual([
      expect.stringContaining("GET /robots.txt: the body is"),
    ]);
    expect(await check("restored", drill)).toEqual([]);
  });

  it("restored still fails on what every version must do, and accepts an older header value", async () => {
    for (const change of [
      on("/api/health", status(500)),
      on("/robots.txt", body("User-agent: *\nAllow: /")),
      on("/login", header("content-security-policy", undefined)),
    ]) {
      expect(await check("restored", change)).toHaveLength(1);
    }
    const older = on("/login", header("strict-transport-security", "max-age=1"));
    expect(await check("restored", older)).toEqual([]);
    expect(await check("full", older)).toHaveLength(1);
  });

  it("robots.txt as a crawler reads it", () => {
    for (const good of [ROBOTS_TXT, COMMENTED, "user-agent : *\r\n\r\ndisallow: / # all\r\n"])
      expect(disallowsEverything(good), good).toBe(true);
    for (const bad of [
      "",
      "# Disallow: /",
      `${ROBOTS_TXT}\nAllow: /`,
      "User-agent: a\nDisallow: /",
    ])
      expect(disallowsEverything(bad), bad).toBe(false);
  });
});

describe("two failures before a verdict (the owner's refinement of D3)", () => {
  const run = async (results: string[][]) => {
    const events: string[] = [];
    let attempts = 0;
    const passed = await twice(
      () => Promise.resolve(results[attempts++]!),
      (attempt, problems) => {
        events.push(`${attempt}:${problems.length}`);
      },
      () => {
        events.push("wait");
        return Promise.resolve();
      },
    );
    return { passed, events, attempts };
  };

  it("a first pass is enough", async () => {
    expect(await run([[]])).toEqual({ passed: true, events: ["1:0"], attempts: 1 });
  });
  it("a blip is reported, and forgiven after one wait", async () => {
    expect(await run([["x"], []])).toEqual({
      passed: true,
      events: ["1:1", "wait", "2:0"],
      attempts: 2,
    });
  });
  it("two failures are a verdict, and there is no third try", async () => {
    expect(await run([["x"], ["y"], []])).toMatchObject({ passed: false, attempts: 2 });
  });
});

describe("the one address", () => {
  it("is the same in the smoke test and in the browser's config: https, with no path and no port", () => {
    expect(new URL(LIVE_ORIGIN).origin).toBe(LIVE_ORIGIN);
    expect(LIVE_ORIGIN.startsWith("https://")).toBe(true);
    const config = readFileSync(path.join(repoRoot, "apps/web/playwright.live.config.ts"), "utf8");
    expect(config.match(/https?:\/\/[^"'`\s]+/g)).toEqual([LIVE_ORIGIN]);
  });

  /** `--list` loads the config and names the tests: no browser starts and nothing is requested. */
  const load = (value: string | undefined) => {
    const env = { ...process.env };
    delete env["LIVE_SMOKE_URL"];
    if (value !== undefined) env["LIVE_SMOKE_URL"] = value;
    const run = spawnSync(
      "pnpm --filter @saas/web exec playwright test -c playwright.live.config.ts --list",
      { cwd: repoRoot, shell: true, encoding: "utf8", env },
    );
    return { exit: run.status, text: `${run.stdout}${run.stderr}` };
  };

  it("the browser's config accepts exactly it, and runs the image check's CSP spec", () => {
    const { exit, text } = load(LIVE_ORIGIN);
    expect(text).toContain("csp.spec.ts");
    expect(exit).toBe(0);
  }, 120_000);

  it.each([
    ["no address", undefined],
    ["http", LIVE_ORIGIN.replace("https:", "http:")],
    ["a path", `${LIVE_ORIGIN}/`],
    ["a port", `${LIVE_ORIGIN}:8443`],
    ["another host", "https://example.test"],
    ["a host that starts the same", `${LIVE_ORIGIN}.example.test`],
    ["this machine", "http://127.0.0.1:8080"],
  ])(
    "negative control: it refuses %s",
    (_what, value) => {
      const { exit, text } = load(value);
      expect(exit).not.toBe(0);
      expect(text).toContain("LIVE_SMOKE_URL must be exactly");
    },
    120_000,
  );
});
