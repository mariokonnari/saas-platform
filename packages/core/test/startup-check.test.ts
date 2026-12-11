import { describe, expect, it } from "vitest";
import { MailerError } from "../src/mail/message.js";
import {
  API_DATABASE_RETRY,
  attemptStartupCheck,
  logStartupPhase,
  MAIL_KEY_CHECK_TIMEOUT_MS,
  MAIL_KEY_RETRY,
  RETRYABLE_CAUSES,
  startupCause,
  WORKER_DATABASE_RETRY,
  worstCaseMs,
  type StartupClock,
} from "../src/startup-check.js";

// The startup checks' causes, budgets and phase line (going-public stop 4, brief N445 (11); the owner's fixes 1 A and 2 A and
// refinements 1 to 3 of 2026-12-11). The gates that use them have their own tests (runtime-identity-gate, mail-key-gate).

describe("startupCause", () => {
  it.each([
    [
      "pg's connect deadline (Pool): the first deploy's line",
      new Error("timeout exceeded when trying to connect"),
      "timeout",
    ],
    [
      "pg's connect deadline (Client)",
      new Error("Connection terminated due to connection timeout"),
      "timeout",
    ],
    ["a socket timeout", Object.assign(new Error("x"), { code: "ETIMEDOUT" }), "timeout"],
    [
      "fetch's connect timeout (undici)",
      Object.assign(new Error("x"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      "timeout",
    ],
    ["an AbortSignal.timeout", Object.assign(new Error("x"), { name: "TimeoutError" }), "timeout"],
    ["a refused connection", Object.assign(new Error("x"), { code: "ECONNREFUSED" }), "refused"],
    ["a reset connection", Object.assign(new Error("x"), { code: "ECONNRESET" }), "reset"],
    ["a name that does not resolve", Object.assign(new Error("x"), { code: "ENOTFOUND" }), "dns"],
    ["a resolver not ready", Object.assign(new Error("x"), { code: "EAI_AGAIN" }), "dns"],
    [
      "a server that closed the connection (pg)",
      new Error("Connection terminated unexpectedly"),
      "closed",
    ],
    ["a wrong password", Object.assign(new Error("x"), { code: "28P01" }), "auth"],
    ["a refused role", Object.assign(new Error("x"), { code: "28000" }), "auth"],
    [
      "an unverified certificate",
      Object.assign(new Error("x"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }),
      "tls",
    ],
    [
      "a wrong host name in the certificate",
      Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
      "tls",
    ],
    [
      "the mailer's network failure",
      new MailerError({ kind: "transient", code: "ENOTFOUND" }),
      "dns",
    ],
    [
      "the mailer's own deadline",
      new MailerError({ kind: "transient", code: "ETIMEDOUT" }),
      "timeout",
    ],
    [
      "an HTTP answer, even a transient one",
      new MailerError({ kind: "transient", code: "service_unavailable", responseCode: 503 }),
      "http",
    ],
    [
      "an HTTP answer that names a network word",
      new MailerError({ kind: "permanent", code: "ECONNREFUSED", responseCode: 400 }),
      "http",
    ],
    [
      "a text that only CONTAINS pg's words",
      new Error("note: timeout exceeded when trying to connect"),
      "unknown",
    ],
    ["something else", new Error("x"), "unknown"],
    ["not an object", "a string", "unknown"],
  ])("%s: %s", (_what, error, cause) => {
    expect(startupCause(error)).toBe(cause);
  });

  it("only the network is retryable: timeout, refused, reset and dns, never http, tls, auth, closed or unknown", () => {
    expect([...RETRYABLE_CAUSES].sort()).toEqual(["dns", "refused", "reset", "timeout"]);
  });
});

describe("the budgets, sized against Render's health checks (the owner's refinement 1)", () => {
  // Render's docs give no startup grace: "If an instance fails consecutive health checks for 60 seconds, Render automatically [restarts
  // the instance]". Counted from the container's first second, with 10 s kept for the probe's interval and its 5 s timeout.
  const RENDER_RESTART_MS = 60_000;
  const PROBE_MARGIN_MS = 10_000;
  // The first deploy: the worker failed at 31.9 s with pg's 10 s deadline, so its first connection began at about 22 s; the restart's
  // API listened 0.6 s after its worker started, its warm-up and listen taking about 3 s at most.
  const FIRST_CONNECTION_AT_MS = 22_000;
  const AFTER_THE_CHECK_MS = 3_000;

  it("each policy's worst case (every attempt at its deadline, every wait) stays inside its budget", () => {
    expect(worstCaseMs(API_DATABASE_RETRY)).toBe(22_000);
    expect(worstCaseMs(WORKER_DATABASE_RETRY)).toBe(47_000);
    expect(worstCaseMs(MAIL_KEY_RETRY)).toBe(47_000);
    for (const policy of [API_DATABASE_RETRY, WORKER_DATABASE_RETRY, MAIL_KEY_RETRY]) {
      expect(worstCaseMs(policy)).toBeLessThanOrEqual(policy.budgetMs);
    }
  });

  it("the API, the only health-checked process, still listens inside Render's 60 s rule with a 10 s margin", () => {
    const worstListen =
      FIRST_CONNECTION_AT_MS + worstCaseMs(API_DATABASE_RETRY) + AFTER_THE_CHECK_MS;
    expect(worstListen).toBe(47_000);
    expect(worstListen).toBeLessThanOrEqual(RENDER_RESTART_MS - PROBE_MARGIN_MS);
  });

  it("an attempt's deadline is the real one: pg's 10 s connect timeout, the mail key check's 10 s", () => {
    expect(API_DATABASE_RETRY.attemptDeadlineMs).toBe(10_000);
    expect(WORKER_DATABASE_RETRY.attemptDeadlineMs).toBe(10_000);
    expect(MAIL_KEY_RETRY.attemptDeadlineMs).toBe(MAIL_KEY_CHECK_TIMEOUT_MS);
  });
});

describe("attemptStartupCheck", () => {
  function fakeClock(): StartupClock & { t: number; slept: number[] } {
    const clock = {
      t: 0,
      slept: [] as number[],
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.slept.push(ms);
        clock.t += ms;
      },
    };
    return clock;
  }
  const quiet = { warn: () => undefined };

  it("fast failures are bounded by the attempt count, not the budget: the waits are the policy's, the last one repeating", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await attemptStartupCheck({
      check: "database-identity",
      attempt: async () => {
        calls++;
        throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
      },
      policy: { maxAttempts: 5, attemptDeadlineMs: 10, budgetMs: 1_000_000, backoffMs: [1, 2] },
      log: quiet,
      clock,
    });
    expect(calls).toBe(5);
    expect(clock.slept).toEqual([1, 2, 2, 2]);
    expect(result).toMatchObject({ ok: false, cause: "refused", attempts: 5, elapsedMs: 7 });
  });

  it("an attempt that could not end inside the budget is not started", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await attemptStartupCheck({
      check: "database-identity",
      attempt: async () => {
        calls++;
        clock.t += 10_000;
        throw new Error("timeout exceeded when trying to connect");
      },
      // 10 s, wait 2 s, 10 s = 22 s; a third would end at 34 s, past 25 s.
      policy: { ...API_DATABASE_RETRY, maxAttempts: 9 },
      log: quiet,
      clock,
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: false, attempts: 2, elapsedMs: 22_000 });
  });

  it("a shutdown during the wait ends it without another attempt", async () => {
    const clock = fakeClock();
    let stopping = false;
    let calls = 0;
    const result = await attemptStartupCheck({
      check: "mail-key",
      attempt: async () => {
        calls++;
        throw new MailerError({ kind: "transient", code: "ETIMEDOUT" });
      },
      policy: MAIL_KEY_RETRY,
      log: quiet,
      clock: {
        now: clock.now,
        sleep: async (ms) => {
          stopping = true;
          await clock.sleep(ms);
        },
      },
      stopping: () => stopping,
    });
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
  });
});

describe("logStartupPhase (the owner's refinement 3)", () => {
  it("one info line, 'startup phase', with the phase and the milliseconds since the process started", () => {
    const lines: { fields: object; message: string }[] = [];
    logStartupPhase(
      { info: (fields, message) => void lines.push({ fields, message }) },
      "database-identity-checked",
      () => 21.9876,
    );
    expect(lines).toEqual([
      {
        fields: { phase: "database-identity-checked", elapsedMs: 21_988 },
        message: "startup phase",
      },
    ]);
  });
});
