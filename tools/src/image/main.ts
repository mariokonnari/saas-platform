import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASE_FACTS_COMMAND,
  EXIT_CONFIG,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_UNAVAILABLE,
  PROCESS_NAMES,
  RESPONSE_EXPECTATIONS,
  assetPaths,
  dockerfileBases,
  inventoryProblems,
  parseBaseFacts,
  runtimeBaseProblems,
  judgeKillRun,
  judgeRefusalRun,
  judgeTermRun,
  memoryLogProblems,
  missingCases,
  receivedMailProblems,
  responseProblems,
  securityHeaderProblems,
  startedPids,
  type ProcessName,
} from "./check.js";
import { secretScanCases } from "./secret-scan.js";

// The production image, built and run (going-public stop 3, notes N437 and N438; ADR 0016 D6 and O1 A, the owner's Q1 = A and Q2 = A).
//
// It builds the image from the Dockerfile, then runs it the way the host will: with the production settings of stop 2 (NODE_ENV
// production, sign-up off, TRUSTED_PROXY_HOPS set, a RUNTIME_DATABASE_URL with sslmode=verify-full, and since stop 7 the http mail
// transport, the only one production accepts, the owner's Q1 = A), against a THROWAWAY PostgreSQL 18.6 with TLS and a fake of the mail
// provider's API over HTTPS (fake-mail-api.ts, run with the image's own Node), both on a Docker network of their own. Their certificates
// come from a CA made for this run only; the app container trusts that CA through NODE_EXTRA_CA_CERTS, a file mounted at run time and
// never in the image (Q2 = A). The production refusal of a URL without verify-full stays as it is: TLS is real here, not switched off.
//
// Every password is generated at run time (CLAUDE.md rule 15) and handed to `docker` through its environment (`-e NAME` without a
// value), never on a command line. Nothing here touches a hosted service.
//
// The memory figures are information only (the owner's request): the container runs under --memory 512m --cpus 0.1, the free Render
// instance's size (N430), but the real measurement is stop 4's, on the instance.
//
// Usage: pnpm image   (builds the tools first; needs Docker; works on Linux and on Docker Desktop for Windows)

const root = path.resolve(
  process.argv.includes("--root")
    ? (process.argv[process.argv.indexOf("--root") + 1] ?? ".")
    : process.cwd(),
);
const IMAGE = "saas-platform:image-check";
const POSTGRES_IMAGE = "postgres:18.6-trixie";
/** The compiled fake of the provider's API, beside this file; mounted read-only into a container of the image itself (no other image). */
const FAKE_MAIL_API = fileURLToPath(new URL("./fake-mail-api.js", import.meta.url));
const APP_ORIGIN = "https://app.image-check.test";
/** SHUTDOWN_TIMEOUT_MS's default (10 s) plus the supervisor's 5 s margin, plus slack for a slow machine. */
const STOP_DEADLINE_S = 30;
/** At 0.1 CPU three processes take a while to start. */
const READY_TIMEOUT_S = 180;

const prefix = `saas-image-${randomBytes(4).toString("hex")}`;
/** 32 random bytes: the API refuses a RATE_LIMIT_KEY_SECRET shorter than that, and the passwords get the same. */
const secret = () => randomBytes(32).toString("base64url");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Result {
  code: number;
  out: string;
}

/** Runs a command and collects its output. `env` adds variables to the command's environment (the values `-e NAME` reads). */
function command(
  file: string,
  args: readonly string[],
  options: { env?: Record<string, string>; shell?: boolean } = {},
): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: root,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: options.shell ?? false,
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.once("error", (error) => resolve({ code: -1, out: `${out}${String(error)}` }));
    child.once("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

const docker = (args: readonly string[], env?: Record<string, string>) =>
  command("docker", args, env === undefined ? {} : { env });

async function logsOf(container: string): Promise<string> {
  return (await docker(["logs", container])).out;
}

async function waitFor(
  condition: () => Promise<boolean>,
  seconds: number,
  intervalMs = 250,
): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(intervalMs);
  }
  return condition();
}

/** The container's exit code once it has stopped, or undefined if it still runs after `seconds`. */
async function exitCodeWithin(container: string, seconds: number): Promise<number | undefined> {
  let code: number | undefined;
  await waitFor(async () => {
    const state = await docker([
      "inspect",
      "-f",
      "{{.State.Running}} {{.State.ExitCode}}",
      container,
    ]);
    const [running, exit] = state.out.trim().split(" ");
    if (state.code === 0 && running === "false") code = Number(exit);
    return code !== undefined;
  }, seconds);
  return code;
}

async function hostPort(container: string, port: number): Promise<number> {
  const mapped = (await docker(["port", container, String(port)])).out.trim().split("\n")[0] ?? "";
  return Number(mapped.slice(mapped.lastIndexOf(":") + 1));
}

async function httpRequest(
  port: number,
  method: string,
  requestPath: string,
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
    method,
    redirect: "manual",
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json", origin: APP_ORIGIN },
        }),
  });
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------

const failures: string[] = [];
const ran: string[] = [];
function record(label: string, problems: readonly string[], detail: string, output = ""): void {
  ran.push(label);
  if (problems.length === 0) {
    console.log(`ok   ${label}: ${detail}`);
    return;
  }
  console.log(`FAIL ${label}: ${problems.join("; ")}`);
  if (output !== "") {
    console.log(
      output
        .trimEnd()
        .split("\n")
        .slice(-60)
        .map((line) => `       | ${line}`)
        .join("\n"),
    );
  }
  failures.push(label);
}

