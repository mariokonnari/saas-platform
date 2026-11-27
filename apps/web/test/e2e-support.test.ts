import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fragmentToken, linkIn, newAddress } from "../e2e/support/mail.js";
import {
  apiEnv,
  assertSuiteDatabase,
  databaseStepEnv,
  designOrigin,
  osEnv,
  portsFrom,
  RUN_DIR_VARIABLE,
  runDir,
  runFolderName,
  takeDatabaseUrls,
  webEnv,
  webOrigin,
  workerEnv,
} from "../e2e/support/stack-env.js";

// The support code of the browser suite (auth stop 8a), tested where `pnpm test` runs: what each process of the suite is given (the
// per-step rule), how an emailed link is read, the guard against the developer's database, and the rule "no fixed sleeps".

const e2eRoot = fileURLToPath(new URL("../e2e/", import.meta.url));
const token = () => randomBytes(32).toString("base64url");

describe("what each process of the browser suite is given", () => {
  // A shell that holds everything a developer might have exported, including every credential and an unrelated secret.
  const shell = {
    PATH: "/usr/bin",
    SystemRoot: "C:\\Windows",
    ADMIN_DATABASE_URL: "postgres://admin:a@h/db",
    RUNTIME_DATABASE_URL: "postgres://saas_runtime:r@h/saas_dev",
    MIGRATION_DATABASE_URL: "postgres://saas_migration:m@h/db",
    ERASURE_DATABASE_URL: "postgres://saas_erasure:e@h/db",
    SOME_CLOUD_KEY: randomBytes(12).toString("hex"),
  };
  const os = osEnv(shell);
  const runtimeUrl = "postgres://saas_runtime:r@h/saas_test_abc_123456_89abcdef";
  const ports = portsFrom({});

  it("a child starts from the OS variables only", () => {
    expect(os).toEqual({ PATH: "/usr/bin", SystemRoot: "C:\\Windows" });
  });

  it("the API gets the suite's runtime URL and nothing of the admin, migration or erasure role", () => {
    const env = apiEnv({ os, runtimeUrl, ports, rateLimitKey: token() });
    expect(env["RUNTIME_DATABASE_URL"]).toBe(runtimeUrl);
    expect(env["APP_BASE_URL"]).toBe("http://127.0.0.1:5190");
    expect(env["API_PORT"]).toBe("3190");
    for (const name of [
      "ADMIN_DATABASE_URL",
      "MIGRATION_DATABASE_URL",
      "ERASURE_DATABASE_URL",
      "SOME_CLOUD_KEY",
    ]) {
      expect(env, name).not.toHaveProperty(name);
    }
    expect(JSON.stringify(env)).not.toContain("saas_dev");
  });

  it("the worker gets the same runtime URL and Mailpit, the web server no database URL at all", () => {
    const worker = workerEnv({
      os,
      runtimeUrl,
      ports,
      mailpit: { smtpHost: "127.0.0.1", smtpPort: 1025, apiUrl: "http://127.0.0.1:8025" },
    });
    expect(worker["RUNTIME_DATABASE_URL"]).toBe(runtimeUrl);
    expect(worker["MAIL_TRANSPORT"]).toBe("smtp");
    expect(Object.keys(worker).filter((name) => name.endsWith("_DATABASE_URL"))).toEqual([
      "RUNTIME_DATABASE_URL",
    ]);
    const web = webEnv({ os, ports });
    expect(Object.keys(web).filter((name) => /DATABASE|SECRET|KEY/.test(name))).toEqual([]);
    expect(web).toMatchObject({ WEB_PORT: "5190", API_PORT: "3190" });
  });

  it("of the processes the suite starts, only the database step gets the four database URLs, and no other variable of the shell", () => {
    const env = databaseStepEnv(shell);
    expect(Object.keys(env).sort()).toEqual(
      [
        "ADMIN_DATABASE_URL",
        "ERASURE_DATABASE_URL",
        "MIGRATION_DATABASE_URL",
        "PATH",
        "RUNTIME_DATABASE_URL",
        "SystemRoot",
      ].sort(),
    );
  });

  it("two runs get two different rate-limit keys", () => {
    const one = apiEnv({ os, runtimeUrl, ports, rateLimitKey: token() })["RATE_LIMIT_KEY_SECRET"];
    const two = apiEnv({ os, runtimeUrl, ports, rateLimitKey: token() })["RATE_LIMIT_KEY_SECRET"];
    expect(one).not.toBe(two);
  });

  it("the /design dev server listens on its own port and proxies to the same API; preview listens on the web port", () => {
    expect(webEnv({ os, ports })["WEB_PORT"]).toBe("5190");
    const dev = webEnv({ os, ports, listen: ports.design });
    expect(dev["WEB_PORT"]).toBe("5191");
    expect(dev["API_PORT"]).toBe("3190");
    expect(designOrigin(portsFrom({ E2E_DESIGN_PORT: "5300" }))).toBe("http://127.0.0.1:5300");
  });

  it("ports come from E2E_API_PORT and E2E_WEB_PORT, and a bad one stops the run", () => {
    expect(webOrigin(portsFrom({ E2E_WEB_PORT: "5300" }))).toBe("http://127.0.0.1:5300");
    expect(() => portsFrom({ E2E_API_PORT: "70000" })).toThrow("E2E_API_PORT");
  });
});

