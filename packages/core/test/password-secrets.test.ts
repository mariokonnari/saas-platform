import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createLogger, describeError } from "../src/index.js";
import {
  PasswordBusyError,
  PasswordHashError,
  PasswordPolicyError,
} from "../src/password/errors.js";
import { createGate } from "../src/password/gate.js";
import { createPasswordHasher, deriveWithNode, type Argon2Derive } from "../src/password/hasher.js";

// No function of the password module puts a password or a hash in an error message, and the module never logs (auth step, stop 2).
// The proof goes through the REAL logger (pino with the core's options and redaction), writing to a captured stream, with
// sentinels made at run time (CLAUDE.md rule 15). A control shows the same check CAN fail: a deliberately leaking message is found.

const CHEAP = { memoryKiB: 64, passes: 1, parallelism: 1 } as const;
const sentinel = () => `Sn-${randomBytes(12).toString("hex")}`;

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: "test",
    level: "info",
    stream: { write: (line: string) => void lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return { log, raw: () => lines.join("") };
}

/** Everything a caller could log about an error, in every shape: the object itself through the logger, and its text. */
function logEverything(log: ReturnType<typeof capture>["log"], error: unknown) {
  log.error({ err: error }, "password failure");
  log.error({ error }, "password failure as a field");
  log.error(describeError(error), "password failure summary");
  log.error(
    { detail: String(error), stack: error instanceof Error ? error.stack : "" },
    "password failure text",
  );
}

describe("through the real logger, no failure path of the module leaves the password or the hash in the output", () => {
  it("every failure path, logged in every shape, with a sentinel password and a sentinel stored hash", async () => {
    const pw = sentinel();
    const stored = `$argon2id$v=19$m=64,t=1,p=1$${randomBytes(8).toString("base64").replace(/=+$/, "")}$${randomBytes(16).toString("base64").replace(/=+$/, "")}`;
    const storedParts = stored.split("$").slice(3); // the parameter string, the salt and the tag
    const { log, raw } = capture();

    const failures: Array<() => Promise<unknown>> = [];
    // 1. the policy refuses (too short, with the password's own text as the candidate)
    failures.push(() => createPasswordHasher({ cost: CHEAP }).hash(pw.slice(0, 5)));
    // 2. the platform's derivation fails with a message that names the password
    const leaky: Argon2Derive = async (message, nonce, cost) => {
      if (message.length === 32) return deriveWithNode(message, nonce, cost); // the dummy
      throw new Error(`argon2 failed for ${message.toString("utf8")} with ${stored}`);
    };
    failures.push(() => createPasswordHasher({ cost: CHEAP, derive: leaky }).hash(pw));
    failures.push(() => createPasswordHasher({ cost: CHEAP, derive: leaky }).check(pw, stored));
    // 3. a full gate
    failures.push(async () => {
      const gate = createGate({
        limit: 1,
        maxQueued: 0,
        waitMs: 1,
        schedule: () => () => undefined,
      });
      const hold = gate.run(() => new Promise<void>(() => undefined)); // takes the only slot for ever
      void hold;
      return createPasswordHasher({ cost: CHEAP, gate }).check(pw, stored);
    });

    let seen = 0;
    for (const failure of failures) {
      const error = await failure().catch((e: unknown) => e);
      if (error instanceof Error) {
        seen += 1;
        expect(
          [PasswordPolicyError, PasswordHashError, PasswordBusyError].some(
            (cls) => error instanceof cls,
          ),
          error.name,
        ).toBe(true);
        logEverything(log, error);
      }
    }
    expect(seen).toBe(failures.length); // every path really failed (the check below is not vacuous)

    const output = raw();
    expect(output.length).toBeGreaterThan(0);
    expect(output).not.toContain(pw);
    expect(output).not.toContain(pw.slice(3)); // the random part of it
    expect(output).not.toContain(stored);
    for (const part of storedParts) expect(output).not.toContain(part);
  });

  it("control: a message that DOES carry the sentinel is found by the same check (the check can fail)", () => {
    const pw = sentinel();
    const { log, raw } = capture();
    logEverything(log, new Error(`failed for ${pw}`));
    expect(raw()).toContain(pw);
  });

  it("the errors themselves: fixed messages, no cause, and the reasons or the reason as the only detail", async () => {
    const pw = sentinel();
    const policy = await createPasswordHasher({ cost: CHEAP })
      .hash("short")
      .catch((e: unknown) => e);
    expect(policy).toBeInstanceOf(PasswordPolicyError);
    expect((policy as PasswordPolicyError).message).toBe("the password does not meet the policy");
    expect((policy as PasswordPolicyError).reasons).toEqual(["too_short"]);
    expect(new PasswordBusyError("queue_full").message).toBe("password hashing is busy");
    expect(new PasswordHashError().message).toBe("password hashing failed");
    for (const error of [
      policy,
      new PasswordBusyError("wait_timeout"),
      new PasswordHashError(),
    ] as Error[]) {
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error) + error.stack).not.toContain(pw);
    }
  });
});

describe("the module never logs", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "password");
  const files = readdirSync(dir).filter((file) => file.endsWith(".ts"));
  const strip = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("is read from a real list of files (so an empty list cannot pass)", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "hasher.ts",
        "phc.ts",
        "policy.ts",
        "gate.ts",
        "errors.ts",
        "constants.ts",
      ]),
    );
  });

  it.each(files)(
    "%s has no console, no process.stdout or stderr write, no logger import and no log call",
    (file) => {
      const code = strip(readFileSync(path.join(dir, file), "utf8"));
      expect(code).not.toMatch(/\bconsole\s*\./);
      expect(code).not.toMatch(/process\s*\.\s*(stdout|stderr)/);
      expect(code).not.toMatch(/from\s+["'][^"']*logging[^"']*["']/);
      expect(code).not.toMatch(/\bpino\b/);
      expect(code).not.toMatch(/\blog\s*\.\s*(trace|debug|info|warn|error|fatal)\s*\(/);
    },
  );

  it.each(files)(
    "%s imports nothing from the data layer or the apps, and from the shared package only the two length bounds, in policy.ts (note N212)",
    (file) => {
      const code = strip(readFileSync(path.join(dir, file), "utf8"));
      expect(code).not.toMatch(/from\s+["']@saas\/(db|api|worker|ops|web)/);
      const THE_ONE_IMPORT =
        'import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";';
      if (file === "policy.ts") expect(code).toContain(THE_ONE_IMPORT);
      const rest = file === "policy.ts" ? code.replace(THE_ONE_IMPORT, "") : code;
      expect(rest).not.toMatch(/from\s+["']@saas\/shared/);
    },
  );

  it("control: the scan sees a console call in a file that has one", () => {
    expect(strip("console.log(password);")).toMatch(/\bconsole\s*\./);
    expect(strip("// console.log(password)\nconst a = 1;")).not.toMatch(/\bconsole\s*\./);
  });
});
