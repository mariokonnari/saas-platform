import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createShutdown,
  EXIT_CONFIG,
  EXIT_UNAVAILABLE,
  EXIT_FAILURE,
  EXIT_OK,
  type ShutdownLog,
} from "../src/index.js";

// The shutdown function is tested directly, never with real signals (ADR 0008: deterministic coordination, no sleeps; the
// real-signal check is the `signals` job on Linux). Time is a fake clock. It replaces the copies in apps/api and
// apps/worker (notes N31 and N32) and keeps their cases, now over an ordered list of steps.

function setup(steps: { name: string; run: () => Promise<void> }[], timeoutMs = 1_000) {
  const messages: string[] = [];
  const log: ShutdownLog = {
    info: (fields, message) =>
      messages.push(`info: ${message}${"step" in fields ? ` [${String(fields["step"])}]` : ""}`),
    warn: (_fields, message) => messages.push(`warn: ${message}`),
    error: (fields, message) =>
      messages.push(`error: ${message}${"step" in fields ? ` [${String(fields["step"])}]` : ""}`),
  };
  const exit = vi.fn<(code: number) => void>();
  const shutdown = createShutdown({ steps, timeoutMs, log, exit });
  return { shutdown, exit, messages };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("exit codes", () => {
  it("are 0, 1, 78 (sysexits EX_CONFIG) and 69 (EX_UNAVAILABLE), the values the signals check repeats on purpose", () => {
    expect([EXIT_OK, EXIT_FAILURE, EXIT_CONFIG, EXIT_UNAVAILABLE]).toEqual([0, 1, 78, 69]);
  });
});

describe("ADR 0007 amendment: graceful shutdown with ordered steps", () => {
  it("runs every step once, in order, and exits 0", async () => {
    const order: string[] = [];
    const steps = ["http server", "worker", "database"].map((name) => ({
      name,
      run: vi.fn(async () => void order.push(name)),
    }));
    const { shutdown, exit, messages } = setup(steps);

    await shutdown("SIGTERM");

    expect(order).toEqual(["http server", "worker", "database"]);
    for (const step of steps) expect(step.run).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(messages).toEqual([
      "info: shutting down",
      "info: shutdown step done [http server]",
      "info: shutdown step done [worker]",
      "info: shutdown step done [database]",
      "info: shutdown complete",
    ]);
  });

  it("waits for a step to finish before it starts the next one, and does not exit before the last", async () => {
    const order: string[] = [];
    let finishFirst!: () => void;
    const { shutdown, exit } = setup([
      {
        name: "first",
        run: () =>
          new Promise<void>(
            (resolve) =>
              (finishFirst = () => {
                order.push("first");
                resolve();
              }),
          ),
      },
      { name: "second", run: async () => void order.push("second") },
    ]);

    const pending = shutdown("SIGINT");
    await vi.advanceTimersByTimeAsync(500);
    expect(order).toEqual([]);
    expect(exit).not.toHaveBeenCalled();

    finishFirst();
    await pending;
    expect(order).toEqual(["first", "second"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("a failing step is logged, the later steps still run, and the exit code is 1", async () => {
    const database = vi.fn(async () => {});
    const { shutdown, exit, messages } = setup([
      {
        name: "http server",
        run: async () => {
          throw new Error("could not close the server");
        },
      },
      { name: "database", run: database },
    ]);

    await shutdown("SIGTERM");

    expect(database).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(messages).toContain("error: shutdown step failed [http server]");
    expect(messages).toContain("info: shutdown step done [database]");
    expect(messages).toContain("error: shutdown failed");
    expect(messages).not.toContain("info: shutdown complete");
  });

  it("exits 1 when the steps together take longer than the timeout, and the steps after the stuck one do not run", async () => {
    const after = vi.fn(async () => {});
    const { shutdown, exit, messages } = setup(
      [
        { name: "stuck", run: () => new Promise<void>(() => {}) },
        { name: "after", run: after },
      ],
      1_000,
    );

    const pending = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(after).not.toHaveBeenCalled();
    expect(messages).toContain("error: shutdown timed out, exiting anyway");
  });

  it("the timeout covers all the steps together, not each one", async () => {
    const { shutdown, exit } = setup(
      [
        { name: "a", run: () => new Promise<void>((resolve) => setTimeout(resolve, 600)) },
        { name: "b", run: () => new Promise<void>((resolve) => setTimeout(resolve, 600)) },
      ],
      1_000,
    );
    const pending = shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("ignores a second signal while shutting down and runs no step twice", async () => {
    let finish!: () => void;
    const first = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const second = vi.fn(async () => {});
    const { shutdown, exit, messages } = setup([
      { name: "first", run: first },
      { name: "second", run: second },
    ]);

    const running = shutdown("SIGTERM");
    await shutdown("SIGINT");
    finish();
    await running;
    // And a signal after the end does not run them again either.
    await shutdown("SIGTERM");

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(
      messages.filter((m) => m === "warn: shutdown already in progress, ignoring signal"),
    ).toHaveLength(2);
  });

  it("with no step at all it still logs and exits 0", async () => {
    const { shutdown, exit } = setup([]);
    await shutdown("SIGTERM");
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("leaves no timer running after a clean shutdown", async () => {
    const { shutdown } = setup([{ name: "x", run: async () => {} }]);
    await shutdown("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  });
});
