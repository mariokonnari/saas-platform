import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EXIT_CONFIG, EXIT_UNAVAILABLE } from "../src/exit-codes.js";
import { runtimeIdentityExitCode } from "../src/runtime-identity-gate.js";

// The decision the API and the worker take on the startup identity check (going-public stop 2; register row 34), with fakes. The real
// check against real roles is packages/db/test/runtime-identity-startup.test.ts, which starts the compiled programs.

function capture() {
  const lines: { fields: object; message: string }[] = [];
  return {
    lines,
    log: { error: (fields: object, message: string) => lines.push({ fields, message }) },
  };
}

describe("runtimeIdentityExitCode", () => {
  it("no problem: undefined (start), and nothing is logged", async () => {
    const { lines, log } = capture();
    expect(
      await runtimeIdentityExitCode({ check: async () => [], service: "api", log }),
    ).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("problems: 78, one line naming RUNTIME_DATABASE_URL with the problems in a field", async () => {
    const { lines, log } = capture();
    const code = await runtimeIdentityExitCode({
      check: async () => ["connects as a superuser"],
      service: "worker",
      log,
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("RUNTIME_DATABASE_URL");
    expect(lines[0]!.message).toContain("refusing to start");
    expect(lines[0]!.fields).toEqual({
      variable: "RUNTIME_DATABASE_URL",
      problems: ["connects as a superuser"],
    });
  });

  it.each(["api", "worker"] as const)(
    "%s: a check that throws is 69, logged as '<service> failed to start' with a class and a code only",
    async (service) => {
      const { lines, log } = capture();
      const secret = randomBytes(12).toString("hex");
      const failure = Object.assign(new Error(`connect failed for postgres://u:${secret}@h/d`), {
        code: "ECONNREFUSED",
      });
      const code = await runtimeIdentityExitCode({
        check: async () => Promise.reject(failure),
        service,
        log,
      });
      expect(code).toBe(EXIT_UNAVAILABLE);
      expect(lines).toEqual([
        {
          fields: { errorClass: "Error", errorCode: "ECONNREFUSED" },
          message: `${service} failed to start`,
        },
      ]);
      expect(JSON.stringify(lines)).not.toContain(secret);
    },
  );
});
