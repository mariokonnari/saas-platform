import type { StorageSize } from "@saas/db";
import { DEMO_STORAGE_FUSE_BYTES, DEMO_STORAGE_READ_INTERVAL_SECONDS } from "@saas/shared";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { createStorageFuse } from "../src/demo/storage-fuse.js";

// The storage fuse's rules without a database (going-public stop 6.2; the owner's instruction at 6.1's approval, N450 and N451): above the
// limit is full, at it is not; a failed or malformed reading is full (it fails closed); one reading is kept for about a minute, and a burst
// waits for one read. The reading and the clock are injected (ADR 0008 rule 17). The route with the real reading is in
// packages/db/test/demo-routes.test.ts.

interface Line {
  level: string;
  fields: Record<string, unknown>;
  message: string;
}

function recorder() {
  const lines: Line[] = [];
  const at =
    (level: string) =>
    (fields: Record<string, unknown>, message: string): void => {
      lines.push({ level, fields, message });
    };
  const log = {
    info: at("info"),
    error: at("error"),
    warn: at("warn"),
  } as unknown as FastifyBaseLogger;
  return { log, lines };
}

function fuseWith(readings: (() => Promise<StorageSize>)[]) {
  let clock = 1_000_000;
  let reads = 0;
  const fuse = createStorageFuse({
    read: () => {
      const next = readings[Math.min(reads, readings.length - 1)]!;
      reads += 1;
      return next();
    },
    now: () => clock,
  });
  return {
    fuse,
    reads: () => reads,
    pass: (seconds: number) => {
      clock += seconds * 1000;
    },
  };
}

const size = (bytes: number) => () => Promise.resolve({ bytes, databases: 3 });
const failing = () => Promise.reject(new Error("no connection"));

describe("the limit", () => {
  it("is half of 1 GiB, read at most once a minute", () => {
    expect(DEMO_STORAGE_FUSE_BYTES).toBe(536_870_912);
    expect(DEMO_STORAGE_READ_INTERVAL_SECONDS).toBe(60);
  });

  it.each([
    ["one byte above the limit", DEMO_STORAGE_FUSE_BYTES + 1, true],
    ["exactly at the limit", DEMO_STORAGE_FUSE_BYTES, false],
    ["far below it", 10 * 1024 * 1024, false],
  ])("%s: full is %s", async (_name, bytes, full) => {
    const { log } = recorder();
    expect(await fuseWith([size(bytes)]).fuse.isFull(log)).toBe(full);
  });
});

describe("it fails closed", () => {
  it("a read that throws is full, and says so in the log with the error", async () => {
    const { log, lines } = recorder();
    expect(await fuseWith([failing]).fuse.isFull(log)).toBe(true);
    expect(lines).toEqual([
      {
        level: "error",
        fields: { err: expect.any(Error) as unknown },
        message: "the demo storage fuse could not read the size, so it is full",
      },
    ]);
  });

  it.each([
    ["not a number", Number.NaN],
    ["negative", -1],
    ["infinite", Number.POSITIVE_INFINITY],
  ])("a reading that is %s is full", async (_name, bytes) => {
    const { log } = recorder();
    expect(await fuseWith([size(bytes)]).fuse.isFull(log)).toBe(true);
  });
});

describe("at most about once a minute", () => {
  it("a second question within the minute uses the kept reading; after it, the size is read again", async () => {
    const { log } = recorder();
    const fuse = fuseWith([size(1), size(DEMO_STORAGE_FUSE_BYTES + 1)]);
    expect(await fuse.fuse.isFull(log)).toBe(false);
    fuse.pass(DEMO_STORAGE_READ_INTERVAL_SECONDS - 1);
    expect(await fuse.fuse.isFull(log)).toBe(false);
    expect(fuse.reads()).toBe(1);
    fuse.pass(1);
    expect(await fuse.fuse.isFull(log)).toBe(true);
    expect(fuse.reads()).toBe(2);
  });

  it("a failure is kept for the minute too, so a broken database is not asked on every request", async () => {
    const { log } = recorder();
    const fuse = fuseWith([failing, size(1)]);
    expect(await fuse.fuse.isFull(log)).toBe(true);
    expect(await fuse.fuse.isFull(log)).toBe(true);
    expect(fuse.reads()).toBe(1);
    fuse.pass(DEMO_STORAGE_READ_INTERVAL_SECONDS);
    expect(await fuse.fuse.isFull(log)).toBe(false);
  });

  it("twenty questions at once wait for ONE read", async () => {
    const { log } = recorder();
    let release: (value: StorageSize) => void = () => undefined;
    const held = new Promise<StorageSize>((resolve) => {
      release = resolve;
    });
    const fuse = fuseWith([() => held]);
    const answers = Promise.all(Array.from({ length: 20 }, () => fuse.fuse.isFull(log)));
    release({ bytes: 1, databases: 3 });
    expect(await answers).toEqual(Array.from({ length: 20 }, () => false));
    expect(fuse.reads()).toBe(1);
  });

  it("each reading is logged with the bytes, the number of databases and the limit, so it can be compared with Neon's figure", async () => {
    const { log, lines } = recorder();
    await fuseWith([size(12_345_678)]).fuse.isFull(log);
    expect(lines).toEqual([
      {
        level: "info",
        fields: {
          databaseBytes: 12_345_678,
          databases: 3,
          limitBytes: DEMO_STORAGE_FUSE_BYTES,
          full: false,
        },
        message: "the demo storage fuse read the database size",
      },
    ]);
  });
});
