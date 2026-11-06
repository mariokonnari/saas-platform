import { describe, expect, it } from "vitest";
import { buildLink, LinkError } from "../src/index.js";

const production = { production: true };
const development = { production: false };

describe("mail: buildLink", () => {
  it("joins an https base and a path", () => {
    expect(buildLink("https://app.example.test", "/", {}, production)).toBe(
      "https://app.example.test/",
    );
    expect(buildLink("https://app.example.test/", "/invite/accept", {}, production)).toBe(
      "https://app.example.test/invite/accept",
    );
    expect(buildLink("https://app.example.test/app/", "/x", {}, production)).toBe(
      "https://app.example.test/app/x",
    );
  });

  it("encodes the query values", () => {
    expect(buildLink("https://app.example.test", "/r", { next: "/a b&c=d" }, production)).toBe(
      "https://app.example.test/r?next=%2Fa+b%26c%3Dd",
    );
  });

  it("allows http outside production and refuses it in production", () => {
    expect(buildLink("http://127.0.0.1:5180", "/", {}, development)).toBe("http://127.0.0.1:5180/");
    expect(() => buildLink("http://127.0.0.1:5180", "/", {}, production)).toThrow(LinkError);
    expect(() => buildLink("http://app.example.test", "/", {}, production)).toThrow(
      /https in production/,
    );
  });

  it.each([
    ["a relative base", "/app"],
    ["a bare host", "app.example.test"],
    ["a javascript: base", "javascript:alert(1)"],
    ["a data: base", "data:text/html,<script>alert(1)</script>"],
    ["a file: base", "file:///etc/passwd"],
    ["a base with credentials", "https://user:pw@app.example.test"],
    ["a base with a query", "https://app.example.test/?a=1"],
    ["a base with a fragment", "https://app.example.test/#x"],
    ["an empty base", ""],
  ])("rejects %s, in production and outside it", (_name, base) => {
    expect(() => buildLink(base, "/", {}, production)).toThrow(LinkError);
    expect(() => buildLink(base, "/", {}, development)).toThrow(LinkError);
  });

  it.each([
    ["a protocol-relative path", "//evil.test/x"],
    ["a path without a slash", "evil.test"],
    ["an absolute URL as a path", "https://evil.test/"],
    ["a backslash", "/\\evil.test"],
    ["a space", "/a b"],
    ["a CRLF", "/a\r\nBcc: evil@example.test"],
  ])("rejects %s as a path", (_name, path) => {
    expect(() => buildLink("https://app.example.test", path, {}, production)).toThrow(LinkError);
  });

  it("never repeats the bad value in its message", () => {
    const secret = "hunter2-LINK-LEAK";
    const calls = [
      () => buildLink(`javascript:${secret}`, "/", {}, production),
      () => buildLink(`https://user:${secret}@app.example.test`, "/", {}, production),
      () => buildLink("https://app.example.test", `//${secret}`, {}, production),
    ];
    for (const call of calls) {
      let message = "";
      try {
        call();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(secret);
    }
  });
});
