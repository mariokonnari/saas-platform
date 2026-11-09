import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearSessionCookie,
  isWellFormedSessionId,
  newCsrfToken,
  newSessionId,
  SESSION_ID_BYTES,
  sessionDigest,
  setSessionCookie,
} from "../src/auth/session.js";
import { buildTestApp, TEST_SESSION } from "./support/test-app.js";

// The one place that sets the session cookie and the one that clears it (auth stop 3b; ADR 0003 rule 2, ADR 0013). The header is what
// is read here; whether Chromium keeps a Secure cookie from http://127.0.0.1 is proven in stop 8, not assumed.

let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
});

const parse = (header: string) => {
  const [pair, ...attributes] = header.split("; ");
  const index = pair!.indexOf("=");
  return {
    name: pair!.slice(0, index),
    value: pair!.slice(index + 1),
    attributes: attributes.map((a) => a.toLowerCase()),
  };
};

async function headerFrom(action: "set" | "clear", rawId = newSessionId()): Promise<string> {
  app = buildTestApp({
    logLevel: "silent",
    plugins: [
      async (scope) => {
        scope.get("/cookie", { config: { policy: "public" } }, async (_request, reply) => {
          if (action === "set") setSessionCookie(reply, rawId, TEST_SESSION);
          else clearSessionCookie(reply, TEST_SESSION);
          return { ok: true };
        });
      },
    ],
  });
  const response = await app.inject({ method: "GET", url: "/cookie" });
  return String(response.headers["set-cookie"]);
}

describe("the session id", () => {
  it("is 32 random bytes as 43 base64url characters, and two are never the same", () => {
    const a = newSessionId();
    expect(SESSION_ID_BYTES).toBe(32);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSessionId()).not.toBe(a);
  });

  it("a CSRF token has the shape the database requires", () => {
    expect(newCsrfToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("well-formed means exactly that shape", () => {
    expect(isWellFormedSessionId(newSessionId())).toBe(true);
    for (const bad of ["", "abc", "a".repeat(42), "a".repeat(44), "+".repeat(43), "/".repeat(43)]) {
      expect(isWellFormedSessionId(bad), bad).toBe(false);
    }
  });

  it("what reaches the database is the SHA-256 of the id, 32 bytes, and not the id", () => {
    const raw = newSessionId();
    const digest = sessionDigest(raw);
    expect(digest).toHaveLength(32);
    expect(digest.toString("base64url")).not.toBe(raw);
    expect(digest.toString("utf8")).not.toContain(raw);
  });
});

describe("setting the cookie", () => {
  it("has exactly the attributes of ADR 0013, and Max-Age is the absolute lifetime", async () => {
    const raw = newSessionId();
    const { name, value, attributes } = parse(await headerFrom("set", raw));
    expect(name).toBe("__Host-sid");
    expect(value).toBe(raw);
    expect(attributes.sort()).toEqual(
      ["httponly", "max-age=2592000", "path=/", "samesite=lax", "secure"].sort(),
    );
  });

  it("has no Domain, which __Host- requires", async () => {
    expect((await headerFrom("set")).toLowerCase()).not.toContain("domain=");
  });

  it("control: the parser sees an attribute when one is there", () => {
    expect(parse("a=b; Secure; HttpOnly").attributes).toEqual(["secure", "httponly"]);
  });
});

describe("clearing the cookie", () => {
  it("empties it, expires it, and repeats the attributes a browser needs to accept the removal", async () => {
    const { name, value, attributes } = parse(await headerFrom("clear"));
    expect(name).toBe("__Host-sid");
    expect(value).toBe("");
    expect(attributes).toEqual(
      expect.arrayContaining(["path=/", "httponly", "secure", "samesite=lax"]),
    );
    expect(
      attributes.some((a) => a === "max-age=0" || a.startsWith("expires=thu, 01 jan 1970")),
    ).toBe(true);
    expect(attributes.some((a) => a.startsWith("domain="))).toBe(false);
  });
});