describe("the database URLs leave Playwright's environment before its test workers start (decision A, note N252)", () => {
  // Rule 15: the passwords in these URLs are made at run time.
  const urls = () => ({
    ADMIN_DATABASE_URL: `postgres://admin:${token()}@h/db`,
    RUNTIME_DATABASE_URL: `postgres://saas_runtime:${token()}@h/db`,
    MIGRATION_DATABASE_URL: `postgres://saas_migration:${token()}@h/db`,
    ERASURE_DATABASE_URL: `postgres://saas_erasure:${token()}@h/db`,
  });

  it("takeDatabaseUrls returns the four and removes them from the environment it was given, and nothing else", () => {
    const four = urls();
    const environment: Record<string, string | undefined> = {
      ...four,
      PATH: "/usr/bin",
      E2E_RUN_DIR: "x",
    };
    const taken = takeDatabaseUrls(environment);
    expect(taken).toEqual(four);
    expect(environment).toEqual({ PATH: "/usr/bin", E2E_RUN_DIR: "x" });
    expect(Object.keys(environment).filter((name) => name.endsWith("_DATABASE_URL"))).toEqual([]);
  });

  it("a URL the shell does not have is not added (the CLI then reads .env, as before)", () => {
    const environment: Record<string, string | undefined> = { PATH: "/usr/bin" };
    expect(takeDatabaseUrls(environment)).toEqual({});
    expect(environment).toEqual({ PATH: "/usr/bin" });
  });

  it("the global setup takes them as its first statement, and every database step uses its own copy, never process.env", () => {
    const setup = readFileSync(path.join(e2eRoot, "support", "global-setup.ts"), "utf8");
    const body = setup.slice(setup.indexOf("export default async function globalSetup("));
    const firstStatement = body
      .split("\n")
      .slice(1)
      .find((line) => line.trim() !== "" && !line.trim().startsWith("//"));
    expect(firstStatement?.trim()).toBe(
      "const databaseEnv = databaseStepEnv({ ...osEnv(), ...takeDatabaseUrls() });",
    );
    const calls = [...setup.matchAll(/databaseStep\(\[[^\]]*\](, [a-zA-Z()]+)*\)/g)].map(
      (match) => match[0],
    );
    // The seed (the account pool) and the rate-limit read (the budget) use the same copy, and the seed's passwords go on its standard input.
    expect(calls).toEqual([
      'databaseStep(["rate-limits", runId], databaseEnv)',
      'databaseStep(["drop", runId], databaseEnv)',
      'databaseStep(["create"], databaseEnv)',
      'databaseStep(["seed", runId], databaseEnv, seedInput(pool))',
    ]);
    expect(setup).not.toMatch(/databaseStepEnv\(\)/);
  });
});

describe("every run keeps its evidence in a folder of its own (note N247)", () => {
  it("the folder is named by the UTC time and a random part", () => {
    expect(runFolderName(new Date("2026-11-12T10:15:30.123Z"), "a1b2c3")).toBe(
      "2026-11-12T10-15-30-123Z-a1b2c3",
    );
    expect(() => runFolderName(new Date(), "zz")).toThrow("6 hex");
  });

  it("the first process names the run and records it; every later process of that run gets the same folder", () => {
    const env: Record<string, string | undefined> = {};
    const reports = path.join("r", "reports", "e2e");
    const first = runDir(reports, env);
    expect(path.dirname(first)).toBe(path.join(reports, "runs"));
    expect(path.basename(first)).toMatch(/^\d{4}-\d\d-\d\dT[\d-]+Z-[0-9a-f]{6}$/);
    expect(env[RUN_DIR_VARIABLE]).toBe(first);
    expect(runDir(reports, env)).toBe(first);
  });

  it("two runs never share a folder", () => {
    expect(runDir("/r", {})).not.toBe(runDir("/r", {}));
  });

  it("the config and the setup write only inside the run's folder: no fixed artifacts, logs or results path is left", () => {
    const config = readFileSync(
      fileURLToPath(new URL("../playwright.config.ts", import.meta.url)),
      "utf8",
    );
    const setup = readFileSync(path.join(e2eRoot, "support/global-setup.ts"), "utf8");
    expect(config).toContain('outputDir: path.join(evidence, "artifacts")');
    expect(config).toContain('outputFile: path.join(evidence, "results.json")');
    // The run's folder, once; the logs (and the budget and the pool's claims, the housekeeping pull request) inside it.
    expect(setup).toContain('const runFolder = runDir(path.join(repoRoot, "reports", "e2e"));');
    expect(setup).toContain('const logDir = path.join(runFolder, "logs");');
    for (const text of [config, setup]) {
      expect(text).not.toMatch(/reports\/e2e\/(artifacts|logs|results)|"e2e", "logs"\)/);
    }
  });
});

