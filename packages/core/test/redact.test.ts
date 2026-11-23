import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REDACTED, redactSensitive, withoutQuery } from "../src/logging/redact.js";

// Generated on every run (CLAUDE.md rule 15, note N225): no source file holds a value that looks like a credential.
const DEEP_PASSWORD = randomBytes(12).toString("hex");

describe("ADR 0007: withoutQuery", () => {
  it.each([
    ["/health", "/health"],
    ["/health?token=abc", "/health?[query omitted]"],
    ["/reset?token=abc&x=1", "/reset?[query omitted]"],
    ["/a/b?", "/a/b?[query omitted]"],
    ["/path#fragment", "/path#fragment"],
  ])("%s becomes %s", (before, after) => {
    expect(withoutQuery(before)).toBe(after);
  });
});

describe("ADR 0007: redactSensitive", () => {
  it.each([
    "password",
    "userPassword",
    "PASSWORD",
    "token",
    "accessToken",
    "refresh_token",
    "API_TOKEN",
    "secret",
    "client_secret",
    "authorization",
    "Authorization",
    "proxy-authorization",
    "cookie",
    "Cookie",
    "set-cookie",
    "Set-Cookie",
    // The parts of an email and the SMTP settings (jobs-and-email sub-step 4): an address is personal data, a link carries
    // a token, and the SMTP credentials are secrets.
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
    "smtp_host",
    "smtpUser",
    // The session and the CSRF value (auth stop 3a, note N206): credentials by what they are, not by a word they contain.
    "csrf",
    "CSRF",
    "csrfSecret",
    "x-csrf-token",
    "_csrf",
    "session",
    "Session",
    "sessionId",
    "session_id",
    "userSession",
    "x-session",
    "sessions",
    "sid",
    "SID",
    "cookieSid",
    "cookie_sid",
    "sid-hash",
    // The key of the rate limiter (auth stop 4, note N218).
    "RATE_LIMIT_KEY_SECRET",
    "RATE_LIMIT_KEY",
    "rateLimitKey",
    "rate-limit-key",
  ])("redacts the key %s", (key) => {
    expect(redactSensitive({ [key]: "value" })).toEqual({ [key]: REDACTED });
  });

  it.each([
    "username",
    "status",
    "x-request-id",
    "cookies_enabled_count_of_users",
    "authorized",
    // A word that only CONTAINS one of the short words is not that word.
    "total",
    "context",
    "textureId",
    "location",
    "stomach",
    // `sid` and `session` are whole words, never substrings.
    "side",
    "sidebar",
    "inside",
    "residual",
    "considered",
    "sessionless",
    "obsessive",
  ])("leaves the key %s alone", (key) => {
    // "cookies_enabled_count_of_users" and "authorized" contain a header name but are not one.
    expect(redactSensitive({ [key]: "value" })).toEqual({ [key]: "value" });
  });

  it("does not change its input", () => {
    const input = { password: "pw", nested: { token: "t", keep: 1 } };
    const copy = structuredClone(input);
    redactSensitive(input);
    expect(input).toEqual(copy);
  });

  it("walks arrays and nested objects", () => {
    expect(redactSensitive({ list: [{ token: "t" }, [{ secret: "s" }]], keep: [1, 2] })).toEqual({
      list: [{ token: REDACTED }, [{ secret: REDACTED }]],
      keep: [1, 2],
    });
  });

  it("handles objects without a prototype, such as Node's header objects", () => {
    const headers = Object.assign(Object.create(null) as Record<string, string>, {
      authorization: "Bearer x",
      accept: "json",
    });
    expect(redactSensitive({ headers })).toEqual({
      headers: { authorization: REDACTED, accept: "json" },
    });
  });

  it("copies an Error's name, message, stack and cause, redacting its properties and its cause's", () => {
    const cause = Object.assign(new Error("inner"), { token: randomBytes(12).toString("hex") });
    const error = Object.assign(new Error("outer", { cause }), { password: "pw", code: "E_FAIL" });
    const out = redactSensitive({ err: error })["err"] as Record<string, unknown>;

    expect(out).toBeInstanceOf(Error);
    expect(out).toMatchObject({ message: "outer", code: "E_FAIL", password: REDACTED });
    expect(out["stack"]).toEqual(expect.stringContaining("Error: outer"));
    expect(out["cause"]).toMatchObject({ message: "inner", token: REDACTED });
  });

  it("marks a circular reference instead of looping", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    expect(redactSensitive({ loop })).toEqual({ loop: { self: "[Circular]" } });
  });

  it("does not call a shared, non-circular reference circular", () => {
    const shared = { a: 1 };
    expect(redactSensitive({ one: shared, two: shared })).toEqual({ one: { a: 1 }, two: { a: 1 } });
  });

  it("stops at a maximum depth instead of walking forever", () => {
    let deep: Record<string, unknown> = { password: DEEP_PASSWORD };
    for (let i = 0; i < 30; i += 1) deep = { next: deep };
    const out = JSON.stringify(redactSensitive({ deep }));
    expect(out).toContain("[Truncated]");
    expect(out).not.toContain(DEEP_PASSWORD);
  });

  it("leaves class instances to pino's serializers", () => {
    const when = new Date(0);
    class Thing {
      password = randomBytes(12).toString("hex");
    }
    const thing = new Thing();
    const out = redactSensitive({ when, thing });
    expect(out["when"]).toBe(when);
    expect(out["thing"]).toBe(thing);
  });
});

