import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BASE_FACTS_COMMAND,
  BASE_MIN_AGE_DAYS,
  CONTENT_SECURITY_POLICY,
  EXPECTED_CASES,
  REQUIRED_FILES,
  RESPONSE_EXPECTATIONS,
  ROBOTS_TXT,
  SECURITY_HEADERS,
  assetPaths,
  dockerfileBaseProblems,
  dockerfileBases,
  exitedProcesses,
  inventoryProblems,
  parseBaseFacts,
  runtimeBaseProblems,
  type BaseFacts,
  judgeKillRun,
  judgeRefusalRun,
  judgeTermRun,
  memoryLogProblems,
  missingCases,
  receivedMailProblems,
  responseProblems,
  securityHeaderProblems,
  startedPids,
} from "../src/image/check.js";

// The production image (going-public stop 3, notes N437 and N438). `pnpm image` (tools/src/image/main.ts) builds and runs it; these
// tests hold the pure judges it uses, each with a negative control, and read the Dockerfile, the Caddyfile, the supervisor and
// .dockerignore as text, so that a weakened file fails here without Docker.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) =>
  readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");

const GOOD_HEADERS: Record<string, string> = { ...SECURITY_HEADERS, "content-type": "text/html" };

describe("the security headers of every response", () => {
  it("accepts a response with the five headers and no Server header", () => {
    expect(securityHeaderProblems("/", GOOD_HEADERS)).toEqual([]);
  });

  it.each(Object.keys(SECURITY_HEADERS))(
    "negative control: a response without %s fails",
    (name) => {
      const headers = { ...GOOD_HEADERS };
      delete headers[name];
      expect(securityHeaderProblems("/", headers)).toEqual([`/: no ${name}`]);
    },
  );

  it("negative control: a header sent twice (fetch joins the two values) fails", () => {
    const headers = { ...GOOD_HEADERS, "referrer-policy": "no-referrer, no-referrer" };
    expect(securityHeaderProblems("/x", headers)).toEqual([
      '/x: referrer-policy is "no-referrer, no-referrer"',
    ]);
  });

  it("negative control: a weaker CSP fails, and so does a Server header", () => {
    const headers = {
      ...GOOD_HEADERS,
      "content-security-policy": CONTENT_SECURITY_POLICY.replace(
        "script-src 'self'",
        "script-src 'self' 'unsafe-inline'",
      ),
      server: "Caddy",
    };
    expect(securityHeaderProblems("/", headers)).toHaveLength(2);
  });
});

describe("the answers of the routes", () => {
  const byName = (name: string) => RESPONSE_EXPECTATIONS.find((entry) => entry.name === name)!;

  it("covers the page, a deep link, each kind of asset, robots.txt, the API strip, sign-up off and the two 404s", () => {
    expect(RESPONSE_EXPECTATIONS.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        "/",
        "{script}",
        "{style}",
        "{font}",
        "/robots.txt",
        "/api/health",
        "/api/auth/options",
        "/api/auth/sign-up",
        "/apix",
        "/assets/missing-0000.js",
      ]),
    );
  });

  it("accepts the page with no-cache and the root element", () => {
    expect(
      responseProblems(
        byName("the page"),
        200,
        { "cache-control": "no-cache" },
        '<html><div id="root"></div>',
      ),
    ).toEqual([]);
  });

  it("negative control: the page cached, or an API path answered by the page, fails", () => {
    expect(
      responseProblems(
        byName("the page"),
        200,
        { "cache-control": "max-age=60" },
        '<div id="root"></div>',
      ),
    ).toHaveLength(1);
    expect(
      responseProblems(
        byName("an unknown API path is the API's 404, not the page"),
        200,
        {},
        '<div id="root"></div>',
      ),
    ).toHaveLength(2);
  });

  it("negative control: /api/health that is not the API's body fails (the prefix not stripped)", () => {
    expect(
      responseProblems(
        byName("/api/health is the API's /health (the prefix stripped)"),
        200,
        {},
        '{"statusCode":404}',
      ),
    ).toHaveLength(1);
  });

  it("negative control: sign-up answering anything but 404 fails", () => {
    expect(
      responseProblems(byName("sign-up is not registered (SIGNUP_ENABLED=false)"), 202, {}, "{}"),
    ).toEqual(["POST /api/auth/sign-up: status 202, expected 404"]);
  });

  it("reads the built asset paths from the page and its stylesheet", () => {
    const page =
      '<script type="module" crossorigin src="/assets/index-abc.js"></script><link rel="stylesheet" crossorigin href="/assets/index-def.css">';
    expect(assetPaths(page, "@font-face{src:url(/assets/inter-1.woff2) format('woff2')}")).toEqual({
      script: "/assets/index-abc.js",
      style: "/assets/index-def.css",
      font: "/assets/inter-1.woff2",
    });
    expect(assetPaths("<html></html>", undefined)).toEqual({});
  });
});

