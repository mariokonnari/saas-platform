import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EXIT_CONFIG, EXIT_OK, EXIT_UNAVAILABLE } from "../src/exit-codes.js";
import { runtimeIdentityExitCode } from "../src/runtime-identity-gate.js";
import {
  API_DATABASE_RETRY,
  WORKER_DATABASE_RETRY,
  type StartupClock,
} from "../src/startup-check.js";

// The decision the API and the worker take on the startup identity check (going-public stop 2; register row 34), with fakes. The real
// check against real roles is packages/db/test/runtime-identity-startup.test.ts, which starts the compiled programs. Since stop 4
// (N445 (11)) a network failure is tried again within the service's policy; the clock is fake, and a failed attempt costs its deadline.

function capture() {
  const lines: { level: string; fields: Record<string, unknown>; message: string }[] = [];
  const at = (level: string) => (fields: object, message: string) =>
    void lines.push({ level, fields: fields as Record<string, unknown>, message });
  return { lines, log: { error: at("error"), warn: at("warn"), info: at("info") } };
}

function fakeClock(): StartupClock & { t: number } {
  const clock = {
    t: 0,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
  };
  return clock;
}

/** pg's own error for its connect deadline: a plain Error, no code (the first deploy's line). */
const pgConnectTimeout = () => new Error("timeout exceeded when trying to connect");

describe("runtimeIdentityExitCode", () => {
  it("no problem: undefined (start), and nothing is logged", async () => {
    const { lines, log } = capture();
    expect(
      await runtimeIdentityExitCode({
        check: async () => [],
        service: "api",
        log,
        retry: API_DATABASE_RETRY,
      }),
    ).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("problems: 78 at once, never tried again, one line naming RUNTIME_DATABASE_URL with the problems in a field", async () => {
    const { lines, log } = capture();
    let calls = 0;
    const code = await runtimeIdentityExitCode({
      check: async () => {
        calls++;
        return ["connects as a superuser"];
      },
      service: "worker",
      log,
      retry: WORKER_DATABASE_RETRY,
      clock: fakeClock(),
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(calls).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("RUNTIME_DATABASE_URL");
    expect(lines[0]!.message).toContain("refusing to start");
    expect(lines[0]!.fields).toEqual({
      variable: "RUNTIME_DATABASE_URL",
      problems: ["connects as a superuser"],
    });
  });

  it.each([
    ["api", 2, API_DATABASE_RETRY, 22_000],
    ["worker", 4, WORKER_DATABASE_RETRY, 47_000],
  ] as const)(
    "%s: pg's connect deadline every time is tried within its policy (%i attempts), then 69 naming the check and the cause, never the message",
    async (service, attempts, retry, elapsedMs) => {
      const { lines, log } = capture();
      const clock = fakeClock();
      const secret = randomBytes(12).toString("hex");
      let calls = 0;
      const code = await runtimeIdentityExitCode({
        check: async () => {
          calls++;
          clock.t += 10_000;
          throw Object.assign(pgConnectTimeout(), { note: `postgres://u:${secret}@h/d` });
        },
        service,
        log,
        retry,
        clock,
      });
      expect(code).toBe(EXIT_UNAVAILABLE);
      expect(calls).toBe(attempts);
      expect(lines.filter((l) => l.level === "warn")).toHaveLength(attempts - 1);
      expect(lines.filter((l) => l.level === "warn")[0]).toEqual({
        level: "warn",
        fields: {
          check: "database-identity",
          cause: "timeout",
          attempt: 1,
          elapsedMs: 10_000,
          retryInMs: retry.backoffMs[0],
        },
        message: "startup check failed, trying again",
      });
      expect(lines.at(-1)).toEqual({
        level: "error",
        fields: {
          errorClass: "Error",
          check: "database-identity",
          cause: "timeout",
          attempts,
          elapsedMs,
        },
        message: `${service} failed to start`,
      });
      expect(JSON.stringify(lines)).not.toContain(secret);
      expect(JSON.stringify(lines)).not.toContain("exceeded");
    },
  );

  it("a refused connection once, then the check passes: undefined, one warn line and no error", async () => {
    const { lines, log } = capture();
    let calls = 0;
    const code = await runtimeIdentityExitCode({
      check: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
        return [];
      },
      service: "worker",
      log,
      retry: WORKER_DATABASE_RETRY,
      clock: fakeClock(),
    });
    expect(code).toBeUndefined();
    expect(calls).toBe(2);
    expect(lines.map((l) => [l.level, l.fields["cause"]])).toEqual([["warn", "refused"]]);
  });

  it.each([
    ["a refused password (28P01)", Object.assign(new Error("auth"), { code: "28P01" }), "auth"],
    [
      "a certificate the CA did not sign",
      Object.assign(new Error("tls"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }),
      "tls",
    ],
    ["a failure of no known kind", new Error("something"), "unknown"],
  ])(
    "%s is not a network failure: 69 after one attempt, no warn line",
    async (_what, failure, cause) => {
      const { lines, log } = capture();
      let calls = 0;
      const code = await runtimeIdentityExitCode({
        check: async () => {
          calls++;
          throw failure;
        },
        service: "api",
        log,
        retry: API_DATABASE_RETRY,
        clock: fakeClock(),
      });
      expect(code).toBe(EXIT_UNAVAILABLE);
      expect(calls).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.fields).toMatchObject({ check: "database-identity", cause, attempts: 1 });
    },
  );

  it("a shutdown during the failing check: 0, 'start interrupted by shutdown', no error line and no further attempt", async () => {
    const { lines, log } = capture();
    let stopping = false;
    let calls = 0;
    const code = await runtimeIdentityExitCode({
      check: async () => {
        calls++;
        stopping = true;
        throw pgConnectTimeout();
      },
      service: "api",
      log,
      retry: API_DATABASE_RETRY,
      stopping: () => stopping,
      clock: fakeClock(),
    });
    expect(code).toBe(EXIT_OK);
    expect(calls).toBe(1);
    expect(lines).toEqual([
      {
        level: "info",
        fields: { check: "database-identity" },
        message: "start interrupted by shutdown",
      },
    ]);
  });
});
