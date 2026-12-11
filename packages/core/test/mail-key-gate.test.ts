import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EXIT_CONFIG, EXIT_OK, EXIT_UNAVAILABLE } from "../src/exit-codes.js";
import { mailKeyExitCode } from "../src/mail-key-gate.js";
import { MailerError } from "../src/mail/message.js";
import { MAIL_KEY_RETRY, type StartupClock } from "../src/startup-check.js";

// The decision the worker takes on its mail key check at start (going-public stop 7), with fakes. The real check against a fake API is
// mail-http.test.ts; the compiled worker started against one is packages/db/test/worker-mail-key-startup.test.ts. Since stop 4
// (N445 (11), the owner's refinement 2) a NETWORK failure is tried again within MAIL_KEY_RETRY; an HTTP answer never is.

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

/** A check that fails `times` times with `failure` (each costing `costMs` on the clock), then resolves to `then`. */
function failing(
  clock: { t: number },
  failure: unknown,
  times: number,
  then: "sending" | "full" = "sending",
  costMs = 10_000,
) {
  const state = { calls: 0 };
  return {
    state,
    check: async () => {
      state.calls++;
      if (state.calls <= times) {
        clock.t += costMs;
        throw failure;
      }
      return then;
    },
  };
}

describe("mailKeyExitCode", () => {
  it("a key limited to sending: undefined (start), and nothing is logged", async () => {
    const { lines, log } = capture();
    expect(
      await mailKeyExitCode({ check: async () => "sending", log, retry: MAIL_KEY_RETRY }),
    ).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("a key that can do more than send: 78 at once, never tried again, one line naming MAIL_API_KEY", async () => {
    const { lines, log } = capture();
    const clock = fakeClock();
    const { state, check } = failing(clock, undefined, 0, "full");
    expect(await mailKeyExitCode({ check, log, retry: MAIL_KEY_RETRY, clock })).toBe(EXIT_CONFIG);
    expect(state.calls).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("MAIL_API_KEY can do more than send email");
    expect(lines[0]!.message).toContain("refusing to start");
    expect(lines[0]!.fields).toEqual({ variable: "MAIL_API_KEY" });
  });

  it.each([
    ["the provider refuses the key (400)", "permanent", "validation_error", 400],
    ["a key the provider does not know (401)", "permanent", "missing_api_key", 401],
    ["the provider is down (503, an answer)", "transient", "service_unavailable", 503],
  ] as const)(
    "%s: an HTTP answer is never tried again: 69 after one attempt, with the class, the code, the status and the cause 'http'",
    async (_case, kind, code, responseCode) => {
      const { lines, log } = capture();
      const clock = fakeClock();
      const { state, check } = failing(clock, new MailerError({ kind, code, responseCode }), 9);
      expect(await mailKeyExitCode({ check, log, retry: MAIL_KEY_RETRY, clock })).toBe(
        EXIT_UNAVAILABLE,
      );
      expect(state.calls).toBe(1);
      expect(lines).toEqual([
        {
          level: "error",
          fields: {
            errorClass: "MailerError",
            errorCode: code,
            responseCode,
            variable: "MAIL_API_KEY",
            check: "mail-key",
            cause: "http",
            attempts: 1,
            elapsedMs: 10_000,
          },
          message: "worker failed to start",
        },
      ]);
    },
  );

  it.each([
    ["the check's own deadline", "ETIMEDOUT", "timeout"],
    ["a name that does not resolve", "ENOTFOUND", "dns"],
    ["a resolver that is not ready", "EAI_AGAIN", "dns"],
    ["a refused connection", "ECONNREFUSED", "refused"],
    ["a reset connection", "ECONNRESET", "reset"],
  ])(
    "%s (%s) every time: tried four times within 60 s, then 69 with the cause '%s'",
    async (_case, code, cause) => {
      const { lines, log } = capture();
      const clock = fakeClock();
      const { state, check } = failing(clock, new MailerError({ kind: "transient", code }), 9);
      expect(await mailKeyExitCode({ check, log, retry: MAIL_KEY_RETRY, clock })).toBe(
        EXIT_UNAVAILABLE,
      );
      expect(state.calls).toBe(4);
      expect(lines.filter((l) => l.level === "warn").map((l) => l.fields["attempt"])).toEqual([
        1, 2, 3,
      ]);
      expect(lines.at(-1)!.fields).toEqual({
        errorClass: "MailerError",
        errorCode: code,
        variable: "MAIL_API_KEY",
        check: "mail-key",
        cause,
        attempts: 4,
        elapsedMs: 47_000,
      });
    },
  );

  it("a DNS failure once, then a key limited to sending: undefined, one warn line and no error", async () => {
    const { lines, log } = capture();
    const clock = fakeClock();
    const { state, check } = failing(
      clock,
      new MailerError({ kind: "transient", code: "EAI_AGAIN" }),
      1,
    );
    expect(await mailKeyExitCode({ check, log, retry: MAIL_KEY_RETRY, clock })).toBeUndefined();
    expect(state.calls).toBe(2);
    expect(lines.map((l) => [l.level, l.fields["cause"]])).toEqual([["warn", "dns"]]);
  });

  it("a network failure then a key that can do more than send: 78 (the retry never turns a refusal into a start)", async () => {
    const { log } = capture();
    const clock = fakeClock();
    const { check } = failing(
      clock,
      new MailerError({ kind: "transient", code: "ECONNRESET" }),
      1,
      "full",
    );
    expect(await mailKeyExitCode({ check, log, retry: MAIL_KEY_RETRY, clock })).toBe(EXIT_CONFIG);
  });

  it("a check that throws something else (no status): 69 after one attempt, and the error's message is never logged", async () => {
    const { lines, log } = capture();
    const secret = randomBytes(12).toString("hex");
    const code = await mailKeyExitCode({
      check: async () => {
        throw Object.assign(new Error(`fetch https://x/?k=${secret} failed`), {
          code: "ERR_SOMETHING",
        });
      },
      log,
      retry: MAIL_KEY_RETRY,
      clock: fakeClock(),
    });
    expect(code).toBe(EXIT_UNAVAILABLE);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.fields).toEqual({
      errorClass: "Error",
      errorCode: "ERR_SOMETHING",
      variable: "MAIL_API_KEY",
      check: "mail-key",
      cause: "unknown",
      attempts: 1,
      elapsedMs: 0,
    });
    expect(JSON.stringify(lines)).not.toContain(secret);
  });

  it("a shutdown during the failing check: 0, 'start interrupted by shutdown', and no error line", async () => {
    const { lines, log } = capture();
    let stopping = false;
    const code = await mailKeyExitCode({
      check: async () => {
        stopping = true;
        throw new MailerError({ kind: "transient", code: "ETIMEDOUT" });
      },
      log,
      retry: MAIL_KEY_RETRY,
      stopping: () => stopping,
      clock: fakeClock(),
    });
    expect(code).toBe(EXIT_OK);
    expect(lines).toEqual([
      { level: "info", fields: { check: "mail-key" }, message: "start interrupted by shutdown" },
    ]);
  });
});
