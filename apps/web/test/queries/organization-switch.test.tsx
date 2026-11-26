// @vitest-environment jsdom
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { findPage, renderApp, type RenderedApp } from "../support/app.js";
import { json } from "../support/fake-api.js";
import { clearStorageAfterEach, held, signedInApi } from "../support/organizations.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// D12 (note N323): "a test that switches organizations quickly and never shows A's data in B's screen" (orgs-and-invites stop 6a).
//
// The recorder watches EVERY change of the page (a MutationObserver on the whole document) and, whenever the screen on the page is one of
// B's (the shell's data-organization, set by the layout from the path), looks for A's name in its <main>: the text and the value of every
// field. It reads the page, not the router: the router's state changes before React renders, and at that instant the page still shows A's
// screen, which is not a leak. A's name may appear in the switcher (it lists both organizations), outside <main>, so only the screen is read. The answers of the server
// are held by hand, so the test controls the order: B's answer late, A's answer arriving while B is showing.
//
// The mutation proof named in the brief: a settings key without the organization id ("a query key without the organization id") makes
// B's screen show A's cached settings at once, and this test goes red.

clearStorageAfterEach();

const ALPHA = "Alpha Works";
const BETA = "Beta Labs";

/** Records every moment B's screen holds A's name. */
function recordLeaks(view: RenderedApp, foreignId: string, leaked: string) {
  const leaks: string[] = [];
  const check = () => {
    const shell = document.querySelector("[data-organization]");
    if (shell?.getAttribute("data-organization") !== foreignId) return;
    const where = view.router.state.location.pathname;
    const main = shell.querySelector("main");
    if (main === null) return;
    const seen = [
      main.textContent ?? "",
      ...[...main.querySelectorAll("input")].map((input) => input.value),
    ];
    if (seen.some((text) => text.includes(leaked))) leaks.push(where);
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  return {
    leaks,
    check,
    stop() {
      observer.disconnect();
    },
  };
}

const settingsField = () => screen.getByLabelText(/^Organization name/) as HTMLInputElement;

describe("switching organizations quickly never shows A's data in B's screen", () => {
  it(
    "A's settings, then B's (late), back to A, B again while A's answer arrives: B's screen never holds A's name",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = signedInApi();
      const a = api.addOrganization(ALPHA, "owner");
      const b = api.addOrganization(BETA, "owner");
      const view = renderApp(organizationPage(a.id, "settings"), api);
      await findPage("Settings");
      await waitFor(() => expect(settingsField().value).toBe(ALPHA));

      const recorder = recordLeaks(view, b.id, ALPHA);
      const heldA = held();
      const heldB = held();
      api.override(`GET /organizations/${a.id}/settings`, heldA.handler);
      api.override(`GET /organizations/${b.id}/settings`, heldB.handler);

      // To B: its settings are held, so B shows Loading, and A's cached settings must not stand in for them.
      await act(() => view.router.navigate(organizationPage(b.id, "settings")));
      await waitFor(() => expect(heldB.waiting).toBe(1));
      expect(screen.getByRole("status").textContent).toContain("Loading");

      // Back to A (its cached settings show at once: that IS A's screen) and its refetch is held; then at once to B again.
      await act(() => view.router.navigate(organizationPage(a.id, "settings")));
      await waitFor(() => expect(heldA.waiting).toBe(1));
      await act(() => view.router.navigate(organizationPage(b.id, "settings")));

      // A's answer arrives while B is showing: it lands in A's entry, not on B's screen.
      await act(async () => heldA.release(() => json(200, { name: ALPHA })));
      // B's answer, at last.
      await act(async () => heldB.release(() => json(200, { name: BETA })));
      await waitFor(() => expect(settingsField().value).toBe(BETA));

      recorder.check();
      recorder.stop();
      expect(recorder.leaks).toEqual([]);
      expect(view.router.state.location.pathname).toBe(organizationPage(b.id, "settings"));
    },
  );

  it(
    "through the switcher in the shell: choosing B shows B's page with B's name, and B's screen never holds A's",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = signedInApi();
      const a = api.addOrganization(ALPHA, "owner");
      const b = api.addOrganization(BETA, "owner");
      const view = renderApp(organizationPage(a.id), api);
      await findPage(ALPHA);
      const recorder = recordLeaks(view, b.id, ALPHA);

      const banner = screen.getByRole("banner");
      await view.user.click(within(banner).getByRole("button", { name: /Organization/ }));
      await view.user.click(await screen.findByRole("option", { name: BETA }));
      await findPage(BETA);

      recorder.check();
      recorder.stop();
      expect(recorder.leaks).toEqual([]);
      expect(view.router.state.location.pathname).toBe(organizationPage(b.id));
    },
  );

  it("control: the recorder sees A's name when it IS on B's screen (text, or a field's value)", async () => {
    const api = signedInApi();
    const a = api.addOrganization(ALPHA, "owner");
    const b = api.addOrganization(BETA, "owner");
    const view = renderApp(organizationPage(b.id, "settings"), api);
    await findPage("Settings");
    await waitFor(() => expect(settingsField().value).toBe(BETA));
    expect(a.id).not.toBe(b.id);

    const recorder = recordLeaks(view, b.id, ALPHA);
    const main = document.querySelector("main")!;
    const planted = document.createElement("p");
    planted.textContent = ALPHA;
    main.append(planted);
    await waitFor(() => expect(recorder.leaks.length).toBeGreaterThan(0));
    planted.remove();

    const before = recorder.leaks.length;
    settingsField().value = ALPHA;
    recorder.check();
    expect(recorder.leaks.length).toBeGreaterThan(before);
    recorder.stop();
  });
});
