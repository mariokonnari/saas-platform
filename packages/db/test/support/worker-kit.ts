import type { QueueRegistry } from "@saas/shared";
import type { JobHandlers, JobInput, JobLog, JobLogFields } from "../../src/index.js";

// Helpers of the worker tests (jobs-and-email sub-step 5a): a log that records every line, handlers that a test steers
// one queue at a time, and a polling wait. Nothing here sleeps to wait for a TIME to pass: the clock tests move a
// TestClock, and the real-time tests wait for a state of the database.

export interface RecordedLine {
  level: "info" | "warn" | "error";
  fields: JobLogFields;
  message: string;
}

export function recordingLog() {
  const lines: RecordedLine[] = [];
  const at =
    (level: RecordedLine["level"]) =>
    (fields: JobLogFields, message: string): void => {
      lines.push({ level, fields, message });
    };
  const log: JobLog = { info: at("info"), warn: at("warn"), error: at("error") };
  return {
    log,
    lines,
    /** Everything that was logged, as one string: what a leak check searches. */
    text: () => JSON.stringify(lines),
    byMessage: (message: string) => lines.filter((line) => line.message === message),
  };
}

/** The context is the system one ({ unscoped }) or the tenant one ({ organizationId, scoped }), by the queue (stop 4a). */
export type Behavior = (job: JobInput<never>, context: never) => Promise<void>;

/** One handler per queue of the registry, each calling the behavior the test set for it (a no-op by default). */
export function handlersFor<R extends QueueRegistry>(registry: R) {
  const behaviors: Record<string, Behavior | undefined> = {};
  const handlers = Object.fromEntries(
    Object.keys(registry).map((name) => [
      name,
      (job: JobInput<never>, context: never) =>
        (behaviors[name] ?? (async () => undefined))(job, context),
    ]),
  ) as unknown as JobHandlers<R>;
  return { handlers, behaviors };
}

export async function waitFor(
  check: () => Promise<boolean> | boolean,
  what: string,
  ms = 20_000,
): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A promise that a test resolves from outside: a handler waits on it to hold a job in flight. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}