/** The certificates of this run: a CA, and a server certificate for `db` and one for `mail`, made with openssl in the postgres image. */
async function makeCertificates(dir: string): Promise<boolean> {
  const script = [
    "set -euo pipefail",
    'cd "$(mktemp -d)"',
    "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.pem -days 1 -subj '/CN=saas image check CA' -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign 2>/dev/null",
    "for name in db mail; do",
    "  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout $name.key -out $name.csr -subj /CN=$name 2>/dev/null",
    "  printf 'subjectAltName=DNS:%s\\nbasicConstraints=CA:FALSE\\nextendedKeyUsage=serverAuth\\n' $name > $name.ext",
    "  openssl x509 -req -in $name.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out $name.pem -days 1 -extfile $name.ext 2>/dev/null",
    "done",
    'for f in ca.pem db.pem db.key mail.pem mail.key; do echo "=== $f"; cat $f; done',
  ].join("\n");
  const result = await docker([
    "run",
    "--rm",
    "--entrypoint",
    "bash",
    POSTGRES_IMAGE,
    "-c",
    script,
  ]);
  if (result.code !== 0) return false;
  const files = new Map<string, string>();
  for (const part of result.out.split(/^=== /m).slice(1)) {
    const newline = part.indexOf("\n");
    files.set(part.slice(0, newline), part.slice(newline + 1));
  }
  const place = (from: string, sub: string, to: string) => {
    mkdirSync(path.join(dir, sub), { recursive: true });
    writeFileSync(path.join(dir, sub, to), files.get(from) ?? "");
  };
  place("ca.pem", "ca", "ca.pem");
  place("db.pem", "db", "server.crt");
  place("db.key", "db", "server.key");
  place("mail.pem", "mail", "mail.pem");
  place("mail.key", "mail", "mail.key");
  return [...files.keys()].length === 5;
}

interface Stack {
  network: string;
  caDir: string;
  urls: { admin: string; runtime: string; migration: string; erasure: string };
  secrets: string[];
  /** The fake provider's key, made at run time (rule 15); the app container gets it as MAIL_API_KEY. */
  mailKey: string;
  /** The host port of the fake's plain-HTTP list of accepted messages. */
  mailPort: number;
  db: string;
}

interface AppOptions {
  name: string;
  /** Render's free instance: 512 MB and a tenth of a CPU. */
  limited?: boolean;
  /** Mount the run's CA and point NODE_EXTRA_CA_CERTS at it (the negative control leaves it out). */
  trustCa?: boolean;
  /** Replaces RUNTIME_DATABASE_URL (the superuser refusal). */
  runtimeUrl?: string;
  /** Leaves CADDY_TRUSTED_PROXIES out (the supervisor's refusal). */
  withoutTrustedProxies?: boolean;
  /** Replaces MAIL_API_KEY (the worker's key check refusal, stop 7). */
  mailKey?: string;
}

/** Starts the app container with the production settings of stop 2. Returns its host port. */
async function startApp(
  stack: Stack,
  options: AppOptions,
): Promise<{ name: string; port: number; started: Result; rateLimitKey: string }> {
  const name = `${prefix}-${options.name}`;
  // Returned too: the client-address case computes the log pseudonym it expects (going-public stop 5b).
  const rateLimitKey = secret();
  const env: Record<string, string> = {
    RUNTIME_DATABASE_URL: options.runtimeUrl ?? stack.urls.runtime,
    RATE_LIMIT_KEY_SECRET: rateLimitKey,
    MAIL_API_KEY: options.mailKey ?? stack.mailKey,
  };
  const args = [
    "run",
    "-d",
    "--name",
    name,
    "--network",
    stack.network,
    "-p",
    "127.0.0.1::10000",
    ...(options.limited === true
      ? ["--memory", "512m", "--memory-swap", "512m", "--cpus", "0.1"]
      : []),
    ...(options.trustCa === false
      ? []
      : [
          "--mount",
          `type=bind,source=${stack.caDir},target=/run/test-ca,readonly`,
          "-e",
          "NODE_EXTRA_CA_CERTS=/run/test-ca/ca.pem",
        ]),
    // The production settings of stop 2. NODE_ENV=production comes from the image.
    "-e",
    "RUNTIME_DATABASE_URL",
    "-e",
    "RATE_LIMIT_KEY_SECRET",
    "-e",
    "LOG_LEVEL=info",
    "-e",
    "TRUSTED_PROXY_HOPS=1",
    "-e",
    "SIGNUP_ENABLED=false",
    // Going-public stop 6.2: required in production since 6.2; off here, and a check holds that POST /api/demo is then a 404.
    "-e",
    "DEMO_ENABLED=false",
    "-e",
    `APP_BASE_URL=${APP_ORIGIN}`,
    // Stop 7: the http transport, against the fake provider over HTTPS (its certificate checked against the run's CA).
    "-e",
    "MAIL_TRANSPORT=http",
    "-e",
    "MAIL_API_URL=https://mail:8443",
    "-e",
    "MAIL_API_KEY",
    "-e",
    "MAIL_FROM=onboarding@resend.dev",
    // A local value: every private address may set X-Forwarded-For. Render's real value is measured in stop 4.
    ...(options.withoutTrustedProxies === true
      ? []
      : ["-e", "CADDY_TRUSTED_PROXIES=private_ranges"]),
    IMAGE,
  ];
  const started = await docker(args, env);
  return {
    name,
    port: started.code === 0 ? await hostPort(name, 10000) : 0,
    started,
    rateLimitKey,
  };
}

