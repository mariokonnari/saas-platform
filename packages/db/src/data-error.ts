// The neutral error of the tenant repositories (audit foundation stop 4; the landing row of the frozen pending list:
// "a neutral error type replaces AuthDataError there"). It has the shape of AuthDataError, for the same reason: a
// failed statement's message carries the failing row and Drizzle's carries the statement's parameters (a project name,
// ids), so a failure leaves as the name of the operation and the SQLSTATE and nothing else: no message of the cause,
// no parameter, no cause object. No SQL here, so no exception from the in-package rules is needed.

export class DataError extends Error {
  override name = "DataError";
  /** Which function failed, for example `projects.create`. A constant of this package, never a value. */
  readonly operation: string;
  /** A PostgreSQL SQLSTATE, or `INVALID_INPUT` (refused before any statement), or `UNKNOWN`. */
  readonly code: string;

  constructor(operation: string, code: string) {
    super(`${operation} failed (${code})`);
    this.operation = operation;
    this.code = code;
  }
}

/** The SQLSTATE of an error from the driver, found through the causes Drizzle wraps it in. */
export function sqlState(error: unknown): string {
  let current = error as { cause?: unknown; code?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current.code === "string" && /^[0-9A-Z]{5}$/.test(current.code)) return current.code;
    current = current.cause as typeof current;
  }
  return "UNKNOWN";
}

/**
 * True when the error is a unique violation (23505) of exactly the named constraint, found through Drizzle's causes. A
 * constraint name is a constant of the schema, never a value, so reading it lets no value out. Any other unique index
 * is false here, so a refusal is mapped only for the one rule it names.
 */
export function isUniqueViolationOf(error: unknown, constraint: string): boolean {
  let current = error as
    { cause?: unknown; code?: unknown; constraint?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current.code === "23505") return current.constraint === constraint;
    current = current.cause as typeof current;
  }
  return false;
}

/** Runs one operation; any failure leaves as a DataError that holds no value. A DataError from inside passes through. */
export async function dataGuarded<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError(operation, sqlState(error));
  }
}