describe("what the image holds", () => {
  const GOOD = [
    ...REQUIRED_FILES,
    "/app/apps/api/dist/src/app.js",
    "/app/packages/shared/dist/roles.js",
    "/app/packages/db/drizzle/0000_baseline.sql",
  ];

  it("accepts the three programs, the migrations and the page", () => {
    expect(inventoryProblems(GOOD)).toEqual([]);
  });

  it.each([
    ["the demo command (dist/src/dev, note N184)", "/app/apps/worker/dist/src/dev/demo-email.js"],
    ["a compiled test of @saas/shared", "/app/packages/shared/dist/roles.test.js"],
    [
      "an app's unit test beside its source (found by the first run, N438)",
      "/app/apps/api/dist/src/env.test.js",
    ],
    ["shared's test support", "/app/packages/shared/dist/test-support/fixtures.js"],
    ["a dist/test folder", "/app/apps/api/dist/test/app.test.js"],
    ["a spike", "/app/apps/api/dist/spike/raw-body.js"],
    ["a dev folder itself", "/app/apps/worker/dist/src/dev"],
  ])("negative control: %s is refused", (_name, file) => {
    expect(inventoryProblems([...GOOD, file])).toEqual([`not allowed in the image: ${file}`]);
  });

  it("negative control: a missing entry point is reported", () => {
    expect(inventoryProblems(GOOD.filter((file) => !file.includes("worker")))).toEqual([
      "missing /app/apps/worker/dist/src/main.js",
    ]);
  });
});

const SUPERVISOR_LOG = [
  "supervisor: started caddy (pid 7)",
  "supervisor: started api (pid 8)",
  "supervisor: started worker (pid 9)",
  "supervisor: api (pid 8) exited with code 137",
  "supervisor: api exited on its own: stopping the container",
  "supervisor: worker (pid 9) exited with code 0",
  "supervisor: caddy (pid 7) exited with code 0",
  "supervisor: exiting with code 137",
].join("\n");

