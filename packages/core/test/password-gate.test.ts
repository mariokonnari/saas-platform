import { describe, expect, it } from "vitest";
import { PasswordBusyError } from "../src/password/errors.js";
import { createGate } from "../src/password/gate.js";
import { createPasswordHasher, type Argon2Derive } from "../src/password/hasher.js";

// The concurrency gate (auth step, stop 2), tested DETERMINISTICALLY: the timer is a manual scheduler that a test fires by
// hand, and every task is a promise the test settles itself. There is no real timer, no sleep and no elapsed-time assertion.

interface Manual {
  schedule: (fn: () => void, ms: number) => () => void;
  pending: Array<{ fn: () => void; ms: number; cancelled: boolean }>;
}
function manualScheduler(): Manual {
  const pending: Manual["pending"] = [];
  return {
    pending,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      pending.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
}

/** A task that stays running until the test lets it finish, and records when it started. */
function controllable<T = string>(label: T, log: string[]) {
  let finish!: (value: T) => void;
  let fail!: (error: Error) => void;
  const done = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return {
    task: () => (log.push(`start ${String(label)}`), done),
    finish: () => finish(label),
    fail: (e: Error) => fail(e),
  };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve)); // lets queued promise callbacks run; not a delay

describe("the gate: at most `limit` run at once, the rest wait in order", () => {
  it("runs `limit` tasks at once, queues the next, and starts it the moment a slot is released (first in, first out)", async () => {
    const scheduler = manualScheduler();
    const gate = createGate({
      limit: 2,
      maxQueued: 10,
      waitMs: 1000,
      schedule: scheduler.schedule,
    });
    const log: string[] = [];
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => controllable(x, log));
    const results = [gate.run(a!.task), gate.run(b!.task), gate.run(c!.task), gate.run(d!.task)];
    await settle();
    expect(log).toEqual(["start a", "start b"]); // two run, two wait
    expect(gate.active).toBe(2);
    expect(gate.queued).toBe(2);

    a!.finish();
    await settle();
    expect(log).toEqual(["start a", "start b", "start c"]); // c first: FIFO
    expect(gate.active).toBe(2);
    expect(gate.queued).toBe(1);

    b!.finish();
    await settle();
    expect(log).toEqual(["start a", "start b", "start c", "start d"]);
    c!.finish();
    d!.finish();
    expect(await Promise.all(results)).toEqual(["a", "b", "c", "d"]);
    expect(gate.active).toBe(0);
    expect(gate.queued).toBe(0);
  });

  it("the number running never exceeds the limit, however many are started", async () => {
    const gate = createGate({
      limit: 3,
      maxQueued: 100,
      waitMs: 1000,
      schedule: manualScheduler().schedule,
    });
    let running = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const task = () =>
      new Promise<void>((resolve) => {
        running += 1;
        peak = Math.max(peak, running);
        releases.push(() => {
          running -= 1;
          resolve();
        });
      });
    const all = Array.from({ length: 20 }, () => gate.run(task));
    for (let i = 0; i < 20; i++) {
      await settle();
      expect(running).toBeLessThanOrEqual(3);
      releases.shift()?.();
    }
    await Promise.all(all);
    expect(peak).toBe(3);
  });

  it("a slot is released when the task REJECTS, so a failing hash cannot leak a slot", async () => {
    const gate = createGate({
      limit: 1,
      maxQueued: 5,
      waitMs: 1000,
      schedule: manualScheduler().schedule,
    });
    const log: string[] = [];
    const failing = controllable("x", log);
    const next = controllable("y", log);
    const first = gate.run(failing.task);
    const second = gate.run(next.task);
    const firstOutcome = first.catch((e: Error) => e.message);
    await settle();
    expect(log).toEqual(["start x"]);
    failing.fail(new Error("boom"));
    expect(await firstOutcome).toBe("boom");
    await settle();
    expect(log).toEqual(["start x", "start y"]); // the waiting task started
    next.finish();
    expect(await second).toBe("y");
    expect(gate.active).toBe(0);
  });
});

