// Test support: runs something that must be refused and says why.

export interface Failure {
  /** The PostgreSQL error code (SQLSTATE), read from the innermost cause: Drizzle wraps the driver's error. */
  code: string | undefined;
  message: string;
}

/** Runs something that should be refused and returns why. Fails if it succeeded. */
export async function refused(run: () => PromiseLike<unknown>): Promise<Failure> {
  try {
    await run();
  } catch (error) {
    let current = error as { cause?: unknown; code?: string; message?: string };
    while (current?.cause) current = current.cause as typeof current;
    return { code: current?.code, message: String(current?.message) };
  }
  throw new Error("This was expected to be refused, and it succeeded.");
}

/** PostgreSQL's code for "permission denied" and "must be owner". */
export const PERMISSION_DENIED = "42501";