describe("the supervisor's log, as the container tests read it", () => {
  it("reads the pids and the exits", () => {
    expect([...startedPids(SUPERVISOR_LOG)]).toEqual([
      ["caddy", 7],
      ["api", 8],
      ["worker", 9],
    ]);
    expect(exitedProcesses(SUPERVISOR_LOG)).toEqual([
      { name: "api", code: 137 },
      { name: "worker", code: 0 },
      { name: "caddy", code: 0 },
    ]);
  });

  const killRun = { exitCode: 137, log: SUPERVISOR_LOG, seconds: 2, deadlineSeconds: 30 };

  it("accepts a killed API that stopped the container, the two others cleanly", () => {
    expect(judgeKillRun("api", killRun)).toEqual([]);
  });

  it("negative control: a container still running (the half-dead container of O1 A) fails", () => {
    expect(judgeKillRun("api", { ...killRun, exitCode: undefined })).toEqual([
      "the container did not stop within 30 s after api was killed",
    ]);
  });

  it("negative control: another process not stopped cleanly fails", () => {
    const log = SUPERVISOR_LOG.replace(
      "worker (pid 9) exited with code 0",
      "worker (pid 9) exited with code 137",
    );
    expect(judgeKillRun("api", { ...killRun, log })).toEqual([
      "worker exited with 137, not cleanly",
    ]);
  });

  it("negative control: the wrong process first, or a container exit code that hides the crash, fails", () => {
    expect(judgeKillRun("caddy", killRun).length).toBeGreaterThan(0);
    expect(judgeKillRun("api", { ...killRun, exitCode: 0 })).toEqual([
      "the container exited with 0, expected 137",
    ]);
  });

  const termLog = [
    "supervisor: received SIGTERM: stopping all processes",
    "supervisor: caddy (pid 7) exited with code 0",
    "supervisor: api (pid 8) exited with code 0",
    "supervisor: worker (pid 9) exited with code 0",
    "supervisor: every process stopped cleanly",
  ].join("\n");

  it("accepts a SIGTERM after which all three exited 0", () => {
    expect(judgeTermRun({ exitCode: 0, log: termLog, deadlineSeconds: 30 })).toEqual([]);
  });

  it("negative control: a process cut short by SIGKILL at the deadline fails", () => {
    const log = termLog
      .replace("worker (pid 9) exited with code 0", "worker (pid 9) exited with code 137")
      .replace(
        "every process stopped cleanly",
        "exiting with code 1: not every process stopped cleanly",
      );
    expect(judgeTermRun({ exitCode: 1, log, deadlineSeconds: 30 })).toEqual([
      "the container exited with 1, expected 0",
      "worker exited with 137",
      "the supervisor did not report a clean stop",
    ]);
  });

  it("refusals: the code and the reason, and never a secret in the output", () => {
    // Rule 15: the sentinel is made at run time, so no source holds a value that looks like a credential.
    const secret = randomBytes(16).toString("hex");
    const run = {
      exitCode: 78,
      log: "RUNTIME_DATABASE_URL: connects as a superuser",
      deadlineSeconds: 30,
    };
    expect(judgeRefusalRun(78, run, "RUNTIME_DATABASE_URL", [secret])).toEqual([]);
    expect(
      judgeRefusalRun(78, { ...run, log: `${run.log} ${secret}` }, "RUNTIME_DATABASE_URL", [
        secret,
      ]),
    ).toEqual(["the output holds a secret value"]);
    expect(judgeRefusalRun(69, run, "RUNTIME_DATABASE_URL", [])).toEqual([
      "the container exited with 78, expected 69",
    ]);
  });

  it("a case that was not run is a failure, not a shorter green list", () => {
    expect(missingCases([...EXPECTED_CASES])).toEqual([]);
    expect(
      missingCases(EXPECTED_CASES.filter((label) => !label.startsWith("kill worker"))),
    ).toEqual(["kill worker: the container stops"]);
    // Stop 7: the mail case moved to the HTTPS API, and the wrong-key refusal is a case of its own.
    expect(EXPECTED_CASES).toContain(
      "worker: takes a job and sends the email through the HTTPS API",
    );
    expect(EXPECTED_CASES).toContain("refusal: a wrong mail API key stops the container with 69");
    expect(EXPECTED_CASES.some((label) => label.includes("STARTTLS"))).toBe(false);
  });
});

describe("going-public stop 7: what the fake provider accepted", () => {
  const address = "worker-1a2b3c4d@image-check.test";
  const good = {
    from: "onboarding@resend.dev",
    to: [address],
    subject: "Verify your email",
    messageIdHeader: "<0b6f3a52-2c1e-4f4e-9a57-3d0c1f6f0e11@resend.dev>",
    idempotencyKey: "<0b6f3a52-2c1e-4f4e-9a57-3d0c1f6f0e11@resend.dev>",
    userAgent: "saas-platform-worker",
  };

  it("CONTROL: one message to the address alone, from the test sender, Message-ID = idempotency key, the worker's agent", () => {
    expect(receivedMailProblems([good], address)).toEqual([]);
    expect(
      receivedMailProblems([{ ...good, to: ["other@image-check.test"] }, good], address),
    ).toEqual([]);
  });

  it.each([
    ["not a list", { not: "a list" }, "the fake provider's list is not an array"],
    ["no message", [], "expected one message to the address alone, found 0"],
    [
      "two messages (a retry sent twice)",
      [good, good],
      "expected one message to the address alone, found 2",
    ],
    [
      "another recipient beside it",
      [{ ...good, to: [address, "eve@image-check.test"] }],
      "expected one message to the address alone, found 0",
    ],
    [
      "another sender",
      [{ ...good, from: "noreply@image-check.test" }],
      "the sender is not the test sender",
    ],
    [
      "no Message-ID",
      [{ ...good, messageIdHeader: undefined }],
      "the Message-ID header is missing or not <id@resend.dev>",
    ],
    [
      "a Message-ID of another domain",
      [{ ...good, messageIdHeader: "<x@example.test>", idempotencyKey: "<x@example.test>" }],
      "the Message-ID header is missing or not <id@resend.dev>",
    ],
    [
      "an idempotency key that is not the Message-ID",
      [{ ...good, idempotencyKey: "<other@resend.dev>" }],
      "the idempotency key is not the Message-ID",
    ],
    [
      "no idempotency key",
      [{ ...good, idempotencyKey: undefined }],
      "the idempotency key is not the Message-ID",
    ],
    ["another user agent", [{ ...good, userAgent: "node" }], "the user agent is not the worker's"],
  ])("negative control: %s", (_case, accepted, problem) => {
    expect(receivedMailProblems(accepted, address)).toEqual([problem]);
  });
});