describe("what happens when the gate is FULL: wait up to a bound, then fail with PasswordBusyError", () => {
  it("beyond the queue bound the request fails AT ONCE with queue_full, and does not wait", async () => {
    const scheduler = manualScheduler();
    const gate = createGate({ limit: 1, maxQueued: 1, waitMs: 1000, schedule: scheduler.schedule });
    const log: string[] = [];
    const running = controllable("running", log);
    const waiting = controllable("waiting", log);
    const refused = controllable("refused", log);
    const first = gate.run(running.task);
    const second = gate.run(waiting.task); // fills the queue
    const error = await gate.run(refused.task).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordBusyError);
    expect((error as PasswordBusyError).reason).toBe("queue_full");
    expect((error as PasswordBusyError).code).toBe("PASSWORD_BUSY");
    expect(log).toEqual(["start running"]); // the refused task never started
    expect(scheduler.pending).toHaveLength(1); // only the waiting request armed a timer
    running.finish();
    await settle();
    waiting.finish();
    expect(await Promise.all([first, second])).toEqual(["running", "waiting"]);
  });

  it("a request that waits past the bound fails with wait_timeout, leaves the queue, and the slot is not leaked", async () => {
    const scheduler = manualScheduler();
    const gate = createGate({ limit: 1, maxQueued: 5, waitMs: 2000, schedule: scheduler.schedule });
    const log: string[] = [];
    const running = controllable("running", log);
    const late = controllable("late", log);
    const after = controllable("after", log);
    const first = gate.run(running.task);
    const waiting = gate.run(late.task).catch((e: unknown) => e);
    await settle();
    expect(scheduler.pending).toHaveLength(1);
    expect(scheduler.pending[0]!.ms).toBe(2000); // the bound that was asked for
    expect(gate.queued).toBe(1);

    scheduler.pending[0]!.fn(); // the wait bound passes (fired by hand)
    const error = await waiting;
    expect(error).toBeInstanceOf(PasswordBusyError);
    expect((error as PasswordBusyError).reason).toBe("wait_timeout");
    expect(gate.queued).toBe(0);
    expect(log).toEqual(["start running"]); // the timed-out task never started, now or later

    running.finish();
    await first;
    expect(gate.active).toBe(0); // no slot leaked by the timeout
    const next = gate.run(after.task);
    await settle();
    expect(log).toEqual(["start running", "start after"]); // a new request gets the free slot at once
    after.finish();
    expect(await next).toBe("after");
  });

  it("a task that STARTED before its timer fired is not failed by it, and its timer was cancelled", async () => {
    const scheduler = manualScheduler();
    const gate = createGate({ limit: 1, maxQueued: 5, waitMs: 1000, schedule: scheduler.schedule });
    const log: string[] = [];
    const running = controllable("running", log);
    const waiting = controllable("waiting", log);
    const first = gate.run(running.task);
    const second = gate.run(waiting.task);
    await settle();
    running.finish();
    await first;
    await settle();
    expect(log).toEqual(["start running", "start waiting"]);
    expect(scheduler.pending[0]!.cancelled).toBe(true); // cancelled when the slot came
    scheduler.pending[0]!.fn(); // even if it fires late, it does nothing
    waiting.finish();
    expect(await second).toBe("waiting");
  });

  it("maxQueued 0 means: no waiting at all, a full gate fails at once", async () => {
    const gate = createGate({
      limit: 1,
      maxQueued: 0,
      waitMs: 1000,
      schedule: manualScheduler().schedule,
    });
    const log: string[] = [];
    const running = controllable("running", log);
    const first = gate.run(running.task);
    await expect(gate.run(controllable("x", log).task)).rejects.toMatchObject({
      reason: "queue_full",
    });
    running.finish();
    await first;
  });

  it("an invalid gate is refused when it is made", () => {
    expect(() => createGate({ limit: 0, maxQueued: 1, waitMs: 1 })).toThrow(RangeError);
    expect(() => createGate({ limit: 1.5, maxQueued: 1, waitMs: 1 })).toThrow(RangeError);
    expect(() => createGate({ limit: 1, maxQueued: -1, waitMs: 1 })).toThrow(RangeError);
  });
});

describe("the hasher with a FULL gate: a distinct error the API can turn into 503, never 'wrong password'", () => {
  it("check rejects with PasswordBusyError when the gate is full, and the same call succeeds once a slot is free", async () => {
    const gate = createGate({
      limit: 1,
      maxQueued: 0,
      waitMs: 1000,
      schedule: manualScheduler().schedule,
    });
    let release!: () => void;
    const holder = gate.run(() => new Promise<void>((resolve) => (release = resolve))); // takes the only slot
    const derive: Argon2Derive = async (message, _nonce, cost) =>
      Buffer.alloc(cost.tagBytes, message.length);
    const hasher = createPasswordHasher({
      cost: { memoryKiB: 64, passes: 1, parallelism: 1 },
      derive,
      gate,
    });
    expect(gate.active).toBe(1);

    // The hasher's own one-time dummy derivation is NOT gated, so a full gate at start does not break the unknown-account path later.
    const error = await hasher.check("some-long-password-1", null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordBusyError);
    expect((error as PasswordBusyError).reason).toBe("queue_full");
    const existing = await hasher
      .check(
        "some-long-password-1",
        "$argon2id$v=19$m=64,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
      )
      .catch((e: unknown) => e);
    expect(existing).toBeInstanceOf(PasswordBusyError); // an existing account is refused the same way

    release();
    await holder;
    // the control: the slot is free, and the same calls now return normal results
    await expect(hasher.check("some-long-password-1", null)).resolves.toEqual({
      ok: false,
      needsRehash: false,
    });
    await expect(
      hasher.check(
        "some-long-password-1",
        "$argon2id$v=19$m=64,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
      ),
    ).resolves.toMatchObject({ ok: false });
  });
});