describe("the suite runs only against a database of its own", () => {
  it("a harness clone is accepted", () => {
    expect(assertSuiteDatabase("postgres://u:p@h:5432/saas_test_mhd2_a1b2c3_0123abcd")).toBe(
      "saas_test_mhd2_a1b2c3_0123abcd",
    );
  });

  it.each(["saas_dev", "saas_tpl_mhd2_a1b2c3", "postgres", "saas_test_x"])(
    "%s is refused",
    (name) => {
      expect(() => assertSuiteDatabase(`postgres://u:p@h:5432/${name}`)).toThrow(
        "not a database of the suite",
      );
    },
  );
});

describe("reading an emailed link", () => {
  const origin = "http://127.0.0.1:5190";

  it("finds the one link to the path on the app's origin, and its fragment token", () => {
    const value = token();
    const text = `Hello,\n\nConfirm here: ${origin}/verify#token=${value}\n\nOr log in: ${origin}/login\n`;
    const link = linkIn(text, origin, "/verify");
    expect(link).toBe(`${origin}/verify#token=${value}`);
    expect(fragmentToken(link ?? "")).toBe(value);
  });

  it("refuses a link with a query string (a token a server would see), another origin, or two candidates", () => {
    const value = token();
    expect(linkIn(`${origin}/verify?token=${value}`, origin, "/verify")).toBeNull();
    expect(linkIn(`http://localhost:5190/verify#token=${value}`, origin, "/verify")).toBeNull();
    expect(
      linkIn(`${origin}/verify#token=a ${origin}/verify#token=b`, origin, "/verify"),
    ).toBeNull();
  });

  it("addresses carry the run's tag and are new each time", () => {
    const one = newAddress("abcd1234");
    expect(one).toMatch(/^e2e-abcd1234-[0-9a-f]{8}@e2e\.example\.test$/);
    expect(newAddress("abcd1234")).not.toBe(one);
  });
});

// ADR 0008: no sleeps; a wait is on a condition with a bound. Playwright's `waitForTimeout` is a fixed sleep, and so is a bare setTimeout
// in a test. The one bounded poll of the suite (processes.ts, which waits for the servers to answer) is the only file allowed a timer.
// A bare setTimeout( only: `test.setTimeout(ms)` sets a test's time limit and is not a sleep.
const SLEEP = /\bwaitForTimeout\s*\(|(?<![.\w])setTimeout\s*\(/;
const TIMER_ALLOWED = new Set(["support/processes.ts"]);

function sleepsIn(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file, text]) => {
      const code = text.replace(/\/\/.*$/gm, "");
      if (/\bwaitForTimeout\s*\(/.test(code)) return true;
      return !TIMER_ALLOWED.has(file) && SLEEP.test(code);
    })
    .map(([file]) => file);
}

describe("no fixed sleeps in the browser suite", () => {
  const files = Object.fromEntries(
    readdirSync(e2eRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => {
        const full = path.join(entry.parentPath, entry.name);
        return [path.relative(e2eRoot, full).split(path.sep).join("/"), readFileSync(full, "utf8")];
      }),
  );

  it("reads the real folder (the specs and the support files)", () => {
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining([
        "journey.spec.ts",
        "accessibility.spec.ts",
        "focus.spec.ts",
        "support/processes.ts",
      ]),
    );
  });

  it("no file of e2e sleeps", () => {
    expect(sleepsIn(files)).toEqual([]);
  });

  it("the control: a sleep in a spec, a waitForTimeout anywhere, and a timer outside the allowed file are each found", () => {
    expect(
      sleepsIn({
        "a.spec.ts": "await page.waitForTimeout(500);",
        "support/processes.ts": "await page.waitForTimeout(1)",
        "b.spec.ts": "await new Promise((r) => setTimeout(r, 1000));",
        "support/other.ts": "setTimeout(done, 10)",
        "c.spec.ts": "// a comment about setTimeout(x) is not code",
        "d.spec.ts": "test.setTimeout(180_000);",
      }),
    ).toEqual(["a.spec.ts", "support/processes.ts", "b.spec.ts", "support/other.ts"]);
  });
});
