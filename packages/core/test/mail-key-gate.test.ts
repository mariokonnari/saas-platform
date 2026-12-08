import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EXIT_CONFIG, EXIT_UNAVAILABLE } from "../src/exit-codes.js";
import { mailKeyExitCode } from "../src/mail-key-gate.js";
import { MailerError } from "../src/mail/message.js";

// The decision the worker takes on its mail key check at start (going-public stop 7), with fakes. The real check against a fake API is
// mail-http.test.ts; the compiled worker started against one is packages/db/test/worker-mail-key-startup.test.ts.

function capture() {
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  return {
    lines,
    log: {
      error: (fields: object, message: string) =>
        lines.push({ fields: fields as Record<string, unknown>, message }),
    },
  };
}

describe("mailKeyExitCode", () => {
  it("a key limited to sending: undefined (start), and nothing is logged", async () => {
    const { lines, log } = capture();
    expect(await mailKeyExitCode({ check: async () => "sending", log })).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("a key that can do more than send: 78, one line naming MAIL_API_KEY", async () => {
    const { lines, log } = capture();
    expect(await mailKeyExitCode({ check: async () => "full", log })).toBe(EXIT_CONFIG);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("MAIL_API_KEY can do more than send email");
    expect(lines[0]!.message).toContain("refusing to start");
    expect(lines[0]!.fields).toEqual({ variable: "MAIL_API_KEY" });
  });

  it.each([
    ["the provider refuses the key", "permanent", "validation_error", 400],
    ["the provider is down", "transient", "service_unavailable", 503],
  ] as const)(
    "%s: 69, 'worker failed to start' with the class, the code and the status only",
    async (_case, kind, code, responseCode) => {
      const { lines, log } = capture();
      const failure = new MailerError({ kind, code, responseCode });
      expect(
        await mailKeyExitCode({
          check: async () => {
            throw failure;
          },
          log,
        }),
      ).toBe(EXIT_UNAVAILABLE);
      expect(lines).toEqual([
        {
          fields: {
            errorClass: "MailerError",
            errorCode: code,
            responseCode,
            variable: "MAIL_API_KEY",
          },
          message: "worker failed to start",
        },
      ]);
    },
  );

  it("a check that throws something else (no status): 69, and the error's message is never logged", async () => {
    const { lines, log } = capture();
    const secret = randomBytes(12).toString("hex");
    const code = await mailKeyExitCode({
      check: async () => {
        throw Object.assign(new Error(`fetch https://x/?k=${secret} failed`), {
          code: "ECONNRESET",
        });
      },
      log,
    });
    expect(code).toBe(EXIT_UNAVAILABLE);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.fields).toEqual({
      errorClass: "Error",
      errorCode: "ECONNRESET",
      variable: "MAIL_API_KEY",
    });
    expect(JSON.stringify(lines)).not.toContain(secret);
  });
});
