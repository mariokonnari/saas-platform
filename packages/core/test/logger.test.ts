import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createLogger, withCorrelation, type LogLevel } from "../src/index.js";

// The REAL logger (pino, the core's options), writing to a captured stream (jobs-and-email sub-step 4; ADR 0005 rule 3,
// notes N29 and N162). A sentinel is a value the test uses only to prove that the output never contains it; it is
// generated at run time, never written as a literal (CLAUDE.md rule 15). Every protection has a control that shows the
// same check can fail, and the limit of redaction (a secret inside a message string) is shown, not hidden.

const sentinel = (label = "s") => `${label}-${randomBytes(12).toString("hex")}`;

function capture(level: LogLevel = "info") {
  const lines: string[] = [];
  const log = createLogger({
    service: "test",
    level,
    stream: { write: (line: string) => void lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return {
    log,
    lines,
    raw: () => lines.join(""),
    parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** Every key the redaction knows: the header names, the secrets, the parts of an email and the SMTP settings. */
const SENSITIVE_KEYS = [
  "password",
  "userPassword",
  "token",
  "resetToken",
  "refresh_token",
  "secret",
  "client_secret",
  "authorization",
  "cookie",
  "set-cookie",
  "to",
  "cc",
  "bcc",
  "email",
  "userEmail",
  "html",
  "text",
  "body",
  "subject",
  "link",
  "resetLink",
  "url",
  "callbackUrl",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "smtpHost",
  "smtp_user",
];

describe("every redaction key: a run-time sentinel never reaches the output of the real logger", () => {
  it.each(SENSITIVE_KEYS)(
    "%s: in a field, nested, in an array, on an error, on its cause, and in a child logger's bindings",
    (key) => {
      const { log, raw, parsed } = capture();
      const s = sentinel();

      log.info({ [key]: s }, "a field");
      log.info({ outer: { inner: { [key]: s } } }, "a nested field");
      log.info({ list: [{ [key]: s }, [{ [key]: s }]] }, "an array");
      log.error({ err: Object.assign(new Error("failed"), { [key]: s }) }, "an error");
      log.error(
        { err: new Error("outer", { cause: Object.assign(new Error("inner"), { [key]: s }) }) },
        "an error cause",
      );
      log.child({ [key]: s }).info("a child");

      expect(raw()).not.toContain(s);
      expect(parsed()[0]![key]).toBe("[REDACTED]");
      expect(parsed()).toHaveLength(6);
    },
  );

  it("control: a key that is not sensitive IS written, so the check above can fail", () => {
    const { log, raw } = capture();
    const s = sentinel();
    log.info({ note: s, outer: { jobId: s } }, "visible");
    log.child({ requestId: s }).info("visible child");
    expect(raw().split(s).length - 1).toBe(3);
  });

  it("does not redact a word that only contains a sensitive one: total, context, textureId, authorized", () => {
    const { log, parsed } = capture();
    log.info({ total: 1, context: "c", textureId: "t", authorized: true, location: "l" }, "kept");
    expect(parsed()[0]).toMatchObject({
      total: 1,
      context: "c",
      textureId: "t",
      authorized: true,
      location: "l",
    });
  });
});

describe("the limit of redaction, shown (note N29): it is by key name, so a secret inside a string is not caught", () => {
  it("DOCUMENTED LIMIT: a sentinel in the message, and in an Error's own message, IS written", () => {
    const { log, raw } = capture();
    const inMessage = sentinel("message");
    const inError = sentinel("error-message");
    // Built in a variable on purpose: the lint rule server:static-log-messages refuses a template literal or a
    // concatenation at the call, and a message built elsewhere is the shape it cannot see (note N162).
    const built = ["something with", inMessage, "in it"].join(" ");
    log.info(built);
    log.error({ err: new Error(`failed for ${inError}`) }, "failed");
    expect(raw()).toContain(inMessage);
    expect(raw()).toContain(inError);
  });

  it("DOCUMENTED LIMIT: a sentinel under an innocuous key is written too", () => {
    const { log, raw } = capture();
    const s = sentinel();
    log.info({ detail: `the token is ${s}` }, "innocuous");
    expect(raw()).toContain(s);
  });
});

describe("the shape of a line", () => {
  it("is one JSON object per line with a numeric level, a time, the service and a message", () => {
    const { log, lines } = capture();
    log.warn({ jobId: "j-1" }, "slow job");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      jobId: "j-1",
      level: 40,
      time: 1_700_000_000_000,
      service: "test",
      msg: "slow job",
    });
  });

  it("drops lines below the configured level and everything at silent", () => {
    const info = capture("info");
    info.log.debug({}, "hidden");
    info.log.info({}, "shown");
    expect(info.parsed().map((line) => line["msg"])).toEqual(["shown"]);
    const silent = capture("silent");
    silent.log.fatal({}, "even this");
    expect(silent.lines).toEqual([]);
  });

  it("a field cannot overwrite the level, the time, the message or the service, and cannot add a second key of that name", () => {
    const { log, lines, parsed } = capture();
    log.info(
      { level: 99, time: 1, msg: "spoofed", service: "other", pid: 0, hostname: "x" },
      "real",
    );
    expect(parsed()[0]).toMatchObject({
      level: 30,
      time: 1_700_000_000_000,
      msg: "real",
      service: "test",
    });
    // One key of each name on the raw line (a parser that keeps the last duplicate would be fooled by a second).
    for (const name of ["level", "time", "msg", "service", "pid", "hostname"]) {
      expect(lines[0]!.split(`"${name}":`).length - 1, name).toBe(1);
    }
  });

  it("serializes an error with its type, message and stack, and its other properties redacted", () => {
    const { log, parsed } = capture();
    log.error(
      { err: Object.assign(new TypeError("failed"), { token: sentinel(), code: "E_X" }) },
      "job failed",
    );
    const err = parsed()[0]!["err"] as Record<string, unknown>;
    expect(err).toMatchObject({
      type: "TypeError",
      message: "failed",
      code: "E_X",
      token: "[REDACTED]",
    });
    expect(err["stack"]).toEqual(expect.stringContaining("TypeError: failed"));
  });
});

describe("withCorrelation: every line of a request or a job carries its correlation id", () => {
  it("adds the id to each line of the child and not to the parent", () => {
    const { log, parsed } = capture();
    const id = "c0ffee00-0000-4000-8000-000000000001";
    const child = withCorrelation(log, id);
    child.info("one");
    child.error({ step: "x" }, "two");
    log.info("parent");
    const lines = parsed();
    expect(lines[0]).toMatchObject({ correlationId: id, msg: "one", service: "test" });
    expect(lines[1]).toMatchObject({ correlationId: id, msg: "two", step: "x" });
    expect(lines[2]!["correlationId"]).toBeUndefined();
  });
});

describe("a failing transport: the destination of the log breaks", () => {
  it("does not throw into the caller, reports the failure once per failed line, and says nothing from the line", () => {
    const s = sentinel();
    const failures: number[] = [];
    const log = createLogger({
      service: "test",
      level: "info",
      // A destination that fails the way some do: its error message contains the line it was given.
      stream: {
        write: (line: string) => {
          throw new Error(`cannot write: ${line}`);
        },
      },
      onWriteFailure: () => failures.push(1),
    });
    expect(() => log.info({ detail: s }, "kept going")).not.toThrow();
    expect(() => log.error({ detail: s }, "again")).not.toThrow();
    expect(failures).toHaveLength(2);
  });

  it("by default writes one fixed line to standard error, with nothing from the failed line", () => {
    const s = sentinel();
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const log = createLogger({
        service: "test",
        level: "info",
        stream: {
          write: (line: string) => {
            throw new Error(`cannot write: ${line}`);
          },
        },
      });
      log.info({ detail: s }, "a line");
    } finally {
      spy.mockRestore();
    }
    expect(written).toEqual(['{"level":50,"msg":"log write failed"}\n']);
    expect(written.join("")).not.toContain(s);
  });

  it("control: a destination that recovers is used again", () => {
    let failing = true;
    const lines: string[] = [];
    const log = createLogger({
      service: "test",
      level: "info",
      stream: {
        write: (line: string) => {
          if (failing) throw new Error("down");
          lines.push(line);
        },
      },
      onWriteFailure: () => undefined,
    });
    log.info("lost");
    failing = false;
    log.info("kept");
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(["kept"]);
  });
});

describe("a person's name, through the real logger (orgs-and-invites stop 2, N314)", () => {
  it("the four name keys never reach the output, at any depth, while name, queueName and jobName do", () => {
    const { log, raw, parsed } = capture();
    const names = {
      displayName: sentinel("dn"),
      fullName: sentinel("fn"),
      firstName: sentinel("first"),
      lastName: sentinel("last"),
    };
    const labels = {
      name: sentinel("label"),
      queueName: sentinel("queue"),
      jobName: sentinel("job"),
    };
    log.info(
      { ...names, ...labels, member: { profile: { ...names } }, invitees: [names] },
      "member listed",
    );
    const text = raw();
    for (const value of Object.values(names)) expect(text).not.toContain(value);
    for (const value of Object.values(labels)) expect(text).toContain(value);
    const line = parsed()[0]!;
    expect(line["displayName"]).toBe("[REDACTED]");
    expect(line["name"]).toBe(labels.name);
  });
});
