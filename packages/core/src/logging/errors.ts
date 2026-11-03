import type { Logger } from "./logger.js";

// What may be logged about an error from outside the process (a database, later a mail server): its CLASS and its CODE,
// never its message. A driver's message can carry a host, a user or a fragment of a connection string, and redaction
// is by key name, so a string inside a message cannot be scrubbed afterwards (note N29). The class and the code say what
// happened (`ECONNREFUSED`, `57P01`) and are enough to act on.

export interface ErrorSummary {
  errorClass: string;
  errorCode?: string;
}

export function describeError(error: unknown): ErrorSummary {
  if (typeof error !== "object" || error === null) return { errorClass: typeof error };
  const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const code = (error as { code?: unknown }).code;
  return {
    errorClass: typeof name === "string" && name !== "" ? name : "Object",
    ...(typeof code === "string" || typeof code === "number" ? { errorCode: String(code) } : {}),
  };
}

/**
 * The `onError` of `createDatabase`, which is required (jobs-and-email sub-step 2): errors of idle connections and of the
 * job sender go to the log as a class and a code. It never logs the error object, so a connection string cannot reach it.
 */
export function databaseErrorHandler(log: Pick<Logger, "error">): (error: Error) => void {
  return (error) => {
    log.error(describeError(error), "database connection error");
  };
}
