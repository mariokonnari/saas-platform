import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/log.js";
import { createWorker } from "../src/worker.js";

function capture(level: "info" | "silent" | "debug" = "info") {
  const lines: string[] = [];
  const log = createLogger({
    level,
    sink: { write: (line) => lines.push(line) },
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
      { level: 30, time: 1_700_000_000_000, msg: "worker started (no queue yet, waiting)" },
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

describe("ADR 0007: the worker logger", () => {
  it("writes one JSON object per line with a numeric level, a time and a message", () => {
    const { log, lines } = capture();
    log.warn({ jobId: "j-1" }, "slow job");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toEqual({
      jobId: "j-1",
      level: 40,
      time: 1_700_000_000_000,
      msg: "slow job",
    });
  });

  it("drops lines below the configured level and everything at silent", () => {
    const info = capture("info");
    info.log.debug({}, "hidden");
    info.log.info({}, "shown");
    expect(info.parsed().map((line) => line["msg"])).toEqual(["shown"]);

    const silent = capture("silent");
    silent.log.fatal({}, "even this");
    expect(silent.lines).toEqual([]);
  });

  it("serializes an error as type, message and stack only, never its other properties", () => {
    const { log, parsed, lines } = capture();
    log.error({ err: Object.assign(new Error("failed"), { token: "tok-SECRET-1" }) }, "job failed");

    const err = parsed()[0]!["err"] as Record<string, unknown>;
    expect(Object.keys(err).sort()).toEqual(["message", "stack", "type"]);
    expect(err["message"]).toBe("failed");
    expect(lines.join("")).not.toContain("tok-SECRET");
  });

  it("a field cannot overwrite the level, the time or the message", () => {
    const { log, parsed } = capture();
    log.info({ level: 99, time: 1, msg: "spoofed" }, "real");
    expect(parsed()[0]).toMatchObject({ level: 30, time: 1_700_000_000_000, msg: "real" });
  });
});
