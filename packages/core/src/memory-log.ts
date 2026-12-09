// The memory of a server process, written to its log (going-public stop 4, the owner's Q3 = B, note N444). Render's free instance has
// 512 MB and no shell (N430), so the size of each process can only be read from what the process says about itself: one line when it
// starts, then one every minute while it runs.
//
// The timer is unref'd: it never keeps the process alive and never delays a shutdown (the shutdown exits through process.exit, and an
// idle process with only this timer left ends as if it were not there). A test runs it in a child process to show that.
//
// How to read the figures: `rssMiB` is the process's resident memory, which counts the pages it shares with the other processes of the
// container (the Node binary, the libraries) once PER PROCESS, so the sum over the processes is an upper bound; what the 512 MB limit
// counts is the container's total (Render's Metrics). `heapUsedMiB` is the JavaScript heap in use, `externalMiB` the memory of buffers
// and native objects outside it.

/** One minute between lines: enough to see a login burst's effect, and about 1,440 lines a day per process while awake. */
export const MEMORY_LOG_INTERVAL_MS = 60_000;

/** The one message of every line, so the lines can be found in the host's log. */
export const MEMORY_LOG_MESSAGE = "memory";

/** The part of a logger this needs: pino's `info(fields, message)`. */
export interface MemoryLog {
  info(fields: Record<string, unknown>, message: string): void;
}

export interface MemoryLogOptions {
  log: MemoryLog;
  intervalMs?: number;
  /** The reading, injected so a test can fix the numbers. Node's own `process.memoryUsage` by default. */
  read?: () => Pick<NodeJS.MemoryUsage, "rss" | "heapUsed" | "external">;
}

const MIB = 1024 * 1024;
/** Mebibytes with one decimal: the precision a 512 MB limit needs, and short lines. */
const mib = (bytes: number) => Math.round((bytes / MIB) * 10) / 10;

/**
 * Logs the process's memory now and every `intervalMs` after. Returns a function that stops the timer. The timer is unref'd, so it
 * never keeps the process alive. A reading that throws is skipped: a log line must never take a process down.
 */
export function startMemoryLog({
  log,
  intervalMs = MEMORY_LOG_INTERVAL_MS,
  read = () => process.memoryUsage(),
}: MemoryLogOptions): () => void {
  const write = () => {
    try {
      const usage = read();
      log.info(
        {
          rssMiB: mib(usage.rss),
          heapUsedMiB: mib(usage.heapUsed),
          externalMiB: mib(usage.external),
        },
        MEMORY_LOG_MESSAGE,
      );
    } catch {
      // Nothing to do: the next tick tries again.
    }
  };
  write();
  const timer = setInterval(write, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