/**
 * The client address behind Render and Cloudflare (going-public stop 5b, note N447; apps/api/src/client-address.ts), through the real
 * Caddy and the real API. On Render, Render's proxy reaches Caddy on loopback (::1); here a request from INSIDE the container plays it,
 * over 127.0.0.1 and over ::1. A request from the HOST reaches Caddy from Docker's gateway, a peer that is not loopback, like a request
 * that bypassed Render's proxy. The key is read from the API's own log line (its `clientKey`, the log pseudonym) and compared with the
 * pseudonym computed here with the run's key. Clients are TEST-NET addresses; the Cloudflare hop comes from the pinned ranges.
 */
async function clientAddressCase(app: {
  name: string;
  port: number;
  rateLimitKey: string;
}): Promise<void> {
  const label = "client address: CF-Connecting-IP only from loopback, through a Cloudflare hop";
  const byte = () => randomBytes(1)[0]! % 200;
  const pinned = readFileSync(path.join(root, "packages/shared/src/cloudflare-ranges.ts"), "utf8");
  const range = /"(\d+)\.(\d+)\.(\d+)\.\d+\/(\d+)"/.exec(pinned);
  if (range === null || Number(range[4]) > 24) {
    record(
      label,
      ["no IPv4 range of /24 or wider in packages/shared/src/cloudflare-ranges.ts"],
      "",
    );
    return;
  }
  const hop = () => `${range[1]}.${range[2]}.${range[3]}.${1 + byte()}`;
  const client = () => `203.0.113.${1 + byte()}`;
  const other = () => `198.51.100.${1 + byte()}`;
  const pseudonym = (material: string) =>
    createHmac("sha256", app.rateLimitKey)
      .update(`log-client|${material}`)
      .digest("hex")
      .slice(0, 16);
  const keyOf = async (requestPath: string): Promise<string | undefined> => {
    let key: string | undefined;
    await waitFor(async () => {
      for (const line of (await logsOf(app.name)).split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const entry = JSON.parse(line) as {
            msg?: string;
            req?: { url?: string; clientKey?: string };
          };
          if (entry.msg === "incoming request" && entry.req?.url === requestPath) {
            key = entry.req.clientKey;
          }
        } catch {
          // not a JSON line
        }
      }
      return key !== undefined;
    }, 20);
    return key;
  };
  // fetch inside the container: node is the image's only program that can make a request.
  const FROM_INSIDE =
    "const [u, h] = process.argv.slice(1); fetch(u, { headers: JSON.parse(h) }).then(async (r) => { await r.text(); console.log(r.status); }, (e) => { console.log('no answer: ' + (e.cause?.code ?? e.name)); process.exitCode = 1; });";
  const problems: string[] = [];
  const cases: {
    what: string;
    from: "127.0.0.1" | "[::1]" | "host";
    chain: (address: string) => string;
    expect: "the header" | "Caddy's peer, 127.0.0.1" | "not the header";
  }[] = [
    {
      what: "from loopback (127.0.0.1), through a Cloudflare hop",
      from: "127.0.0.1",
      chain: (address) => `${address}, ${hop()}, ${other()}`,
      expect: "the header",
    },
    {
      what: "from loopback (::1, as Render's proxy connects), through a Cloudflare hop",
      from: "[::1]",
      chain: (address) => `${address}, ${hop()}, ${other()}`,
      expect: "the header",
    },
    {
      what: "from loopback, through a hop that is not Cloudflare's",
      from: "127.0.0.1",
      chain: (address) => `${address}, ${other()}, ${other()}`,
      expect: "Caddy's peer, 127.0.0.1",
    },
    {
      what: "from the host (a peer that is not loopback), with a perfect chain",
      from: "host",
      chain: (address) => `${address}, ${hop()}, ${other()}`,
      expect: "not the header",
    },
  ];
  const lines: string[] = [];
  for (const item of cases) {
    const address = client();
    const requestPath = `/client-address-${randomBytes(4).toString("hex")}`;
    const headers = { "x-forwarded-for": item.chain(address), "cf-connecting-ip": address };
    let status: string;
    if (item.from === "host") {
      const response = await fetch(`http://127.0.0.1:${app.port}/api${requestPath}`, { headers });
      await response.text();
      status = String(response.status);
    } else {
      const sent = await docker([
        "exec",
        app.name,
        "node",
        "-e",
        FROM_INSIDE,
        `http://${item.from}:10000/api${requestPath}`,
        JSON.stringify(headers),
      ]);
      status = sent.out.trim();
    }
    const key = await keyOf(requestPath);
    const header = pseudonym(`v4:${address}`);
    const ok =
      key !== undefined &&
      (item.expect === "the header"
        ? key === header
        : item.expect === "not the header"
          ? key !== header
          : key === pseudonym("v4:127.0.0.1"));
    lines.push(
      `${ok ? "ok" : "WRONG"}: ${item.what}: HTTP ${status}, the key is ${item.expect === "not the header" ? (key === header ? "the header" : "not the header") : key === header ? "the header" : key === pseudonym("v4:127.0.0.1") ? "Caddy's peer, 127.0.0.1" : key === undefined ? "not logged" : "something else"}`,
    );
    if (!ok) problems.push(`${item.what}: expected ${item.expect} (HTTP ${status})`);
  }
  record(label, problems, lines.join("; "), problems.length > 0 ? await logsOf(app.name) : "");
}

