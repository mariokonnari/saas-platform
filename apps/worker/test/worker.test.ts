import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "@saas/core";
import { createWorker } from "../src/worker.js";

function capture(level: "info" | "silent" | "debug" = "info") {
  const lines: string[] = [];
  const log = createLogger({
    service: "worker",
    level,
    stream: { write: (line: string) => lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return {
    log,
    lines,
    parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ADR 0005 and 0007: the worker scaffold", () => {
  it("logs its startup, waits (keeps the process alive), and stops cleanly", async () => {
    const { log, parsed } = capture();
    const worker = createWorker({ log });

    worker.start();
    expect(parsed()).toEqual([
      expect.objectContaining({
        level: 30,
        time: 1_700_000_000_000,
        service: "worker",
        msg: "worker started (no queue yet, waiting)",
      }),
    ]);
    // It waits: one pending timer is what keeps a Node process from exiting.
    expect(vi.getTimerCount()).toBe(1);

    await worker.stop();
    await expect(worker.stopped).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(parsed().at(-1)).toMatchObject({ msg: "worker stopped" });
  });

  it("starts once and can be stopped more than once", async () => {
    const { log, parsed } = capture();
    const worker = createWorker({ log });

    worker.start();
    worker.start();
    expect(vi.getTimerCount()).toBe(1);

    await worker.stop();
    await worker.stop();
    expect(parsed().filter((line) => line["msg"] === "worker stopped")).toHaveLength(1);
  });

  it("does not log a stop for a worker that never started", async () => {
    const { log, lines } = capture();
    await createWorker({ log }).stop();
    expect(lines).toEqual([]);
  });
});
