// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { APP_NAME } from "../../src/screens/page.js";
import { findPage, renderApp } from "../support/app.js";
import { createFakeApi } from "../support/fake-api.js";
import { clearStorageAfterEach, signedInApi } from "../support/organizations.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The auth frame (orgs-and-invites stop 6a; the ADR 0009 amendment of 2026-11-25, "What follows the owner's approval", step 3): the wash
// behind the auth pages, the wordmark on it, the page itself a surface panel. Every other page has no wash. The colour of every element is
// a classified pair (the rendered check), which is what keeps fields and buttons off the wash.

clearStorageAfterEach();

const WASH = ".bg-accent\\/4";

describe("the wash is behind the auth pages, and only them", () => {
  it.each([
    ["/login", "Log in"],
    ["/sign-up", "Create your account"],
    ["/forgot-password", "Reset your password"],
    ["/check-email", "Check your email"],
  ])(
    "%s: the page's <main> is a surface panel on the wash, with the wordmark above it",
    async (path, title) => {
      renderApp(path, createFakeApi());
      const heading = await findPage(title);
      const main = screen.getByRole("main");
      const wash = main.closest(WASH);
      expect(wash).not.toBeNull();
      expect(main.className.split(" ")).toEqual(
        expect.arrayContaining(["bg-surface", "border-hairline"]),
      );
      expect(main.contains(heading)).toBe(true);
      expect(within(wash as HTMLElement).getByText(APP_NAME)).toBeTruthy();
      expect(main.contains(within(wash as HTMLElement).getByText(APP_NAME))).toBe(false);
      expect(renderedPairProblems(document.body)).toEqual([]);
      await expectAccessibleScreen();
    },
  );

  it("control: the account page and an organization's page have no wash", async () => {
    const api = signedInApi();
    const view = renderApp("/account", api);
    await findPage("Your account");
    expect(document.querySelector(WASH)).toBeNull();
    view.unmount();
    const a = api.addOrganization("Alpha Works");
    renderApp(`/organizations/${a.id}`, api);
    await findPage("Alpha Works");
    expect(document.querySelector(WASH)).toBeNull();
  });

  it("control: the rendered check sees a field put straight on the wash (control-border on wash is not a classified pair)", async () => {
    renderApp("/login", createFakeApi());
    await findPage("Log in");
    const wash = document.querySelector(WASH)!;
    const probe = document.createElement("input");
    probe.className = "border border-control-border";
    probe.setAttribute("aria-label", "probe");
    wash.prepend(probe);
    expect(renderedPairProblems(document.body).join("\n")).toContain("control-border");
  });
});
