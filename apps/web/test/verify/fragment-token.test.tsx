// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startApp } from "../../src/start.js";
import { PATHS } from "../../src/routes.js";
import { forgetFragmentToken, fragmentTokenFor } from "../../src/verify/fragment-token.js";
import {
  createFakeApi,
  errorBody,
  json,
  randomPassword,
  randomToken,
  type FakeApi,
} from "../support/fake-api.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The verification token in the URL fragment (auth stop 7a; ADR 0013 D1 rule 1), through the REAL start of the app (src/start.tsx, the
// function main.tsx calls) and jsdom's real location and history. The claims: the token leaves the address bar and the current history
// entry BEFORE React puts anything in the page; the history list does not grow; the page still has the token (in memory) and sends it in
// the POST; and it never reaches the console, storage, a cookie or the page's text.

let container: HTMLDivElement;
let app: { stop(): void } | undefined;
/** The address bar at the moment React first inserted something into the page. */
let hrefAtFirstInsert: string | undefined;

function watchFirstInsert(target: HTMLElement) {
  hrefAtFirstInsert = undefined;
  const record = () => {
    hrefAtFirstInsert ??= window.location.href;
  };
  const append = target.appendChild.bind(target);
  const insert = target.insertBefore.bind(target);
  target.appendChild = <T extends Node>(node: T): T => {
    record();
    return append(node);
  };
  target.insertBefore = <T extends Node>(node: T, child: Node | null): T => {
    record();
    return insert(node, child);
  };
}

async function start(url: string, api: FakeApi) {
  window.history.replaceState(null, "", url);
  await act(async () => {
    app = startApp(container, api.fetch);
  });
}

beforeEach(() => {
  forgetFragmentToken();
  container = document.createElement("div");
  document.body.append(container);
  watchFirstInsert(container);
});

afterEach(() => {
  act(() => app?.stop());
  app = undefined;
  container.remove();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("the token leaves the URL before anything renders", () => {
  it("gone from location and the history entry before React's first insert, the list did not grow, and the page has it", async () => {
    const api = createFakeApi();
    const token = api.account.verifyToken;
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/somewhere-before");
    const lengthBefore = window.history.length;

    await start(`/verify#token=${token}`, api);
    await screen.findByRole("heading", { level: 1, name: "Choose your password" });

    expect(hrefAtFirstInsert).toBeDefined();
    expect(hrefAtFirstInsert).not.toContain(token);
    expect(window.location.href).not.toContain(token);
    expect([window.location.pathname, window.location.hash]).toEqual(["/verify", ""]);
    expect(window.history.length).toBe(lengthBefore);
    expect(String(JSON.stringify(window.history.state))).not.toContain(token);
    expect(document.documentElement.outerHTML).not.toContain(token);
  });

  it(
    "the token kept in memory is the one sent in the POST, and success goes to the login page",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = createFakeApi();
      const token = api.account.verifyToken;
      await start(`/verify#token=${token}`, api);
      const user = userEvent.setup();
      await user.type(await screen.findByLabelText(/New password/), randomPassword());
      await user.click(screen.getByRole("button", { name: "Set password" }));
      await screen.findByRole("heading", { level: 1, name: "Log in" });
      expect((api.to("POST /api/auth/verify")[0]?.body as { token: string }).token).toBe(token);
      expect(window.location.pathname).toBe("/login");
      expect(window.location.href).not.toContain(token);
      expect(fragmentTokenFor(PATHS.verify)).toBeNull();
      expect(screen.getByRole("status").textContent).toContain("Your email address is confirmed");
    },
  );

  it("baseline: jsdom's location shows a fragment token until something removes it", () => {
    const token = randomToken();
    window.history.replaceState(null, "", `/verify#token=${token}`);
    expect(window.location.href).toContain(token);
  });

  it("control: a fragment with no token is left alone, and the page asks for the link", async () => {
    const api = createFakeApi();
    await start("/verify#section", api);
    await screen.findByRole("heading", { level: 1, name: "Open the link from your email" });
    expect(window.location.hash).toBe("#section");
    expect(api.to("POST /api/auth/verify")).toEqual([]);
  });

  it("a token that arrives later, by a fragment-only change of the URL, is scrubbed and used too", async () => {
    const api = createFakeApi();
    await start("/verify", api);
    await screen.findByRole("heading", { level: 1, name: "Open the link from your email" });
    const token = api.account.verifyToken;
    act(() => {
      window.location.hash = `#token=${token}`;
    });
    await screen.findByRole("heading", { level: 1, name: "Choose your password" });
    expect(window.location.href).not.toContain(token);
    expect(String(JSON.stringify(window.history.state))).not.toContain(token);
  });

  it("a token on another page is scrubbed but not handed to the verify page", async () => {
    const api = createFakeApi();
    const token = randomToken();
    await start(`/login#token=${token}`, api);
    await screen.findByRole("heading", { level: 1, name: "Log in" });
    expect(window.location.href).not.toContain(token);
    expect(fragmentTokenFor(PATHS.verify)).toBeNull();
  });

  it("a reload after the scrub has no token: the page says to open the link again", async () => {
    const api = createFakeApi();
    await start(`/verify#token=${api.account.verifyToken}`, api);
    await screen.findByRole("heading", { level: 1, name: "Choose your password" });
    act(() => app?.stop());
    forgetFragmentToken(); // what a reload does to this module's memory
    container.replaceChildren();
    await act(async () => {
      app = startApp(container, api.fetch);
    });
    await screen.findByRole("heading", { level: 1, name: "Open the link from your email" });
  });
});

describe("the token never reaches the console, storage or a cookie", () => {
  it(
    "through refusals and the success, nothing written to the console holds the token or the password",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const calls: unknown[][] = [];
      for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void calls.push(args));
      }
      const api = createFakeApi();
      const token = api.account.verifyToken;
      const answers = [
        () => json(400, errorBody("password_too_common")),
        () => json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" }),
        () => json(400, errorBody("invalid_or_expired_token")),
      ];
      let call = 0;
      // Three refusals, then the success.
      api.override("POST /auth/verify", () => {
        const next = answers[call];
        call += 1;
        return next === undefined ? json(200, { status: "verified" }) : next();
      });
      await start(`/verify#token=${token}`, api);
      const user = userEvent.setup();
      const field = await screen.findByLabelText(/New password/);
      const passwords: string[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const password = randomPassword();
        passwords.push(password);
        await user.clear(field);
        await user.type(field, password);
        await user.click(screen.getByRole("button", { name: "Set password" }));
        if (attempt < 3)
          await waitFor(() => expect(api.to("POST /api/auth/verify").length).toBe(attempt + 1));
      }
      await screen.findByRole("heading", { level: 1, name: "Log in" });

      const written = JSON.stringify(
        calls.map((args) =>
          args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg))),
        ),
      );
      expect(written).not.toContain(token);
      for (const password of passwords) expect(written).not.toContain(password);
      expect(localStorage.length + sessionStorage.length).toBe(0);
      expect(document.cookie).not.toContain(token);
    },
  );

  it("control: the console spy does see a value that is logged", () => {
    const calls: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void calls.push(args));
    const value = randomToken();
    console.error(value);
    expect(JSON.stringify(calls)).toContain(value);
  });

  it("control: a stored value is seen by the storage check", () => {
    sessionStorage.setItem("probe", randomToken());
    expect(localStorage.length + sessionStorage.length).toBe(1);
  });
});

