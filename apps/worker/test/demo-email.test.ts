import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXIT_USAGE,
  isProduction,
  parseAddress,
  PRODUCTION_REFUSAL,
} from "../src/dev/demo-checks.js";

// The dev-only demo command (sub-step 7, note N150): it refuses to run in production, it validates its address with the
// mailer's own guard, it is not reachable from the worker's start path, and it prints no secret. The refusal and the
// argument checks are proven on the COMPILED command in a real child process, with a TCP listener standing in for the
// database: the claim "it enqueues nothing" is "it never even connects", counted. A control run in development proves the
// listener sees a connection when there is one, so a count of 0 means something.
//
// The positive path (a user and a job in one transaction, the message in Mailpit) needs a migrated database and a mail
// catcher; it is proven end to end by the scripted run recorded in the brief (note N186), not by this file.
//
// The compiled file is the one `pnpm --filter @saas/worker demo:email` runs. `pnpm test` runs `tsc -b` first; running vitest
// alone after an edit would test an older build.

const WORKER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMMAND = path.join(WORKER_ROOT, "dist", "src", "dev", "demo-email.js");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    // A clean environment: nothing of the developer's own .env or shell leaks into the child.
    const child = spawn(process.execPath, [COMMAND, ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        ...(process.env["SystemRoot"] === undefined
          ? {}
          : { SystemRoot: process.env["SystemRoot"] }),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the demo command did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

interface FakeDatabase {
  url: string;
  password: string;
  connections: () => number;
  close: () => Promise<void>;
}

/** A TCP port that counts connections and drops them: a database that is never really there. */
async function fakeDatabase(): Promise<FakeDatabase> {
  let count = 0;
  const server = net.createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  // A sentinel made at run time, so no source file holds a password-like string (CLAUDE.md rule 15).
  const password = randomBytes(12).toString("hex");
  return {
    url: `postgres://saas_runtime:${password}@127.0.0.1:${port}/saas_dev`,
    password,
    connections: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const open: FakeDatabase[] = [];
async function database(): Promise<FakeDatabase> {
  const created = await fakeDatabase();
  open.push(created);
  return created;
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((created) => created.close()));
});

const ADDRESS = "alice@example.test";

describe("the checks", () => {
  it("treats production in any case or padding as production, and nothing else", () => {
    for (const value of ["production", "Production", " PRODUCTION ", "production\n"]) {
      expect(isProduction(value), value).toBe(true);
    }
    for (const value of [undefined, "", "development", "test", "prod"]) {
      expect(isProduction(value), String(value)).toBe(false);
    }
  });

  it("accepts one plain address, trimmed", () => {
    expect(parseAddress([` ${ADDRESS} `])).toEqual({ ok: true, address: ADDRESS });
  });

  it("refuses what the mailer's guard refuses, and never repeats the argument", () => {
    const sentinel = randomBytes(6).toString("hex");
    const refused = [
      [`${sentinel}@example.test\r\nBcc: evil@example.test`],
      [`Alice <${sentinel}@example.test>`],
      [`"${sentinel}"@example.test`],
      [`${sentinel}@example.test, other@example.test`],
      [`${sentinel}@münchen.test`],
      [`${sentinel}`],
      [],
      [ADDRESS, ADDRESS],
    ];
    for (const args of refused) {
      const result = parseAddress(args);
      expect(result.ok, JSON.stringify(args)).toBe(false);
      if (!result.ok) expect(result.message).not.toContain(sentinel);
    }
  });
});

// Each case starts a real Node process (about a second each), so the default 5 s per test is too short.
describe("the command in a real process", { timeout: 30_000 }, () => {
  it("refuses in production, exits non-zero, enqueues nothing and never connects", async () => {
    const db = await database();
    for (const nodeEnv of ["production", "Production", " production "]) {
      const result = await run([ADDRESS], { NODE_ENV: nodeEnv, RUNTIME_DATABASE_URL: db.url });
      expect(result.code, nodeEnv).toBe(78);
      expect(result.stderr).toContain(PRODUCTION_REFUSAL);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain(db.password);
    }
    expect(db.connections()).toBe(0);
  });

  it("refuses in production before it reads the command line or the database setting", async () => {
    // No argument and no database URL: a guard that came later would exit with the usage code (64) or the config code for
    // another reason. The production message is what tells the guard ran first.
    const result = await run([], { NODE_ENV: "production" });
    expect(result.code).toBe(78);
    expect(result.stderr).toContain(PRODUCTION_REFUSAL);
  });

  it("control: in development the same call does connect (so a count of 0 above means something)", async () => {
    const db = await database();
    const result = await run([ADDRESS], { NODE_ENV: "development", RUNTIME_DATABASE_URL: db.url });
    expect(db.connections()).toBeGreaterThan(0);
    // The database never answers, so nothing is queued: unavailable (69), no job line, and the only log line holds no secret.
    expect(result.code).toBe(69);
    expect(result.stdout).not.toContain("queued");
    expect(result.stdout).not.toContain(db.password);
    expect(result.stdout).not.toContain(ADDRESS);
    expect(result.stderr).not.toContain(db.password);
    expect(result.stderr).not.toContain(ADDRESS);
  });

  it("refuses a bad address with the usage code and never connects", async () => {
    const db = await database();
    const result = await run([`${ADDRESS}\r\nBcc: evil@example.test`], {
      NODE_ENV: "development",
      RUNTIME_DATABASE_URL: db.url,
    });
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(db.connections()).toBe(0);
  });

  it("names the missing variable and never prints a value", async () => {
    const missing = await run([ADDRESS], { NODE_ENV: "development" });
    expect(missing.code).toBe(78);
    expect(missing.stderr).toContain("RUNTIME_DATABASE_URL");

    const password = randomBytes(12).toString("hex");
    const wrongScheme = await run([ADDRESS], {
      NODE_ENV: "development",
      RUNTIME_DATABASE_URL: `mysql://u:${password}@127.0.0.1:3306/x`,
    });
    expect(wrongScheme.code).toBe(78);
    expect(wrongScheme.stderr).not.toContain(password);
  });

  it("prints no mail setting even when the environment holds one", async () => {
    const db = await database();
    const smtpPassword = randomBytes(12).toString("hex");
    const result = await run([ADDRESS], {
      NODE_ENV: "development",
      RUNTIME_DATABASE_URL: db.url,
      SMTP_HOST: "smtp.invalid",
      SMTP_USER: "demo-user",
      SMTP_PASSWORD: smtpPassword,
    });
    const everything = result.stdout + result.stderr;
    expect(everything).not.toContain(smtpPassword);
    expect(everything).not.toContain("smtp.invalid");
    expect(everything).not.toContain("demo-user");
  });
});

// --- Not part of the start path -------------------------------------------------------------------------------------

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith(".ts") && !full.endsWith(".d.ts") ? [full] : [];
  });
}

