// What the auth repositories (stop 1b, ADR 0013) share: the checks on what they are given, and the one kind of error they
// throw. No SQL here, so no exception from the in-package rules is needed.
//
// Why a repository of this kind checks its input BEFORE it runs a statement. A session or token hash, a CSRF token and
// a password hash are secrets or the next thing to one. When PostgreSQL refuses a row it writes the failing row into the
// error (`Failing row contains (...)`, `Key (id_hash)=(...) already exists`), and Drizzle writes the statement and its
// parameters into the message of the error it wraps. Either would carry a value into a log or a response. So:
//   * a value that cannot be right (a hash that is not 32 bytes, a CSRF token that is not 43 base64url characters)
//     is refused here with a fixed message, or, for a LOOKUP, is "nothing", the same answer as an unknown value;
//   * whatever still fails in the database is caught and rethrown as an AuthDataError that carries the name of the
//     operation and the SQLSTATE and nothing else: not the message, not the parameters, not the cause.

/** The size of a SHA-256 digest, which the database CHECKs hold the stored hashes to. */
export const DIGEST_BYTES = 32;

const CSRF_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The longest lifetime or window these functions accept, in seconds (ten years): a typo of a unit is refused, not stored. */
export const MAX_SECONDS = 10 * 365 * 24 * 3600;

export class AuthDataError extends Error {
  override name = "AuthDataError";
  /** Which function failed, for example `sessions.create`. A constant of this package, never a value. */
  readonly operation: string;
  /** A PostgreSQL SQLSTATE, or `INVALID_INPUT` (refused before any statement), or `NO_SUCH_USER`, or `UNKNOWN`. */
  readonly code: string;

  constructor(operation: string, code: string) {
    super(`${operation} failed (${code})`);
    this.operation = operation;
    this.code = code;
  }
}

/** The SQLSTATE of an error from the driver, found through the causes Drizzle wraps it in. */
function sqlState(error: unknown): string {
  let current = error as { cause?: unknown; code?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current.code === "string" && /^[0-9A-Z]{5}$/.test(current.code)) return current.code;
    current = current.cause as typeof current;
  }
  return "UNKNOWN";
}

/** Runs one operation; any failure leaves as an AuthDataError that holds no value (see the top of this file). */
export async function guarded<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AuthDataError) throw error;
    throw new AuthDataError(operation, sqlState(error));
  }
}

/** A digest as a Buffer, or null when it is not exactly 32 bytes (a lookup of such a value finds nothing). */
export function asDigest(value: unknown): Buffer | null {
  return value instanceof Uint8Array && value.length === DIGEST_BYTES ? Buffer.from(value) : null;
}

/** A digest that a WRITE or a REVOCATION needs: doing nothing silently would be wrong, so it is refused. */
export function requireDigest(operation: string, value: unknown): Buffer {
  const digest = asDigest(value);
  if (digest === null) throw new AuthDataError(operation, "INVALID_INPUT");
  return digest;
}

export function requireCsrfToken(operation: string, value: unknown): string {
  if (typeof value !== "string" || !CSRF_TOKEN.test(value)) {
    throw new AuthDataError(operation, "INVALID_INPUT");
  }
  return value;
}

/** The largest batch one cleanup statement may delete (auth stop 6): a bound on the locks one short transaction holds. */
export const MAX_CLEANUP_BATCH = 10_000;

/** A batch size from 1 to `MAX_CLEANUP_BATCH`. An unbounded or a zero batch is refused, never read as "all". */
export function requireBatch(operation: string, value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_CLEANUP_BATCH
  ) {
    throw new AuthDataError(operation, "INVALID_INPUT");
  }
  return value;
}

/** A whole number of seconds from 1 to `max`. NaN, a fraction, zero, a negative and a unit mistake are refused. */
export function requireSeconds(operation: string, value: unknown, max = MAX_SECONDS): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new AuthDataError(operation, "INVALID_INPUT");
  }
  return value;
}
