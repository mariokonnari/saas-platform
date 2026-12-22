// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, renderApp } from "../support/app.js";
import { createFakeApi, json, type FakeApi } from "../support/fake-api.js";

// Public sign-up behind the server's setting (going-public stop 2; ADR 0016 D4, the owner's choice Q2 = A). The web asks
// `GET /auth/options` and shows the sign-up link (login), the sign-up page (/sign-up) and the "Sign up again" way out (verify) ONLY when
// the answer says `signUp: true`. FAIL CLOSED: hidden while the answer is awaited, and hidden when the call fails or the answer has another
// shape. Each closed case has its open control on the same screen, so a test that "passes" because nothing rendered yet cannot hide a bug.

const OPTIONS = "GET /api/auth/options";

/** Waits until the page has asked the server and its answer has been handled (one render after the request). */
async function optionsAnswered(api: FakeApi) {
  await waitFor(() => expect(api.to(OPTIONS).length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function closedApi() {
  const api = createFakeApi();
  api.signUpOpen = false;
  return api;
}

const failures: [string, () => FakeApi][] = [
  ["the server says sign-up is closed", closedApi],
  [
    "the call fails with an error status",
    () => {
      const api = createFakeApi();
      api.override("GET /auth/options", () => json(500, { error: { code: "internal" } }));
      return api;
    },
  ],
  [
    "the call fails on the network",
    () => {
      const api = createFakeApi();
      api.override("GET /auth/options", () => Promise.reject(new TypeError("network down")));
      return api;
    },
  ],
  [
    "the answer has another shape (a string, not a boolean)",
    () => {
      const api = createFakeApi();
      api.override("GET /auth/options", () => json(200, { signUp: "yes" }));
      return api;
    },
  ],
  [
    "the answer has an extra field (the schema is strict)",
    () => {
      const api = createFakeApi();
      api.override("GET /auth/options", () => json(200, { signUp: true, more: 1 }));
      return api;
    },
  ],
];

describe("the sign-up link on the login page", () => {
  it("control: shown when the server says sign-up is open, and it leads to the sign-up page", async () => {
    const api = createFakeApi();
    const view = renderApp("/login", api);
    await findPage("Log in");
    const link = await screen.findByRole("link", { name: "Create an account" });
    expect(link.getAttribute("href")).toBe("/sign-up");
    await view.user.click(link);
    await findPage("Create your account");
  });

  it("is hidden while the answer is awaited: the page renders before the server is asked to answer", async () => {
    const api = createFakeApi();
    let release: () => void = () => undefined;
    api.override(
      "GET /auth/options",
      () =>
        new Promise((resolve) => {
          release = () => resolve(json(200, { signUp: true, demo: false }));
        }),
    );
    renderApp("/login", api);
    await findPage("Log in");
    await waitFor(() => expect(api.to(OPTIONS).length).toBe(1));
    expect(screen.queryByRole("link", { name: "Create an account" })).toBeNull();
    release();
    // The control inside the same test: the same page shows it once the answer says open.
    await screen.findByRole("link", { name: "Create an account" });
  });

  it.each(failures)("is hidden when %s", async (_case, makeApi) => {
    const api = makeApi();
    renderApp("/login", api);
    await findPage("Log in");
    await optionsAnswered(api);
    expect(screen.queryByRole("link", { name: "Create an account" })).toBeNull();
    expect(screen.queryByText(/New here\?/)).toBeNull();
  });
});

describe("the /sign-up address", () => {
  it("control: the sign-up form when the server says sign-up is open", async () => {
    renderApp("/sign-up", createFakeApi());
    await findPage("Create your account");
    expect(screen.getByLabelText(/^Name/)).toBeTruthy();
  });

  it.each(failures)("is the not-found page, with no form, when %s", async (_case, makeApi) => {
    const api = makeApi();
    renderApp("/sign-up", api);
    await findPage("Page not found");
    expect(screen.queryByRole("heading", { name: "Create your account" })).toBeNull();
    expect(screen.queryByLabelText(/^Name/)).toBeNull();
    expect(api.to("POST /api/auth/sign-up")).toEqual([]);
  });
});

describe("the verify page without a token", () => {
  it("control: offers 'Sign up again' when sign-up is open", async () => {
    renderApp("/verify", createFakeApi());
    await findPage("Open the link from your email");
    await screen.findByRole("link", { name: "Sign up again" });
    expect(document.body.textContent).toContain("sign up again with the same address");
  });

  it.each(failures)("offers no sign-up, as link or as advice, when %s", async (_case, makeApi) => {
    const api = makeApi();
    renderApp("/verify", api);
    await findPage("Open the link from your email");
    await optionsAnswered(api);
    expect(screen.queryByRole("link", { name: "Sign up again" })).toBeNull();
    expect(document.body.textContent?.toLowerCase()).not.toContain("sign up");
  });
});
