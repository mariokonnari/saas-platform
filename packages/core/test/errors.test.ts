import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLogger, databaseErrorHandler, describeError } from "../src/index.js";

// The onError of createDatabase, wired to the logger (jobs-and-email sub-step 4): it logs the error's CLASS and CODE and
// never the connection string, through the REAL logger. The connection string here is built at run time (rule 15).

const sentinel = (label: string) => `${label}-${randomBytes(12).toString("hex")}`;

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: "test",
    level: "info",
    stream: { write: (line: string) => void lines.push(line) },
  });
  return {
    log,
    raw: () => lines.join(""),
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

/** An error as a database driver makes one: a class, a code, and a message and properties that name the server. */
function driverError(connectionString: string): Error {
  class ConnectionError extends Error {
    code = "ECONNREFUSED";
    connectionString = connectionString;
    dsn = connectionString;
  }
  return new ConnectionError(`connect failed for ${connectionString}`, {
    cause: new Error(`inner: ${connectionString}`),
  });
}

describe("describeError: the class and the code, nothing else", () => {
  it("reports the class name and a string or numeric code", () => {
    expect(describeError(driverError("x"))).toEqual({
      errorClass: "ConnectionError",
      errorCode: "ECONNREFUSED",
    });
    expect(describeError(Object.assign(new RangeError("r"), { code: 57014 }))).toEqual({
      errorClass: "RangeError",
      errorCode: "57014",
    });
  });

  it("reports no code when there is none, and a class for a value that is not an object", () => {
    expect(describeError(new Error("plain"))).toEqual({ errorClass: "Error" });
    expect(describeError("a string")).toEqual({ errorClass: "string" });
    expect(describeError(null)).toEqual({ errorClass: "object" });
    expect(describeError(Object.create(null))).toEqual({ errorClass: "Object" });
  });

  it("never returns the message", () => {
    const s = sentinel("message");
    expect(JSON.stringify(describeError(new Error(s)))).not.toContain(s);
  });
});

describe("databaseErrorHandler: the onError path logs the error class and code and never the connection string", () => {
  it("writes one error line with the class and the code", () => {
    const { log, parsed } = capture();
    databaseErrorHandler(log)(driverError(sentinel("url")));
    expect(parsed()).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: 50,
      msg: "database connection error",
      errorClass: "ConnectionError",
      errorCode: "ECONNREFUSED",
      service: "test",
    });
  });

  it("never writes the connection string, from the message, a property or the cause", () => {
    const { log, raw } = capture();
    const url = `postgres://saas_runtime:${sentinel("pw")}@db.internal:5432/app`;
    databaseErrorHandler(log)(driverError(url));
    expect(raw()).not.toContain(url);
    expect(raw()).not.toContain("saas_runtime");
    expect(raw()).not.toContain("db.internal");
  });

  it("control: logging the error object itself WOULD write the message with the string (so the helper is what protects)", () => {
    const { log, raw } = capture();
    const url = `postgres://u:${sentinel("pw")}@db.internal/app`;
    log.error({ err: driverError(url) }, "the unsafe way");
    expect(raw()).toContain(url);
  });
});
