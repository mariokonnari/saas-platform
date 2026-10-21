import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdown, type ShutdownLog } from "./shutdown.js";

// The shutdown function is tested directly, never with real signals (ADR 0008: deterministic
// coordination, no sleeps). Time is a fake clock.

function setup(close: () => Promise<void>, timeoutMs = 1_000) {
  const messages: string[] = [];
  const log: ShutdownLog = {
    info: (_fields, message) => messages.push(`info: ${message}`),
    warn: (_fields, message) => messages.push(`warn: ${message}`),
    error: (_fields, message) => messages.push(`error: ${message}`),
  };
  const exit = vi.fn<(code: number) => void>();
  const shutdown = createShutdown({ close, timeoutMs, log, exit });
  return { shutdown, exit, messages };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ADR 0007: graceful shutdown", () => {
  it("closes once and exits 0 when the close succeeds", async () => {
    const close = vi.fn(async () => {});
    const { shutdown, exit, messages } = setup(close);

    await shutdown("SIGTERM");

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(messages).toEqual(["info: shutting down", "info: shutdown complete"]);
  });

  it("does not exit before the close has finished", async () => {
    let finish!: () => void;
    const close = () => new Promise<void>((resolve) => (finish = resolve));
    const { shutdown, exit } = setup(close);

    const pending = shutdown("SIGINT");
    await vi.advanceTimersByTimeAsync(500);
    expect(exit).not.toHaveBeenCalled();

    finish();
    await pending;
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("exits 1 and logs the error when the close fails", async () => {
    const { shutdown, exit, messages } = setup(async () => {
      throw new Error("could not close the server");
    });

    await shutdown("SIGTERM");

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(messages).toContain("error: shutdown failed");
  });

  it("exits 1 when the close takes longer than the timeout", async () => {
    const { shutdown, exit, messages } = setup(() => new Promise<void>(() => {}), 1_000);

    const pending = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(messages).toContain("error: shutdown timed out, exiting anyway");
  });

  it("ignores a second signal while shutting down and closes only once", async () => {
    let finish!: () => void;
    const close = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const { shutdown, exit, messages } = setup(close);

    const first = shutdown("SIGTERM");
    await shutdown("SIGINT");
    finish();
    await first;

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(messages).toContain("warn: shutdown already in progress, ignoring signal");
  });

  it("leaves no timer running after a clean close", async () => {
    const { shutdown } = setup(async () => {});
    await shutdown("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });
});
