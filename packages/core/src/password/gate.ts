import { PasswordBusyError } from "./errors.js";

// A small concurrency gate with a bounded queue and a bounded wait (auth step, stop 2). Each hash holds real memory and a thread
// of the shared libuv pool, so only `limit` run at once. What happens when the gate is FULL is decided here, once:
//   * a request that finds a free slot runs at once;
//   * a request that finds none WAITS in a first-in-first-out queue, up to `maxQueued` waiters and up to `waitMs` each;
//   * beyond either bound it FAILS with PasswordBusyError, which the API turns into 503 with Retry-After. It does not fail
//     "wrong password" (a lie about the person) and it does not queue without bound (a flood would hold memory for ever).
// The timer is INJECTED (`schedule`), so a test fires the wait bound by hand instead of waiting: no wall-clock in any test.

export interface GateOptions {
  limit: number;
  maxQueued: number;
  waitMs: number;
  /** Runs `fn` after `ms` and returns the function that cancels it. Defaults to setTimeout. A test passes a manual one. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface Gate {
  /** Runs `task` when a slot is free. The slot is released when the task settles, whichever way. */
  run<T>(task: () => Promise<T>): Promise<T>;
  readonly active: number;
  readonly queued: number;
}

interface Waiter {
  start: () => void;
  fail: (error: PasswordBusyError) => void;
  cancelTimer: () => void;
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export function createGate(options: GateOptions): Gate {
  const { limit, maxQueued, waitMs } = options;
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError("the gate limit must be a whole number of at least 1");
  if (!Number.isInteger(maxQueued) || maxQueued < 0)
    throw new RangeError("maxQueued must be a whole number, 0 or more");
  const schedule = options.schedule ?? defaultSchedule;
  let active = 0;
  const queue: Waiter[] = [];

  const release = (): void => {
    active -= 1;
    const next = queue.shift();
    if (next !== undefined) {
      next.cancelTimer();
      next.start();
    }
  };

  const execute = async <T>(task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } finally {
      release();
    }
  };

  return {
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    },
    run<T>(task: () => Promise<T>): Promise<T> {
      if (active < limit) {
        active += 1;
        return execute(task);
      }
      if (queue.length >= maxQueued) return Promise.reject(new PasswordBusyError("queue_full"));
      return new Promise<T>((resolve, reject) => {
        const waiter: Waiter = {
          start: () => {
            active += 1;
            execute(task).then(resolve, reject);
          },
          fail: reject,
          cancelTimer: () => undefined,
        };
        waiter.cancelTimer = schedule(() => {
          const index = queue.indexOf(waiter);
          if (index === -1) return; // it started in the meantime
          queue.splice(index, 1);
          waiter.fail(new PasswordBusyError("wait_timeout"));
        }, waitMs);
        queue.push(waiter);
      });
    },
  };
}
