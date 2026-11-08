import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PasswordHashError } from "../src/password/errors.js";
import { createPasswordHasher, deriveWithNode, type Argon2Derive } from "../src/password/hasher.js";

// Two things about the START of the password module (auth step, stop 2; the owner's conditions before the commit).
//
// 1. The default hasher makes its dummy hash in EVERY process that imports @saas/core. If that derivation fails it must not become
//    an unhandled rejection (that ends a Node process), and it must not stay broken for good (unknown accounts would then fail
//    while known ones work, which tells an attacker which addresses exist).
// 2. crypto.argon2 must not print a process warning. The stability finding of stop 2 rests on an INFERENCE: the Node documentation
//    gives no stability line for the two functions, only "Stability: 2 - Stable" for the whole crypto module, and the functions
//    emitted no warning on 24.22.0. If a later Node makes them experimental, they will warn, and this file fails.

const CHEAP = { memoryKiB: 64, passes: 1, parallelism: 1 } as const;
const password = () => `Pw-${randomBytes(12).toString("hex")}`;
/** Lets queued promise callbacks and `process.nextTick` callbacks (where Node emits warnings) run. Not a delay. */
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Watches the process for what would end it or print: unhandled rejections, uncaught exceptions and warnings. */
function watch() {
  const unhandled: unknown[] = [];
  const uncaught: unknown[] = [];
  const warnings: string[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  const onUncaught = (error: unknown) => void uncaught.push(error);
  const onWarning = (warning: Error) => void warnings.push(`${warning.name}: ${warning.message}`);
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUncaught);
  process.on("warning", onWarning);
  return {
    unhandled,
    uncaught,
    warnings,
    stop() {
      process.off("unhandledRejection", onUnhandled);
      process.off("uncaughtException", onUncaught);
      process.off("warning", onWarning);
    },
  };
}

/** A derive that fails its first `failures` calls (the dummy's, when the hasher is made) and then works. */
function failingFirst(failures: number) {
  let calls = 0;
  const derive: Argon2Derive = async (message, nonce, cost) => {
    calls += 1;
    if (calls <= failures)
      throw new Error(`simulated allocation failure for ${message.length} bytes`);
    return deriveWithNode(message, nonce, cost);
  };
  return { derive, calls: () => calls };
}

describe("a failing dummy derivation at start", () => {
  it("never becomes an unhandled rejection or an uncaught exception, even when every derivation fails", async () => {
    const watcher = watch();
    try {
      createPasswordHasher({
        cost: CHEAP,
        derive: async () => Promise.reject(new Error("always fails")),
      });
      await flush();
      expect(watcher.unhandled).toEqual([]);
      expect(watcher.uncaught).toEqual([]);
    } finally {
      watcher.stop();
    }
  });

  it("when every derivation fails, a login gets a PasswordHashError (a 500 for the caller), the process lives, and nothing is leaked", async () => {
    const watcher = watch();
    try {
      const hasher = createPasswordHasher({
        cost: CHEAP,
        derive: async () => Promise.reject(new Error("always fails")),
      });
      const pw = password();
      const unknown = await hasher.check(pw, null).catch((e: unknown) => e);
      expect(unknown).toBeInstanceOf(PasswordHashError);
      expect(String(unknown) + (unknown as Error).stack).not.toContain(pw);
      await flush();
      expect(watcher.unhandled).toEqual([]);
      expect(watcher.uncaught).toEqual([]);
    } finally {
      watcher.stop();
    }
  });

  it("one failed dummy is NOT permanent: the next unknown-account login makes a new one and succeeds, and the failure leaks nothing", async () => {
    const watcher = watch();
    try {
      const { derive, calls } = failingFirst(1);
      const hasher = createPasswordHasher({ cost: CHEAP, derive });
      await flush();
      expect(calls()).toBe(1); // the dummy at start, which failed
      expect(watcher.unhandled).toEqual([]);

      // The first use sees the failure, makes ONE new dummy, then derives for the request: three derivations in all.
      expect(await hasher.check(password(), null)).toEqual({ ok: false, needsRehash: false });
      expect(calls()).toBe(3);
      // The new dummy is kept: the next unknown-account login is one derivation again, like any other.
      expect(await hasher.check(password(), null)).toEqual({ ok: false, needsRehash: false });
      expect(calls()).toBe(4);
      expect(watcher.unhandled).toEqual([]);
    } finally {
      watcher.stop();
    }
  });

  it("callers that arrive together after the failure share ONE new attempt (a burst does not make a burst of dummies)", async () => {
    const { derive, calls } = failingFirst(1);
    const hasher = createPasswordHasher({ cost: CHEAP, derive });
    await flush();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => hasher.check(password(), null)),
    );
    expect(results.every((r) => r.ok === false)).toBe(true);
    expect(calls()).toBe(1 + 1 + 5); // the failed dummy, ONE retry, and one derivation per request
  });

  it("an existing account does not depend on the dummy at all: hashing and verifying work while the first dummy has failed", async () => {
    const { derive } = failingFirst(1);
    const hasher = createPasswordHasher({ cost: CHEAP, derive });
    const pw = password();
    const stored = await hasher.hash(pw);
    expect(await hasher.check(pw, stored)).toEqual({ ok: true, needsRehash: false });
    expect(await hasher.check(`${pw}!`, stored)).toEqual({ ok: false, needsRehash: false });
  });
});

describe("crypto.argon2 emits no process warning (Node 24.22.0)", () => {
  it("control: the watcher DOES see a warning when one is emitted (so a silent result means something)", async () => {
    const watcher = watch();
    try {
      process.emitWarning("a warning made by the test itself", { code: "TEST_CONTROL_WARNING" });
      await flush();
      expect(watcher.warnings).toHaveLength(1);
      expect(watcher.warnings[0]).toContain("a warning made by the test itself");
    } finally {
      watcher.stop();
    }
  });

  it("making a hasher, hashing, and checking a known, a wrong and an unknown account with the REAL derivation emit no warning", async () => {
    const watcher = watch();
    try {
      const hasher = createPasswordHasher(); // the real derivation and the real parameters
      const pw = password();
      const stored = await hasher.hash(pw);
      await hasher.check(pw, stored);
      await hasher.check(`${pw}!`, stored);
      await hasher.check(pw, null);
      await flush();
      expect(watcher.warnings).toEqual([]);
    } finally {
      watcher.stop();
    }
  }, 30_000);

  it("a FRESH Node process that uses crypto.argon2 and crypto.argon2Sync for the first time prints nothing and emits no warning", () => {
    // Node emits an experimental or deprecation warning only ONCE per process, on first use. This test file's own process may have
    // used argon2 already (the package makes a dummy hash on import), so the first-use case is checked in a new process.
    const script = `
      const seen = [];
      process.on("warning", (w) => seen.push(w.name + ": " + w.message));
      const crypto = require("node:crypto");
      const options = { message: Buffer.from("x"), nonce: Buffer.alloc(16, 1), parallelism: 1, tagLength: 32, memory: 19456, passes: 2 };
      crypto.argon2Sync("argon2id", options);
      crypto.argon2("argon2id", options, (error) => {
        setImmediate(() => setImmediate(() => {
          process.stdout.write(JSON.stringify({ error: error === null ? null : "failed", seen }));
        }));
      });
    `;
    const run = spawnSync(process.execPath, ["--trace-warnings", "-e", script], {
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({ error: null, seen: [] });
  }, 30_000);
});