describe("the Dockerfile and .dockerignore", () => {
  const dockerfile = read("Dockerfile");
  const lines = dockerfile
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"));

  it("pins every base image by tag and digest, the Node one at the version of .node-version", () => {
    const bases = [...dockerfile.matchAll(/^ARG (\w+_IMAGE)=(\S+)$/gm)].map((match) => match[2]!);
    expect(bases).toHaveLength(3);
    for (const base of bases)
      expect(base).toMatch(/^[a-z][a-z0-9./-]*:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(bases[0]).toContain(`node:${read(".node-version").trim()}-`);
    for (const from of lines.filter((line) => line.startsWith("FROM "))) {
      expect(from).toMatch(/^FROM \$\{(NODE|CADDY|DEBIAN)_IMAGE\}( AS \w+)?$/);
    }
  });

  it("installs only from the lockfile, and tini at an exact Debian version", () => {
    const installs = lines.filter((line) => line.includes("pnpm install"));
    expect(installs).toHaveLength(2);
    for (const line of installs) expect(line).toContain("--frozen-lockfile");
    expect(dockerfile).toMatch(/tini=\d+\.\d+\.\d+-\S+/);
  });

  it("runs as node through tini and the supervisor, and never copies the whole context", () => {
    expect(lines.filter((line) => line.startsWith("USER "))).toEqual(["USER node"]);
    expect(lines.at(-1)).toBe('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/supervisor"]');
    expect(lines.indexOf("USER node")).toBeLessThan(lines.length - 1);
    expect(dockerfile).not.toMatch(/^COPY \. /m);
    expect(dockerfile).toContain("RUN bash deploy/assemble.sh");
  });

  it("names no secret in ENV or ARG: every secret comes from the environment at run time", () => {
    const declared = lines
      .filter((line) => /^(ENV|ARG) /.test(line) || /^\s+[A-Z_]+=/.test(line))
      .join("\n");
    expect(declared).not.toMatch(/PASSWORD|SECRET|TOKEN|DATABASE_URL|_KEY\b/);
  });

  it(".dockerignore admits a fixed list and refuses every environment file", () => {
    const ignore = read(".dockerignore")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"));
    expect(ignore[0]).toBe("*");
    expect(ignore).toEqual(
      expect.arrayContaining(["**/.env", "**/.env.*", "**/node_modules", "**/dist"]),
    );
    expect(ignore.filter((line) => line.startsWith("!"))).not.toContain("!.env");
  });

  it("the assembly copies dist/src only, drops dev/ folders and every compiled test", () => {
    const assemble = read("deploy/assemble.sh");
    expect(assemble).toContain('cp -R "$pkg/dist/src" "$out/$pkg/dist/src"');
    expect(assemble).toContain("! -name '*.test.js' ! -path './test-support/*'");
    expect(assemble).toContain('find "$out" -type d -name dev -prune -exec rm -rf {} +');
    expect(assemble).toContain("find \"$out\" -type f -name '*.test.js' -delete");
  });
});

describe("the runtime base (stop 4, the owner's option A): Debian slim of the Node image's release, with the node binary only", () => {
  const dockerfile = read("Dockerfile");
  const change = (from: string, to: string) => {
    expect(dockerfile.split(from)).toHaveLength(2);
    return dockerfile.replace(from, to);
  };

  it("CONTROL: the Dockerfile as built passes, and names its three bases", () => {
    expect(dockerfileBaseProblems(dockerfile)).toEqual([]);
    expect(Object.keys(dockerfileBases(dockerfile)).sort()).toEqual([
      "CADDY_IMAGE",
      "DEBIAN_IMAGE",
      "NODE_IMAGE",
    ]);
  });

  it("negative control: a Debian pin of another release than the Node image's fails (not the same glibc)", () => {
    const trixie = change(
      "ARG DEBIAN_IMAGE=debian:bookworm-",
      "ARG DEBIAN_IMAGE=debian:trixie-",
    ).replace("bookworm-20261123-slim, pushed", "trixie-20261123-slim, pushed");
    expect(dockerfileBaseProblems(trixie)).toEqual([
      "the Debian pin is trixie, the Node image's release is bookworm: not the same glibc",
    ]);
  });

  it("negative control: a Debian pin under 14 days old when read fails, and so does one whose dates are not stated", () => {
    expect(
      dockerfileBaseProblems(
        change("pushed 2026-11-24, read on 2026-12-09", "pushed 2026-11-30, read on 2026-12-09"),
      ),
    ).toEqual([`bookworm-20261123-slim was 9 days old when read, under ${BASE_MIN_AGE_DAYS}`]);
    expect(
      dockerfileBaseProblems(change("pushed 2026-11-24, read on 2026-12-09", "read on 2026-12-09")),
    ).toEqual(["the Dockerfile does not state when bookworm-20261123-slim was pushed and read"]);
  });

  it("negative control: an unpinned or unreleased Debian base fails", () => {
    const unpinned = change(
      "ARG DEBIAN_IMAGE=debian:bookworm-20261123-slim@sha256:",
      "ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:",
    );
    expect(dockerfileBaseProblems(unpinned)).toContain(
      "DEBIAN_IMAGE is not a pinned debian:<release>-<date>-slim image",
    );
  });

  it("negative control: the final stage FROM the Node image again (npm, corepack and yarn back in its layers) fails", () => {
    expect(
      dockerfileBaseProblems(change("\nFROM ${DEBIAN_IMAGE}\n", "\nFROM ${NODE_IMAGE}\n")),
    ).toContain("the final stage is not FROM ${DEBIAN_IMAGE}");
  });

  it("negative control: copying anything more from the Node image (its npm) fails", () => {
    const more = change(
      "COPY --from=node /usr/local/bin/node /usr/local/bin/node\n",
      "COPY --from=node /usr/local/bin/node /usr/local/bin/node\nCOPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules\n",
    );
    expect(dockerfileBaseProblems(more)).toEqual([
      "the final stage must copy exactly one thing from the Node image: /usr/local/bin/node",
    ]);
  });

  it("negative control: the user node at another uid fails", () => {
    expect(
      dockerfileBaseProblems(
        change("useradd --uid 1000 --gid node", "useradd --uid 1001 --gid node"),
      ),
    ).toEqual(["the final stage does not make the user node at uid 1000"]);
  });
});

describe("the runtime base as run: the image against the Node image", () => {
  const node: BaseFacts = {
    codename: "bookworm",
    debian: "12.15",
    glibc: "ldd (Debian GLIBC 2.36-9+deb12u14) 2.36",
    node: "v24.22.0",
  };

  it("reads the facts the command prints, whatever the line endings", () => {
    expect(
      parseBaseFacts(
        "codename=bookworm\r\ndebian=12.15\r\nglibc=ldd (Debian GLIBC 2.36-9+deb12u14) 2.36\r\nnode=v24.22.0\r\n",
      ),
    ).toEqual(node);
    expect(BASE_FACTS_COMMAND).toContain("node --version");
  });

  it("CONTROL: the same release, glibc and node, at the pinned version, passes", () => {
    expect(runtimeBaseProblems({ ...node, debian: "12.16" }, node, "24.22.0")).toEqual([]);
  });

  it("negative control: another glibc, another node, a node off the pin, or a fact not read, each fails", () => {
    expect(
      runtimeBaseProblems({ ...node, glibc: "ldd (Debian GLIBC 2.41-12) 2.41" }, node, "24.22.0"),
    ).toEqual([
      "glibc: the image has ldd (Debian GLIBC 2.41-12) 2.41, the Node image has ldd (Debian GLIBC 2.36-9+deb12u14) 2.36",
    ]);
    expect(runtimeBaseProblems({ ...node, codename: "trixie" }, node, "24.22.0")).toEqual([
      "codename: the image has trixie, the Node image has bookworm",
    ]);
    expect(runtimeBaseProblems({ ...node, node: "v24.21.0" }, node, "24.22.0")).toEqual([
      "node: the image has v24.21.0, the Node image has v24.22.0",
      "node is v24.21.0, the pin is v24.22.0",
    ]);
    expect(runtimeBaseProblems(node, node, "24.23.0")).toEqual([
      "node is v24.22.0, the pin is v24.23.0",
    ]);
    expect(runtimeBaseProblems({ ...node, node: "" }, node, "24.22.0")).toContain("no node read");
  });
});

describe("the Caddyfile", () => {
  const caddyfile = read("deploy/Caddyfile");
  const code = caddyfile
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");

  it("sets exactly the security headers the image check expects, deferred, and drops Server", () => {
    const block = /header \{\n\t\tdefer\n([\s\S]*?)\n\t\}/.exec(code)?.[1] ?? "";
    const set = Object.fromEntries(
      [...block.matchAll(/^\t\t([A-Za-z-]+) "([^"]*)"$/gm)].map((match) => [
        match[1]!.toLowerCase(),
        match[2]!,
      ]),
    );
    expect(set).toEqual(SECURITY_HEADERS);
    expect(block).toContain("\t\t-Server");
  });

  it("serves robots.txt exactly as the image check expects", () => {
    const heredoc = /respond <<TXT\n([\s\S]*?)\n\t\t\tTXT 200/.exec(code)?.[1] ?? "";
    expect(heredoc.replace(/^\t\t\t/gm, "")).toBe(ROBOTS_TXT);
  });

  it("gives an error response (a missing asset's 404) the same headers as every other response", () => {
    expect(code).toContain("(security_headers) {\n\theader {\n\t\tdefer\n");
    expect(code).toContain(":{$PORT} {\n\timport security_headers\n");
    expect(code).toContain(
      '\thandle_errors {\n\t\timport security_headers\n\t\trespond "{err.status_code} {err.status_text}"\n\t}',
    );
    expect(code.match(/import security_headers/g)).toHaveLength(2);
  });

  it("strips /api for the API on loopback, has no admin endpoint, and requires the trusted proxies with no default", () => {
    expect(code).toContain("handle_path /api/* {\n\t\treverse_proxy 127.0.0.1:{$API_PORT}\n\t}");
    expect(code).toContain(
      "handle /api {\n\t\trewrite * /\n\t\treverse_proxy 127.0.0.1:{$API_PORT}\n\t}",
    );
    expect(code).toContain("\tadmin off\n");
    expect(code).toContain("trusted_proxies static {$CADDY_TRUSTED_PROXIES}\n");
  });
});

