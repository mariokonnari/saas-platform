// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RESEND_RESULT } from "../../src/screens/check-email.js";
import { findPage, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Resend verification on the check-your-email page (auth stop 7b). The address was not carried from sign-up (note N235 (b)), so the form
// asks for it. The API answers the same 202 for every address, so the page shows ONE result; a 429 says when to try again.

async function resend(view: ReturnType<typeof renderApp>, email: string) {
  const field = screen.getByLabelText(/^Email/);
  await view.user.clear(field);
  if (email !== "") await view.user.type(field, email);
  await view.user.click(screen.getByRole("button", { name: "Send the link again" }));
}

describe("resend verification", () => {
  it("is accessible with the form (axe, classified pairs, with its control)", async () => {
    renderApp("/check-email");
    await findPage("Check your email");
    await expectAccessibleScreen();
    expect(screen.getByRole("group", { name: "Nothing arrived?" })).toBeTruthy();
  });

  it("sends the trimmed address; the one result is shown, focused, the same for any address", async () => {
    const view = renderApp("/check-email");
    await findPage("Check your email");
    await resend(view, " ada@example.test ");
    const result = await screen.findByRole("status");
    expect(result.textContent).toContain(RESEND_RESULT);
    await waitFor(() => expect(document.activeElement).toBe(result));
    const firstText = result.textContent;
    await resend(view, "nobody-here@example.test");
    await waitFor(() => expect(view.api.to("POST /api/auth/resend-verification").length).toBe(2));
    expect((await screen.findByRole("status")).textContent).toBe(firstText);
    expect(view.api.to("POST /api/auth/resend-verification").map((r) => r.body)).toEqual([
      { email: "ada@example.test" },
      { email: "nobody-here@example.test" },
    ]);
    await expectAccessibleScreen();
  });

  it("the result is true for every case of the flow table: a new link, or a login link, or nothing", () => {
    expect(RESEND_RESULT).toMatch(/^If an account uses this address/);
    expect(RESEND_RESULT).toContain("the earlier link stops working");
    expect(RESEND_RESULT).toContain("a link to log in");
  });

  it("a 429 shows when to try again, from Retry-After, as one focused alert", async () => {
    const api = createFakeApi();
    api.override("POST /auth/resend-verification", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "61" }),
    );
    const view = renderApp("/check-email", api);
    await findPage("Check your email");
    await resend(view, "ada@example.test");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many attempts. Try again in 2 minutes.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(screen.queryByRole("status")).toBeNull();
    await expectAccessibleScreen();
  });

  it("control: without a usable Retry-After the 429 says later, not a number", async () => {
    const api = createFakeApi();
    api.override("POST /auth/resend-verification", () => json(429, errorBody("rate_limited")));
    const view = renderApp("/check-email", api);
    await findPage("Check your email");
    await resend(view, "ada@example.test");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Too many attempts. Try again later.",
    );
  });

  it("an empty field is refused on the page, focused, and nothing is sent", async () => {
    const view = renderApp("/check-email");
    await findPage("Check your email");
    await resend(view, "");
    const field = screen.getByLabelText(/^Email/);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(view.api.to("POST /api/auth/resend-verification")).toEqual([]);
  });
});
