import {
  PASSWORD_MAX_CODE_POINTS,
  PASSWORD_MIN_CODE_POINTS,
  PASSWORD_REJECTED_CODES,
} from "@saas/shared";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../../src/api/client.js";
import {
  ApiError,
  messageFor,
  PASSWORD_MESSAGES,
  retryAfterSeconds,
} from "../../src/api/errors.js";
import {
  createFakeApi,
  errorBody,
  json,
  randomPassword,
  randomToken,
} from "../support/fake-api.js";

// The API client (auth stop 7a): the request rules (relative URL, same-origin credentials, JSON only, the CSRF header on every non-GET)
// and the ONE mapping of the API's error shape. Pure: no DOM, the fake API is an injected fetch.

async function signedInClient() {
  const api = createFakeApi();
  api.signedIn = true;
  const client = createApiClient(api.fetch);
  await client.me();
  return { api, client };
}

const thrown = async (promise: Promise<unknown>): Promise<ApiError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected the call to fail");
};

describe("how a request is sent", () => {
  it("every request is relative to /api, same-origin credentials, no cache, no redirect, and accepts JSON only", async () => {
    const api = createFakeApi();
    const client = createApiClient(api.fetch);
    await client.me();
    await client.signUp({ name: "Ada", email: "ada@example.test" });
    expect(api.requests.map((r) => r.path)).toEqual(["/api/auth/me", "/api/auth/sign-up"]);
    for (const r of api.requests) {
      expect([r.credentials, r.cache, r.redirect, r.headers["accept"]]).toEqual([
        "same-origin",
        "no-store",
        "error",
        "application/json",
      ]);
    }
  });

  it("a body is JSON with its Content-Type; a request with no body has neither", async () => {
    const { api, client } = await signedInClient();
    await client.signUp({ name: "Ada", email: "ada@example.test" });
    await client.logout();
    const [signUp] = api.to("POST /api/auth/sign-up");
    expect(signUp?.headers["content-type"]).toBe("application/json");
    expect(signUp?.body).toEqual({ name: "Ada", email: "ada@example.test" });
    const [logout] = api.to("POST /api/auth/logout");
    expect(logout?.headers["content-type"]).toBeUndefined();
    expect(logout?.body).toBeUndefined();
  });
});

describe("the CSRF token (ADR 0013 D3)", () => {
  it("the token from GET /auth/me is sent as X-CSRF-Token on the next non-GET", async () => {
    const { api, client } = await signedInClient();
    const fromMe = api.csrfToken;
    await client.logout();
    expect(api.to("POST /api/auth/logout")[0]?.headers["x-csrf-token"]).toBe(fromMe);
  });

  it("the token from the login answer replaces the old one (it is rotated with the session)", async () => {
    const api = createFakeApi();
    api.account.password = randomPassword();
    const client = createApiClient(api.fetch);
    await client.login({ email: api.account.email, password: api.account.password });
    const fromLogin = api.csrfToken;
    await client.logout();
    expect(api.to("POST /api/auth/logout")[0]?.headers["x-csrf-token"]).toBe(fromLogin);
  });

  it("is never sent on a GET", async () => {
    const { api, client } = await signedInClient();
    await client.me();
    for (const r of api.to("GET /api/auth/me")) expect(r.headers["x-csrf-token"]).toBeUndefined();
  });

  it("is forgotten after a logout and after any 401", async () => {
    const { api, client } = await signedInClient();
    await client.logout();
    await client.signUp({ name: "Ada", email: "ada@example.test" });
    expect(api.to("POST /api/auth/sign-up")[0]?.headers["x-csrf-token"]).toBeUndefined();

    const second = await signedInClient();
    second.api.signedIn = false;
    await second.client.me(); // a 401
    await second.client.signUp({ name: "Ada", email: "ada@example.test" });
    expect(second.api.to("POST /api/auth/sign-up")[0]?.headers["x-csrf-token"]).toBeUndefined();
  });

  it("control: the fake API refuses a logout without the header, so the tests above can fail", async () => {
    const api = createFakeApi();
    api.signedIn = true;
    const response = await api.fetch("/api/auth/logout", { method: "POST" });
    expect(response.status).toBe(403);
  });
});