describe("the supervisor", () => {
  const supervisor = read("deploy/supervisor.sh");

  it("starts exactly Caddy, the API and the worker, from the files the image holds", () => {
    expect(
      [...supervisor.matchAll(/^start (\w+) (.+)$/gm)].map((match) => `${match[1]} ${match[2]}`),
    ).toEqual([
      "caddy caddy run --config /etc/caddy/Caddyfile --adapter caddyfile",
      "api node /app/apps/api/dist/src/main.js",
      "worker node /app/apps/worker/dist/src/main.js",
    ]);
  });

  it("refuses to start without CADDY_TRUSTED_PROXIES (78), traps SIGTERM and SIGINT, and waits on any of the three", () => {
    expect(supervisor).toContain('if [[ -z "${CADDY_TRUSTED_PROXIES:-}" ]]; then');
    expect(supervisor).toContain("readonly EXIT_CONFIG=78");
    expect(supervisor).toContain("trap 'on_signal TERM' TERM");
    expect(supervisor).toContain("trap 'on_signal INT' INT");
    expect(supervisor).toContain('wait -n -p exited "${remaining[@]}"');
  });
});

describe("the image check's throwaway services", () => {
  it("use the PostgreSQL tag of compose.yaml, and the fake mail provider runs in the image itself (stop 7)", () => {
    const compose = read("compose.yaml");
    const main = read("tools/src/image/main.ts");
    for (const image of [...main.matchAll(/_IMAGE = "([^"]+)"/g)].map((match) => match[1]!)) {
      if (image.startsWith("saas-platform")) continue;
      expect(compose).toContain(`image: ${image}\n`);
    }
    // No Mailpit in the image check since stop 7 (production accepts the http transport only); its fake runs on the image's own Node.
    expect(main).not.toContain("mailpit");
    expect(main).toMatch(/"--entrypoint",\s*"node",\s*IMAGE,\s*"\/srv\/fake-mail-api\.js"/);
  });
});

describe("going-public stop 4: each Node process logs its memory (Q3 = B)", () => {
  const line = (service: string, rssMiB: unknown) =>
    JSON.stringify({ level: 30, service, rssMiB, heapUsedMiB: 10, externalMiB: 1, msg: "memory" });

  it("CONTROL: a memory line from the API and one from the worker", () => {
    const log = [
      "supervisor: started api (pid 7)",
      line("api", 97.3),
      line("worker", 98.8),
      "not json {",
    ].join("\n");
    expect(memoryLogProblems(log)).toEqual([]);
  });

  it("negative control: a process without its line, or a line without a size, fails by name", () => {
    expect(memoryLogProblems(line("api", 97.3))).toEqual(["no memory line from the worker"]);
    expect(memoryLogProblems([line("api", "97"), line("worker", 0)].join("\n"))).toEqual([
      "no memory line from the api",
      "no memory line from the worker",
    ]);
  });
});