// A person's name (orgs-and-invites stop 2; the owner's decision N314 on note N313). The value is generated on every run, so the test
// proves the NAME never reaches the output (rule 15 is about credentials; the same habit costs nothing here).
describe("a person's name is redacted by its key, as whole words, at any depth (N314)", () => {
  const person = () => `person-${randomBytes(6).toString("hex")}`;
  const SPELLINGS: Record<string, string[]> = {
    displayName: [
      "displayName",
      "display_name",
      "DISPLAY_NAME",
      "display-name",
      "DisplayName",
      "displayname",
      "ownerDisplayName",
    ],
    fullName: [
      "fullName",
      "full_name",
      "FULL_NAME",
      "full-name",
      "FullName",
      "fullname",
      "inviteeFullName",
    ],
    firstName: [
      "firstName",
      "first_name",
      "FIRST_NAME",
      "first-name",
      "FirstName",
      "firstname",
      "memberFirstName",
    ],
    lastName: [
      "lastName",
      "last_name",
      "LAST_NAME",
      "last-name",
      "LastName",
      "lastname",
      "memberLastName",
    ],
  };

  it.each(Object.keys(SPELLINGS))(
    "%s, in every spelling, at the top, nested, in an array and inside an Error",
    (key) => {
      for (const spelling of SPELLINGS[key]!) {
        const value = person();
        const error = Object.assign(new Error("failed"), { [spelling]: value });
        const out = redactSensitive({
          [spelling]: value,
          member: { profile: { [spelling]: value } },
          list: [{ [spelling]: value }],
          err: error,
        });
        expect(JSON.stringify(out), spelling).not.toContain(value);
        expect(out[spelling], spelling).toBe(REDACTED);
        expect((out["member"] as { profile: Record<string, unknown> }).profile[spelling]).toBe(
          REDACTED,
        );
        expect((out["list"] as Record<string, unknown>[])[0]![spelling]).toBe(REDACTED);
        expect((out["err"] as Record<string, unknown>)[spelling]).toBe(REDACTED);
      }
    },
  );

  it.each([
    // The bare key and the labels the owner named (N314): a name of a queue, a job, a setting or an organization is not a person.
    "name",
    "Name",
    "queueName",
    "jobName",
    "settingName",
    "organizationName",
    "userName",
    "username",
    // A word that only CONTAINS one of the parts is another word.
    "firstNameless",
    "lastly",
    "fullness",
    "displayed",
    "nameFirst",
  ])("control: the key %s stays visible", (key) => {
    const value = person();
    expect(redactSensitive({ [key]: value })).toEqual({ [key]: value });
    expect(redactSensitive({ nested: [{ [key]: value }] })).toEqual({ nested: [{ [key]: value }] });
  });
});