describe("one place maps the API's errors", () => {
  const failingWith = (
    status: number,
    code: string | null,
    headers: Record<string, string> = {},
  ) => {
    const api = createFakeApi();
    const answer = () =>
      code === null
        ? new Response("not json", { status, headers })
        : json(status, errorBody(code), headers);
    for (const route of [
      "GET /auth/me",
      "POST /auth/sign-up",
      "POST /auth/verify",
      "POST /auth/login",
      "POST /auth/logout",
    ]) {
      api.override(route, answer);
    }
    return createApiClient(api.fetch);
  };

  it("a 401 on GET /auth/me means signed out: null, not an error", async () => {
    expect(await failingWith(401, "unauthorized").me()).toBeNull();
  });

  it("a 401 on logout is done, not an error (note N221)", async () => {
    await expect(failingWith(401, "unauthorized").logout()).resolves.toBeUndefined();
  });

  it("a 401 at login is invalid_credentials, and it does NOT sign anybody out", async () => {
    const client = failingWith(401, "invalid_credentials");
    let signedOut = 0;
    client.onUnauthorized(() => (signedOut += 1));
    const error = await thrown(
      client.login({ email: "ada@example.test", password: randomPassword() }),
    );
    expect([error.kind, signedOut]).toEqual(["invalid_credentials", 0]);
  });

  it("a 401 on a session route tells the session listeners", async () => {
    const client = failingWith(401, "unauthorized");
    let signedOut = 0;
    client.onUnauthorized(() => (signedOut += 1));
    await client.me();
    expect(signedOut).toBe(1);
  });

  it.each(PASSWORD_REJECTED_CODES)(
    "the password code %s gets its own fixed sentence",
    async (code) => {
      const error = await thrown(
        failingWith(400, code).verify({ token: randomToken(), password: randomPassword() }),
      );
      expect([error.kind, error.passwordCode]).toEqual(["password", code]);
      expect(messageFor(error)).toBe(PASSWORD_MESSAGES[code]);
    },
  );

  it("the length sentences use the bounds of packages/shared", () => {
    expect(PASSWORD_MESSAGES.password_too_short).toContain(String(PASSWORD_MIN_CODE_POINTS));
    expect(PASSWORD_MESSAGES.password_too_long).toContain(String(PASSWORD_MAX_CODE_POINTS));
  });

  it("every password code has a different sentence, and none is empty", () => {
    const sentences = PASSWORD_REJECTED_CODES.map((code) => PASSWORD_MESSAGES[code]);
    expect(new Set(sentences).size).toBe(PASSWORD_REJECTED_CODES.length);
    for (const sentence of sentences) expect(sentence.trim()).not.toBe("");
  });

  it("an invalid token is its own kind, and any other 400 is a shape error", async () => {
    const token = await thrown(
      failingWith(400, "invalid_or_expired_token").verify({
        token: randomToken(),
        password: randomPassword(),
      }),
    );
    const shape = await thrown(failingWith(400, "bad_request").signUp({ name: "", email: "" }));
    expect([token.kind, shape.kind]).toEqual(["invalid_token", "bad_request"]);
  });

  it("429 shows the Retry-After in the sentence", async () => {
    const error = await thrown(
      failingWith(429, "rate_limited", { "retry-after": "120" }).signUp({
        name: "A",
        email: "a@b.c",
      }),
    );
    expect([error.kind, error.retryAfterSeconds]).toEqual(["rate_limited", 120]);
    expect(messageFor(error)).toBe("Too many attempts. Try again in 2 minutes.");
  });

  it("429 in seconds, and without a usable Retry-After", async () => {
    const seconds = await thrown(
      failingWith(429, "rate_limited", { "retry-after": "45" }).signUp({
        name: "A",
        email: "a@b.c",
      }),
    );
    const none = await thrown(
      failingWith(429, "rate_limited", { "retry-after": "soon" }).signUp({
        name: "A",
        email: "a@b.c",
      }),
    );
    expect(messageFor(seconds)).toBe("Too many attempts. Try again in 45 seconds.");
    expect(messageFor(none)).toBe("Too many attempts. Try again later.");
  });

  it("503 is a retry message with the Retry-After", async () => {
    const error = await thrown(
      failingWith(503, "temporarily_unavailable", { "retry-after": "5" }).login({
        email: "a@b.c",
        password: randomPassword(),
      }),
    );
    expect(error.kind).toBe("unavailable");
    expect(messageFor(error)).toBe("The service is busy right now. Try again in 5 seconds.");
  });

  it("403 csrf_rejected, a 500, a body that is not JSON, and a network failure each have their kind", async () => {
    const csrf = await thrown(
      failingWith(403, "csrf_rejected").signUp({ name: "A", email: "a@b.c" }),
    );
    const server = await thrown(
      failingWith(500, "internal_error").signUp({ name: "A", email: "a@b.c" }),
    );
    const notJson = await thrown(failingWith(502, null).signUp({ name: "A", email: "a@b.c" }));
    const offline = await thrown(
      createApiClient(() =>
        Promise.reject(new TypeError("Failed to fetch http://127.0.0.1")),
      ).signUp({ name: "A", email: "a@b.c" }),
    );
    expect([csrf.kind, server.kind, notJson.kind, offline.kind]).toEqual([
      "forbidden",
      "unexpected",
      "unexpected",
      "network",
    ]);
    expect(offline.message).not.toContain("127.0.0.1");
  });

  it("a 2xx whose body does not match its schema is refused, not trusted", async () => {
    const api = createFakeApi();
    api.override("GET /auth/me", () =>
      json(200, { user: { id: "not-a-uuid" }, csrfToken: randomToken().slice(0, 10) }),
    );
    const error = await thrown(createApiClient(api.fetch).me());
    expect(error.kind).toBe("unexpected");
  });

  it("a 2xx that is not JSON is refused", async () => {
    const api = createFakeApi();
    api.override(
      "POST /auth/sign-up",
      () => new Response("<html>", { status: 202, headers: { "content-type": "text/html" } }),
    );
    expect(
      (await thrown(createApiClient(api.fetch).signUp({ name: "A", email: "a@b.c" }))).kind,
    ).toBe("unexpected");
  });

  it("an error never carries what was sent: its message is the kind and the status only", async () => {
    const password = randomPassword();
    const token = randomToken();
    const error = await thrown(failingWith(400, "password_too_common").verify({ token, password }));
    const text = `${error.message} ${String(error.stack)} ${JSON.stringify(error)}`;
    expect(text).not.toContain(password);
    expect(text).not.toContain(token);
    expect(error.message).toBe("password (400)");
  });

  it("anything that is not an ApiError gets the generic sentence, never its own message", () => {
    const secret = randomToken();
    expect(messageFor(new Error(secret))).toBe("Something went wrong. Try again.");
  });

  it("Retry-After is read as whole delta-seconds only", () => {
    expect([
      retryAfterSeconds("30"),
      retryAfterSeconds(" 7 "),
      retryAfterSeconds("-1"),
      retryAfterSeconds("1.5"),
      retryAfterSeconds(null),
    ]).toEqual([30, 7, undefined, undefined, undefined]);
    expect(retryAfterSeconds("Wed, 11 Nov 2026 10:00:00 GMT")).toBeUndefined();
  });
});