/**
 * Ready: the API listens and the worker has started (their own log lines, read from the host once a second, so the wait costs the
 * container no CPU), then /api/health answers through Caddy. At 0.1 CPU an early request every 250 ms made Caddy log an error each
 * time and slowed the start it was waiting for (the first run, N438). A container that stops while starting is not ready.
 */
async function waitReady(app: { name: string; port: number }): Promise<boolean> {
  const started = await waitFor(
    async () => {
      const logs = await logsOf(app.name);
      if (/^supervisor: exiting with code/m.test(logs)) return true;
      return logs.includes('"msg":"Server listening at') && logs.includes('"msg":"worker started"');
    },
    READY_TIMEOUT_S,
    1000,
  );
  if (!started || /^supervisor: exiting with code/m.test(await logsOf(app.name))) return false;
  return waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${app.port}/api/health`)).status === 200;
    } catch {
      return false;
    }
  }, 30);
}

/** Resident memory of each of the three processes, in MiB, read from /proc inside the container. */
async function residentMemory(
  container: string,
  pids: Map<string, number>,
): Promise<Map<string, number>> {
  const script = [...pids.entries()]
    .map(
      ([name, pid]) => `echo ${name} $(awk '/^VmRSS:/ {print $2}' /proc/${pid}/status 2>/dev/null)`,
    )
    .join("; ");
  const result = await docker(["exec", container, "bash", "-c", script]);
  const memory = new Map<string, number>();
  for (const line of result.out.trim().split("\n")) {
    const [name, kib] = line.split(" ");
    if (name !== undefined && kib !== undefined && kib !== "") memory.set(name, Number(kib) / 1024);
  }
  return memory;
}

async function containerMemory(container: string): Promise<string> {
  return (
    await docker(["stats", "--no-stream", "--format", "{{.MemUsage}}", container])
  ).out.trim();
}

const mib = (value: number | undefined) => (value === undefined ? "?" : `${value.toFixed(1)} MiB`);

/** Kills one process inside a running container and judges how the container stopped. */
async function killCase(stack: Stack, victim: ProcessName): Promise<void> {
  const label = `kill ${victim}: the container stops`;
  const app = await startApp(stack, { name: `kill-${victim}` });
  if (app.started.code !== 0 || !(await waitReady(app))) {
    record(label, ["the container did not become ready"], "", await logsOf(app.name));
    return;
  }
  const pid = startedPids(await logsOf(app.name)).get(victim);
  if (pid === undefined) {
    record(label, [`no pid logged for ${victim}`], "", await logsOf(app.name));
    return;
  }
  const killedAt = Date.now();
  // Bash's builtin kill: the slim image has no kill program (procps is not installed), so `docker exec … kill` failed with 127 and,
  // unchecked, the second run reported a supervisor that "did not stop" when nothing had been killed (N438).
  const sent = await docker([
    "exec",
    app.name,
    "bash",
    "-c",
    'kill -KILL "$1"',
    "kill-case",
    String(pid),
  ]);
  if (sent.code !== 0) {
    record(
      label,
      [`the SIGKILL to ${victim} was not sent: docker exec exited ${sent.code}`],
      "",
      sent.out,
    );
    return;
  }
  const exitCode = await exitCodeWithin(app.name, STOP_DEADLINE_S);
  const seconds = (Date.now() - killedAt) / 1000;
  const log = await logsOf(app.name);
  record(
    label,
    judgeKillRun(victim, { exitCode, log, seconds, deadlineSeconds: STOP_DEADLINE_S }),
    `SIGKILL to ${victim} (pid ${pid}); the others stopped cleanly; the container exited ${exitCode} after ${seconds.toFixed(1)} s`,
    log,
  );
}

/** A container that must refuse to start, and say why, without printing a secret. */
async function refusalCase(
  stack: Stack,
  label: string,
  options: AppOptions,
  expectedCode: number,
  mustSay: string,
): Promise<void> {
  const app = await startApp(stack, options);
  const exitCode = await exitCodeWithin(app.name, READY_TIMEOUT_S);
  const log = await logsOf(app.name);
  record(
    label,
    judgeRefusalRun(
      expectedCode,
      { exitCode, log, deadlineSeconds: READY_TIMEOUT_S },
      mustSay,
      stack.secrets,
    ),
    `exited ${exitCode}, said ${JSON.stringify(mustSay)}, printed no secret`,
    log,
  );
}

/**
 * SIGTERM while a request is in flight: a login whose body is only half sent. Once the API has logged the request, the container gets
 * SIGTERM; once the supervisor has passed it on, the rest of the body is sent. The login must be answered (401: an unknown address), and
 * then every process must exit 0.
 */
async function sigtermCase(app: { name: string; port: number }): Promise<void> {
  const label = "SIGTERM: a request held open finishes, then every process exits 0";
  const body = JSON.stringify({
    email: `held-${randomBytes(4).toString("hex")}@image-check.test`,
    password: secret(),
  });
  const half = Math.floor(body.length / 2);
  const before = ((await logsOf(app.name)).match(/"url":"\/auth\/login"/g) ?? []).length;

  const socket = net.connect(app.port, "127.0.0.1");
  let answer = "";
  socket.on("data", (chunk: Buffer) => (answer += chunk.toString()));
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.on("error", () => undefined);
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write(
    [
      "POST /api/auth/login HTTP/1.1",
      `Host: 127.0.0.1:${app.port}`,
      `Origin: ${APP_ORIGIN}`,
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "Connection: close",
      "",
      body.slice(0, half),
    ].join("\r\n"),
  );

  const problems: string[] = [];
  const reached = await waitFor(
    async () => ((await logsOf(app.name)).match(/"url":"\/auth\/login"/g) ?? []).length > before,
    60,
  );
  if (!reached) problems.push("the API never logged the held request");
  const signalledAt = Date.now();
  await docker(["kill", "--signal", "SIGTERM", app.name]);
  const passedOn = await waitFor(
    async () => (await logsOf(app.name)).includes("supervisor: received SIGTERM"),
    20,
  );
  if (!passedOn) problems.push("the supervisor never logged the SIGTERM");
  // The API has begun its shutdown before the request is completed: "shutting down" is its first line (packages/core/src/shutdown.ts).
  const apiShuttingDown = await waitFor(
    async () =>
      /"service":"api"[^\n]*"msg":"shutting down"|"msg":"shutting down"[^\n]*"service":"api"/.test(
        await logsOf(app.name),
      ),
    20,
  );
  if (!apiShuttingDown) problems.push("the API never logged that it was shutting down");
  socket.write(body.slice(half));
  await Promise.race([closed, sleep(STOP_DEADLINE_S * 1000)]);
  socket.destroy();
  const statusLine = answer.split("\r\n")[0] ?? "";
  if (!statusLine.startsWith("HTTP/1.1 401")) {
    problems.push(`the held request got ${JSON.stringify(statusLine)} instead of 401`);
  }
  if (!answer.includes("invalid_credentials"))
    problems.push("the held request's answer is not the login's 401");

  const exitCode = await exitCodeWithin(app.name, STOP_DEADLINE_S);
  const seconds = (Date.now() - signalledAt) / 1000;
  const log = await logsOf(app.name);
  problems.push(...judgeTermRun({ exitCode, log, deadlineSeconds: STOP_DEADLINE_S }));
  record(
    label,
    problems,
    `the held login was answered ${statusLine.slice(9)} after the API began shutting down; all three exited 0; the container exited ${exitCode} ${seconds.toFixed(1)} s after SIGTERM`,
    log,
  );
}

async function main(): Promise<number> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "saas-image-"));
  const network = `${prefix}-net`;
  try {
    // 1. Build.
    const build = await docker(["build", "-t", IMAGE, "."]);
    record(
      "image: built",
      build.code === 0 ? [] : [`docker build exited ${build.code}`],
      `tagged ${IMAGE}`,
      build.out,
    );
    if (build.code !== 0) return EXIT_FAILED;

    // 2. What the image holds.
    const listing = await docker([
      "run",
      "--rm",
      "--entrypoint",
      "bash",
      IMAGE,
      "-c",
      'find /app -path "*/node_modules" -prune -o -print',
    ]);
    const files = listing.out.trim().split("\n");
    record(
      "image: no test, no dev code, required files present",
      listing.code === 0 ? inventoryProblems(files) : [`listing exited ${listing.code}`],
      `${files.length} paths under /app (node_modules aside): the three programs, the migrations and the page; no test, dev, spike or e2e`,
    );
    const user = (await docker(["image", "inspect", "-f", "{{.Config.User}}", IMAGE])).out.trim();
    const uid = (await docker(["run", "--rm", "--entrypoint", "id", IMAGE, "-u"])).out.trim();
    record(
      "image: runs as the user node, uid 1000, not root",
      user === "node" && uid === "1000" ? [] : [`USER is "${user}", uid ${uid}`],
      `USER ${user}, uid ${uid}`,
    );

    // 2a. The runtime base (stop 4, option A, N445): Debian slim of the Node image's release, with the Node image's node binary only.
    const nodeImage =
      dockerfileBases(readFileSync(path.join(root, "Dockerfile"), "utf8")).NODE_IMAGE ?? "";
    const pinnedVersion = /^node:([\d.]+)-/.exec(nodeImage)?.[1] ?? "";
    const facts = async (image: string) =>
      docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--entrypoint",
        "sh",
        image,
        "-c",
        BASE_FACTS_COMMAND,
      ]);
    const imageFacts = await facts(IMAGE);
    const nodeFacts = await facts(nodeImage);
    const ours = parseBaseFacts(imageFacts.out);
    const theirs = parseBaseFacts(nodeFacts.out);
    record(
      "image: the runtime base is the Node image's Debian release and glibc, with the Node image's node",
      imageFacts.code !== 0 || nodeFacts.code !== 0
        ? [`reading the facts exited ${imageFacts.code} (image) and ${nodeFacts.code} (Node image)`]
        : runtimeBaseProblems(ours, theirs, pinnedVersion),
      `Debian ${ours.codename} ${ours.debian}, ${ours.glibc}, node ${ours.node}; the Node image: ${theirs.codename} ${theirs.debian}, node ${theirs.node}`,
      `${imageFacts.out}\n${nodeFacts.out}`,
    );

    // 2a, continued. argon2 is Node's own (node:crypto, auth stop 2, N200), not a native module: the app's compiled password module, in the image,
    // hashes a password made in the container and checks it, right and wrong. Nothing is mounted and no network is given.
    const argon2Script = [
      'const { randomBytes } = await import("node:crypto");',
      'const passwords = await import("/app/packages/core/dist/src/password/index.js");',
      'const password = randomBytes(18).toString("base64url");',
      "const started = performance.now();",
      "const stored = await passwords.hashPassword(password);",
      "const hashMs = Math.round(performance.now() - started);",
      "const right = await passwords.checkPassword(password, stored);",
      'const wrong = await passwords.checkPassword(password + "x", stored);',
      'console.log(JSON.stringify({ phc: stored.startsWith("$argon2id$"), right: right.ok, wrong: wrong.ok, hashMs }));',
    ].join("\n");
    const argon2Run = await docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "node",
      IMAGE,
      "--input-type=module",
      "-e",
      argon2Script,
    ]);
    let argon2: { phc?: boolean; right?: boolean; wrong?: boolean; hashMs?: number } = {};
    try {
      argon2 = JSON.parse(argon2Run.out.trim().split("\n").at(-1) ?? "{}") as typeof argon2;
    } catch {
      argon2 = {};
    }
    record(
      "image: Node's own argon2 (node:crypto) hashes and checks a password with the app's code",
      argon2Run.code === 0 && argon2.phc === true && argon2.right === true && argon2.wrong === false
        ? []
        : [`exit ${argon2Run.code}: ${JSON.stringify(argon2)}`],
      `an argon2id PHC string in ${argon2.hashMs ?? "?"} ms (no CPU limit here); the right password accepted, a wrong one refused`,
      argon2Run.out,
    );

    // 2b. The image holds no secret (stop 4, N444): the control with planted values, then the image's layers, files and environment.
    await secretScanCases(IMAGE, root, path.join(scratch, "secret-scan"), record);

    // 3. The throwaway database and the fake mail provider, with this run's certificates.
    if (!(await makeCertificates(scratch))) {
      record(
        "database: ops bootstrap from the image over verify-full",
        ["the certificates could not be made"],
        "",
      );
      return EXIT_FAILED;
    }
    const passwords = {
      admin: secret(),
      runtime: secret(),
      migration: secret(),
      erasure: secret(),
    };
    const mailKey = `re_${secret()}`;
    const url = (user_: string, password: string) =>
      `postgres://${user_}:${password}@db:5432/app?sslmode=verify-full`;
    const stack: Stack = {
      network,
      caDir: path.join(scratch, "ca"),
      urls: {
        admin: url("admin", passwords.admin),
        runtime: url("saas_runtime", passwords.runtime),
        migration: url("saas_migration", passwords.migration),
        erasure: url("saas_erasure", passwords.erasure),
      },
      secrets: [...Object.values(passwords), mailKey],
      mailKey,
      mailPort: 0,
      db: `${prefix}-db`,
    };
    await docker(["network", "create", network]);
    const database = await docker(
      [
        "run",
        "-d",
        "--name",
        stack.db,
        "--network",
        network,
        "--network-alias",
        "db",
        "--mount",
        `type=bind,source=${path.join(scratch, "db")},target=/certs,readonly`,
        "-e",
        "POSTGRES_USER=admin",
        "-e",
        "POSTGRES_PASSWORD",
        "-e",
        "POSTGRES_DB=app",
        "--entrypoint",
        "bash",
        POSTGRES_IMAGE,
        "-c",
        "install -o postgres -g postgres -m 600 /certs/server.key /tmp/server.key && install -o postgres -g postgres -m 644 /certs/server.crt /tmp/server.crt && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key",
      ],
      { POSTGRES_PASSWORD: passwords.admin },
    );
    // The fake provider: the compiled fake-mail-api.js run by the image's own Node (no other image to pull), HTTPS on 8443 with the run's
    // certificate for `mail`, and its list of accepted messages on 8025 for this check. The key reaches it as `-e MAIL_API_KEY` only.
    const mail = await docker(
      [
        "run",
        "-d",
        "--name",
        `${prefix}-mail`,
        "--network",
        network,
        "--network-alias",
        "mail",
        "-p",
        "127.0.0.1::8025",
        "--mount",
        `type=bind,source=${path.join(scratch, "mail")},target=/certs,readonly`,
        "--mount",
        `type=bind,source=${FAKE_MAIL_API},target=/srv/fake-mail-api.js,readonly`,
        "-e",
        "MAIL_API_KEY",
        "--entrypoint",
        "node",
        IMAGE,
        "/srv/fake-mail-api.js",
      ],
      { MAIL_API_KEY: mailKey },
    );
    stack.mailPort = mail.code === 0 ? await hostPort(`${prefix}-mail`, 8025) : 0;
    const mailReady =
      mail.code === 0 &&
      (await waitFor(async () => {
        try {
          return (await fetch(`http://127.0.0.1:${stack.mailPort}/received`)).status === 200;
        } catch {
          return false;
        }
      }, 60));
    const databaseReady = await waitFor(async () => {
      const logs = await logsOf(stack.db);
      if (!logs.includes("PostgreSQL init process complete")) return false;
      return (
        (await docker(["exec", stack.db, "pg_isready", "-U", "admin", "-d", "app"])).code === 0
      );
    }, 90);

    const ops = (task: string, variables: string[]) =>
      docker(
        [
          "run",
          "--rm",
          "--network",
          network,
          "--mount",
          `type=bind,source=${stack.caDir},target=/run/test-ca,readonly`,
          "-e",
          "NODE_EXTRA_CA_CERTS=/run/test-ca/ca.pem",
          ...variables.flatMap((name) => ["-e", name]),
          "--entrypoint",
          "node",
          IMAGE,
          "/app/apps/ops/dist/src/main.js",
          task,
        ],
        {
          ADMIN_DATABASE_URL: stack.urls.admin,
          RUNTIME_DATABASE_URL: stack.urls.runtime,
          MIGRATION_DATABASE_URL: stack.urls.migration,
          ERASURE_DATABASE_URL: stack.urls.erasure,
        },
      );
    const bootstrap = databaseReady
      ? await ops("bootstrap", [
          "ADMIN_DATABASE_URL",
          "RUNTIME_DATABASE_URL",
          "MIGRATION_DATABASE_URL",
          "ERASURE_DATABASE_URL",
        ])
      : { code: -1, out: (await logsOf(stack.db)) + (database.out ?? "") };
    record(
      "database: ops bootstrap from the image over verify-full",
      bootstrap.code === 0 ? [] : [`ops bootstrap exited ${bootstrap.code}`],
      "the three roles created on PostgreSQL 18.6 with TLS, the runtime role's two timeouts set",
      bootstrap.out,
    );
    const migrate = await ops("migrate", ["MIGRATION_DATABASE_URL"]);
    record(
      "database: ops migrate from the image over verify-full",
      migrate.code === 0 ? [] : [`ops migrate exited ${migrate.code}`],
      "the migrations, the pg-boss schema and the queues",
      migrate.out,
    );
    if (!mailReady) {
      console.log(`the fake mail provider did not start:\n${await logsOf(`${prefix}-mail`)}`);
    }
    if (bootstrap.code !== 0 || migrate.code !== 0 || !mailReady) return EXIT_FAILED;

    // 4. The container as the free instance runs it: 512 MB and a tenth of a CPU.
    const app = await startApp(stack, { name: "app", limited: true });
    const startedAt = Date.now();
    const ready = app.started.code === 0 && (await waitReady(app));
    record(
      "container: starts with the production settings",
      ready ? [] : ["the container did not become ready"],
      `ready after ${((Date.now() - startedAt) / 1000).toFixed(1)} s at 0.1 CPU and 512 MB: /api/health answers through Caddy, the worker has started`,
      ready ? "" : await logsOf(app.name),
    );
    if (!ready) return EXIT_FAILED;
    const pids = startedPids(await logsOf(app.name));

    // 5. Headers and routes.
    const page = await httpRequest(app.port, "GET", "/");
    const firstAssets = assetPaths(page.body, undefined);
    const stylesheet =
      firstAssets.style === undefined
        ? undefined
        : (await httpRequest(app.port, "GET", firstAssets.style)).body;
    const assets = assetPaths(page.body, stylesheet);
    const routeProblems: string[] = [];
    if (assets.script === undefined || assets.style === undefined || assets.font === undefined) {
      routeProblems.push(`the page's assets were not found: ${JSON.stringify(assets)}`);
    }
    for (const expectation of RESPONSE_EXPECTATIONS) {
      const requestPath = expectation.path
        .replace("{script}", assets.script ?? "/assets/none.js")
        .replace("{style}", assets.style ?? "/assets/none.css")
        .replace("{font}", assets.font ?? "/assets/none.woff2");
      const answer = await httpRequest(app.port, expectation.method, requestPath, expectation.body);
      routeProblems.push(
        ...responseProblems(
          { ...expectation, path: requestPath },
          answer.status,
          answer.headers,
          answer.body,
        ),
        ...securityHeaderProblems(`${expectation.method} ${requestPath}`, answer.headers),
      );
    }
    record(
      "headers and routes",
      routeProblems,
      `${RESPONSE_EXPECTATIONS.length} requests: the five security headers and no Server header on each; /api stripped; robots.txt; sign-up 404`,
    );

    // 5b. The client address behind Render and Cloudflare (going-public stop 5b, N447).
    await clientAddressCase(app);

    // 6. The worker takes a job: a password-reset request for an (unverified) user sends a verification email through the fake provider
    // over HTTPS; the worker verified the fake's certificate against the run's CA, and its key at start (GET /domains, stop 7).
    const address = `worker-${randomBytes(4).toString("hex")}@image-check.test`;
    const inserted = await docker([
      "exec",
      stack.db,
      "psql",
      "-U",
      "admin",
      "-d",
      "app",
      "-v",
      "ON_ERROR_STOP=1",
      "-tAc",
      `INSERT INTO users (email, name) VALUES ('${address}', 'Image Check')`,
    ]);
    const forgot = await httpRequest(app.port, "POST", "/api/auth/forgot-password", {
      email: address,
    });
    let accepted: unknown = [];
    const delivered = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${stack.mailPort}/received`);
        accepted = await response.json();
        return JSON.stringify(accepted).includes(address);
      } catch {
        return false;
      }
    }, 120);
    const mailProblems = delivered ? receivedMailProblems(accepted, address) : [];
    record(
      "worker: takes a job and sends the email through the HTTPS API",
      [
        ...(inserted.code === 0 ? [] : [`the user could not be inserted: ${inserted.out.trim()}`]),
        ...(forgot.status === 202 ? [] : [`forgot-password answered ${forgot.status}`]),
        ...(delivered ? [] : ["no email reached the fake provider"]),
        ...mailProblems,
      ],
      "202, then the verification email at the fake provider over HTTPS (certificate verified; sender, Message-ID, idempotency key, user agent)",
      delivered && mailProblems.length === 0 ? "" : await logsOf(app.name),
    );

    // 7. A real browser through the container: the login page renders under the CSP with no violation (apps/web/e2e-image).
    // One fixed command line through the shell (pnpm is a .cmd on Windows, which Node starts only through a shell); no argument array,
    // so Node has nothing to concatenate unescaped (its DEP0190 warning on the first run, N438).
    const browser = await command(
      "pnpm --filter @saas/web exec playwright test -c playwright.image.config.ts",
      [],
      { env: { IMAGE_CHECK_URL: `http://127.0.0.1:${app.port}` }, shell: true },
    );
    record(
      "browser: the login page renders with no CSP violation",
      browser.code === 0 ? [] : [`playwright exited ${browser.code}`],
      "Chromium loaded /login through Caddy; the control's inline script was blocked and reported",
      browser.out,
    );

    // 8. Memory, information only: at rest, then at the peak of a short load (12 logins at once, each one argon2 hash, and 30 asset
    // requests). The real measurement is stop 4's, on the instance.
    await sleep(5000);
    const idle = await residentMemory(app.name, pids);
    const idleTotal = await containerMemory(app.name);
    const peak = new Map<string, number>();
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        for (const [name, value] of await residentMemory(app.name, pids)) {
          peak.set(name, Math.max(peak.get(name) ?? 0, value));
        }
        await sleep(250);
      }
    })();
    const loadStarted = Date.now();
    const logins = Array.from({ length: 12 }, (_, index) =>
      httpRequest(app.port, "POST", "/api/auth/login", {
        email: `load-${index}-${randomBytes(3).toString("hex")}@image-check.test`,
        password: secret(),
      }),
    );
    const gets = Array.from({ length: 30 }, () =>
      httpRequest(app.port, "GET", assets.script ?? "/"),
    );
    const answers = await Promise.all([...logins, ...gets]);
    const loadSeconds = (Date.now() - loadStarted) / 1000;
    const peakTotal = await containerMemory(app.name);
    sampling = false;
    await sampler;
    const statuses = [...new Set(answers.map((answer) => answer.status))].sort().join(", ");
    const stillRunning = (
      await docker(["inspect", "-f", "{{.State.Running}} {{.State.OOMKilled}}", app.name])
    ).out.trim();
    // Stop 4 (Q3 = B): each Node process logs its own memory, which is how the sizes are read on Render (no shell there).
    const memoryLines = memoryLogProblems(await logsOf(app.name));
    record(
      "memory: information only",
      [
        ...(stillRunning === "true false"
          ? []
          : [`the container is not running after the load: ${stillRunning}`]),
        ...memoryLines,
      ],
      [
        `at rest: ${PROCESS_NAMES.map((name) => `${name} ${mib(idle.get(name))}`).join(", ")}; container ${idleTotal}`,
        `      peak under load (12 logins and 30 script requests, ${loadSeconds.toFixed(1)} s, statuses ${statuses}): ${PROCESS_NAMES.map((name) => `${name} ${mib(peak.get(name))}`).join(", ")}; container after ${peakTotal}`,
      ].join("\n"),
    );

    // 9. SIGTERM with a request in flight.
    await sigtermCase(app);

    // 10. Each process killed in turn stops the whole container.
    for (const victim of PROCESS_NAMES) await killCase(stack, victim);

    // 11. Refusals: the startup identity check (stop 2), TLS verification, the supervisor's own required setting.
    await refusalCase(
      stack,
      "refusal: a superuser URL stops the container with 78",
      { name: "superuser", runtimeUrl: stack.urls.admin },
      EXIT_CONFIG,
      "RUNTIME_DATABASE_URL",
    );
    await refusalCase(
      stack,
      "refusal: no trusted CA stops the container with 69 (verify-full is real)",
      { name: "no-ca", trustCa: false },
      EXIT_UNAVAILABLE,
      "failed to start",
    );
    await refusalCase(
      stack,
      "refusal: no CADDY_TRUSTED_PROXIES stops the container with 78",
      { name: "no-proxies", withoutTrustedProxies: true },
      EXIT_CONFIG,
      "CADDY_TRUSTED_PROXIES is required",
    );
    // Stop 7: a key the provider refuses stops the worker at start (69), and with it the container (O1 A); the key is never printed.
    const wrongMailKey = `re_${secret()}`;
    stack.secrets.push(wrongMailKey);
    await refusalCase(
      stack,
      "refusal: a wrong mail API key stops the container with 69",
      { name: "wrong-mail-key", mailKey: wrongMailKey },
      EXIT_UNAVAILABLE,
      '"errorCode":"validation_error"',
    );
  } finally {
    const containers = (await docker(["ps", "-aq", "--filter", `name=${prefix}-`])).out
      .trim()
      .split("\n")
      .filter(Boolean);
    if (containers.length > 0) await docker(["rm", "-f", ...containers]);
    await docker(["network", "rm", network]);
    rmSync(scratch, { recursive: true, force: true });
  }

  for (const label of missingCases(ran)) {
    console.log(`FAIL ${label}: the case was not run`);
    failures.push(label);
  }
  console.log(
    failures.length === 0 ? "\nimage check: PASS" : `\nimage check: FAIL (${failures.join(", ")})`,
  );
  return failures.length === 0 ? EXIT_OK : EXIT_FAILED;
}

process.exitCode = await main();