// Stop 7b: the reset link `/reset#token=...` goes through the SAME code (start.tsx calls captureFragmentToken for every path), and the
// claims are the same as for verify. test/verify/one-scrub.test.ts holds that no other file of src reads a fragment or rewrites the URL.
describe("the reset link: the same scrub, through the real start", () => {
  it("gone from location and the history entry before React's first insert, the list did not grow, and the page has it", async () => {
    const api = createFakeApi();
    const token = api.account.resetToken;
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/somewhere-before");
    const lengthBefore = window.history.length;

    await start(`/reset#token=${token}`, api);
    await screen.findByRole("heading", { level: 1, name: "Choose a new password" });

    expect(hrefAtFirstInsert).toBeDefined();
    expect(hrefAtFirstInsert).not.toContain(token);
    expect([window.location.pathname, window.location.hash]).toEqual(["/reset", ""]);
    expect(window.history.length).toBe(lengthBefore);
    expect(String(JSON.stringify(window.history.state))).not.toContain(token);
    expect(document.documentElement.outerHTML).not.toContain(token);
    expect(fragmentTokenFor(PATHS.reset)).toBe(token);
    expect(fragmentTokenFor(PATHS.verify)).toBeNull();
  });

  it(
    "the kept token is the one sent in the POST; success forgets it and goes to login",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = createFakeApi();
      const token = api.account.resetToken;
      await start(`/reset#token=${token}`, api);
      const user = userEvent.setup();
      await user.type(await screen.findByLabelText(/New password/), randomPassword());
      await user.click(screen.getByRole("button", { name: "Set new password" }));
      await screen.findByRole("heading", { level: 1, name: "Log in" });
      expect((api.to("POST /api/auth/reset-password")[0]?.body as { token: string }).token).toBe(
        token,
      );
      expect(window.location.pathname).toBe("/login");
      expect(window.location.href).not.toContain(token);
      expect(fragmentTokenFor(PATHS.reset)).toBeNull();
    },
  );

  it("a reset token that arrives by a fragment-only change is scrubbed and used too", async () => {
    const api = createFakeApi();
    await start("/reset", api);
    await screen.findByRole("heading", { level: 1, name: "Open the link from your email" });
    const token = api.account.resetToken;
    act(() => {
      window.location.hash = `#token=${token}`;
    });
    await screen.findByRole("heading", { level: 1, name: "Choose a new password" });
    expect(window.location.href).not.toContain(token);
    expect(String(JSON.stringify(window.history.state))).not.toContain(token);
  });

  it(
    "through refusals and the success, the console, storage and cookies never hold the reset token or a password",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const calls: unknown[][] = [];
      for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void calls.push(args));
      }
      const api = createFakeApi();
      const token = api.account.resetToken;
      const answers = [
        () => json(400, errorBody("password_too_common")),
        () => json(429, errorBody("rate_limited"), { "retry-after": "60" }),
        () => json(400, errorBody("invalid_or_expired_token")),
      ];
      let call = 0;
      api.override("POST /auth/reset-password", () => {
        const next = answers[call];
        call += 1;
        return next === undefined ? json(200, { status: "password_reset" }) : next();
      });
      await start(`/reset#token=${token}`, api);
      const user = userEvent.setup();
      const field = await screen.findByLabelText(/New password/);
      const passwords: string[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const password = randomPassword();
        passwords.push(password);
        await user.clear(field);
        await user.type(field, password);
        await user.click(screen.getByRole("button", { name: "Set new password" }));
        if (attempt < 3)
          await waitFor(() =>
            expect(api.to("POST /api/auth/reset-password").length).toBe(attempt + 1),
          );
      }
      await screen.findByRole("heading", { level: 1, name: "Log in" });

      const written = JSON.stringify(
        calls.map((args) =>
          args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg))),
        ),
      );
      expect(written).not.toContain(token);
      for (const password of passwords) expect(written).not.toContain(password);
      expect(localStorage.length + sessionStorage.length).toBe(0);
      expect(document.cookie).not.toContain(token);
    },
  );
});
