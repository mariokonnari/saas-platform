import { EXIT_FAILURE } from "@saas/core";

// Startup steps that can fail before the API listens (auth stop 3a). `main.ts` is wiring with no test of its own, so the decision
// lives here, where a test can drive it with fakes.

export interface WarmUpOptions {
  /** `warmUpPasswords` from @saas/core: makes the dummy hash for unknown accounts. */
  warmUp: () => Promise<void>;
  log: { fatal(fields: object, message: string): void };
  exit: (code: number) => void;
}

/**
 * Awaits the password warm-up. If the machine cannot derive a hash (no memory, no thread), every login would fail, so the API
 * REFUSES TO START: it logs the error (a PasswordHashError, which has a fixed message and no cause) and exits with the runtime
 * failure code, so a supervisor sees a crash and not a healthy process that cannot log anyone in. Returns whether it succeeded
 * (only a test, whose `exit` returns, ever sees `false`).
 */
export async function warmUpOrExit({ warmUp, log, exit }: WarmUpOptions): Promise<boolean> {
  try {
    await warmUp();
    return true;
  } catch (error) {
    log.fatal({ err: error }, "password hashing could not be prepared");
    exit(EXIT_FAILURE);
    return false;
  }
}