const RELATIVE_IMPORT = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

/** Every file the entry reaches through relative imports (`./x.js` is read as `./x.ts`). */
function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(RELATIVE_IMPORT)) {
      const target = path.resolve(path.dirname(file), (match[1] as string).replace(/\.js$/, ".ts"));
      queue.push(target);
    }
  }
  return seen;
}

describe("the demo is not part of the worker's start path", () => {
  const srcDir = path.join(WORKER_ROOT, "src");
  const devDir = path.join(srcDir, "dev") + path.sep;

  it("no file reachable from main.ts is a file of src/dev", () => {
    const reached = [...reachableFrom(path.join(srcDir, "main.ts"))];
    expect(reached.some((file) => file.endsWith(path.join("src", "main.ts")))).toBe(true);
    expect(reached.filter((file) => file.startsWith(devDir))).toEqual([]);
  });

  it("the scan sees an import when there is one (control on the scanner itself)", () => {
    const reached = [...reachableFrom(path.join(devDir, "demo-email.ts"))];
    expect(reached.some((file) => file.endsWith("demo-checks.ts"))).toBe(true);
  });

  it("no file outside src/dev and the tests imports from src/dev", () => {
    const importers = sourceFiles(srcDir)
      .filter((file) => !file.startsWith(devDir))
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) => /\/dev\//.test(readFileSync(file, "utf8").replaceAll("\\", "/")));
    expect(importers).toEqual([]);
  });

  it("only the demo:email script names the demo; dev, test and any start script do not", () => {
    const manifest = JSON.parse(readFileSync(path.join(WORKER_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const naming = Object.entries(manifest.scripts)
      .filter(([, command]) => /demo/.test(command))
      .map(([name]) => name);
    expect(naming).toEqual(["demo:email"]);
    expect(manifest.scripts["demo:email"]).toContain("dist/src/dev/demo-email.js");
    expect(manifest.scripts["demo:email"]).not.toContain("main.js");
    for (const name of Object.keys(manifest.scripts)) {
      if (name === "demo:email") continue;
      expect(manifest.scripts[name], name).not.toContain("dev/demo");
    }
  });
});
