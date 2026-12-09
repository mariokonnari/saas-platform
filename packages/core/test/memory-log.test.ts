import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMORY_LOG_INTERVAL_MS, MEMORY_LOG_MESSAGE, startMemoryLog } from "../src/index.js";

// The memory log (going-public stop 4, the owner's Q3 = B, note N444): one line at start and one a minute, from a timer that never
// keeps the process alive. The schedule is tested on a fake clock; "never keeps the process alive" only means something in a real
// process, so the compiled module runs in a child that must end by itself.

const MIB = 1024 * 1024;

function capture() {
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  return {
    lines,
    log: {
      info: (fields: Record<string, unknown>, message: string) =>
        void lines.push({ fields, message }),
    },
  };
}

describe("startMemoryLog: the schedule and the line", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("logs once at start, then once per minute, in MiB with one decimal, under one fixed message", () => {
    const { lines, log } = capture();
    let rss = 100 * MIB;
    const stop = startMemoryLog({
      log,
      read: () => ({ rss, heapUsed: 12.345 * MIB, external: 1.26 * MIB }),
    });
    expect(lines).toEqual([
      { fields: { rssMiB: 100, heapUsedMiB: 12.3, externalMiB: 1.3 }, message: MEMORY_LOG_MESSAGE },
    ]);

    rss = 150.06 * MIB;
    vi.advanceTimersByTime(MEMORY_LOG_INTERVAL_MS - 1);
    expect(lines).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.fields["rssMiB"]).toBe(150.1);

    vi.advanceTimersByTime(MEMORY_LOG_INTERVAL_MS * 3);
    expect(lines).toHaveLength(5);
    stop();
  });

  it("the interval is one minute, and the message is the word the host's log is searched for", () => {
    expect(MEMORY_LOG_INTERVAL_MS).toBe(60_000);
    expect(MEMORY_LOG_MESSAGE).toBe("memory");
  });

  it("stops writing once stopped", () => {
    const { lines, log } = capture();
    const stop = startMemoryLog({ log, intervalMs: 1_000 });
    stop();
    vi.advanceTimersByTime(10_000);
    expect(lines).toHaveLength(1);
  });

  it("skips a reading that throws, and keeps the timer: a log line never takes the process down", () => {
    const { lines, log } = capture();
    let fail = true;
    const stop = startMemoryLog({
      log,
      intervalMs: 1_000,
      read: () => {
        if (fail) throw new Error("no reading");
        return { rss: MIB, heapUsed: MIB, external: MIB };
      },
    });
    expect(lines).toHaveLength(0);
    fail = false;
    vi.advanceTimersByTime(1_000);
    expect(lines).toHaveLength(1);
    stop();
  });

  it("uses Node's own reading by default: real, positive numbers", () => {
    const { lines, log } = capture();
    const stop = startMemoryLog({ log });
    stop();
    const fields = lines[0]?.fields ?? {};
    for (const key of ["rssMiB", "heapUsedMiB", "externalMiB"]) {
      expect(typeof fields[key]).toBe("number");
      expect(fields[key] as number).toBeGreaterThan(0);
    }
  });
});

describe("startMemoryLog: the timer never keeps a process alive", () => {
  const compiled = fileURLToPath(new URL("../dist/src/memory-log.js", import.meta.url));

  it("a process whose only remaining work is the memory timer ends by itself at once, with code 0", () => {
    expect(
      existsSync(compiled),
      "run tsc -b first: the compiled module is what a process loads",
    ).toBe(true);
    // The child starts the log with the real one-minute interval and does nothing else. If the timer were ref'd, the child would wait
    // a minute for its first tick and then forever; the limit below fails the test long before that.
    const script = `
      import(${JSON.stringify(new URL("../dist/src/memory-log.js", import.meta.url).href)}).then(({ startMemoryLog }) => {
        startMemoryLog({ log: { info: (_fields, message) => process.stdout.write(message + "\\n") } });
      });
    `;
    const started = Date.now();
    const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20_000 });
    const elapsed = Date.now() - started;
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("memory\n");
    expect(elapsed).toBeLessThan(MEMORY_LOG_INTERVAL_MS / 3);
  }, 30_000);
});
