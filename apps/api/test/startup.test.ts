import { EXIT_FAILURE, PasswordHashError } from "@saas/core";
import { describe, expect, it } from "vitest";
import { buildTestApp } from "./support/test-app.js";
import { warmUpOrExit } from "../src/startup.js";
import { createLogCapture } from "./log-capture.js";

// Auth stop 3a, item 6: the API awaits the password warm-up before it listens, and REFUSES TO START if the dummy hash cannot be
// made. The decision is in startup.ts, driven here with fakes; that main.ts calls it before app.listen is a scan in
// tools/test/api-wiring.test.ts.

describe("warmUpOrExit", () => {
  it("a successful warm-up returns true and exits nothing", async () => {
    const exits: number[] = [];
    const ok = await warmUpOrExit({
      warmUp: async () => undefined,
      log: { fatal: () => undefined },
      exit: (code) => void exits.push(code),
    });
    expect(ok).toBe(true);
    expect(exits).toEqual([]);
  });

  it("a failing warm-up logs a fatal line and exits with the runtime failure code (1), not the config code", async () => {
    const capture = createLogCapture();
    const app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    const exits: number[] = [];
    try {
      const ok = await warmUpOrExit({
        warmUp: async () => {
          throw new PasswordHashError();
        },
        log: app.log,
        exit: (code) => void exits.push(code),
      });
      expect(ok).toBe(false);
      expect(exits).toEqual([EXIT_FAILURE]);
      const line = capture
        .lines()
        .find((l) => l["msg"] === "password hashing could not be prepared");
      expect(line).toBeDefined();
      expect(line!["level"]).toBe(60); // fatal
      expect((line!["err"] as { type: string }).type).toBe("PasswordHashError");
    } finally {
      await app.close();
    }
  });

  it("the logged error is the fixed one: a fixed message and no cause", async () => {
    const capture = createLogCapture();
    const app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    try {
      await warmUpOrExit({
        warmUp: async () => {
          throw new PasswordHashError();
        },
        log: app.log,
        exit: () => undefined,
      });
      const err = capture.lines().find((l) => l["err"] !== undefined)!["err"] as Record<
        string,
        unknown
      >;
      expect(err["message"]).toBe(new PasswordHashError().message);
      expect(err["cause"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("an error that is not a PasswordHashError also refuses to start (any failure of the warm-up does)", async () => {
    const exits: number[] = [];
    await warmUpOrExit({
      warmUp: () => Promise.reject(new Error("anything")),
      log: { fatal: () => undefined },
      exit: (code) => void exits.push(code),
    });
    expect(exits).toEqual([EXIT_FAILURE]);
  });
});
