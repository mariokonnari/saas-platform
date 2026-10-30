// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppMenu } from "../../src/components/menu.js";
import { AppSelect } from "../../src/components/select.js";
import { AppTabs } from "../../src/components/tabs.js";
import { AppTooltip } from "../../src/components/tooltip.js";
import { setup } from "../support/dom.js";

// The other half of "styling by state": the data attributes that the classes select are really written by
// React Aria when the state happens. Run in jsdom, so only what jsdom's pointer and focus model can show.

const options = [
  { id: "apple", label: "Apple" },
  { id: "banana", label: "Banana" },
] as const;

describe("React Aria writes the attributes that the state classes select (jsdom)", () => {
  it("data-focus-visible follows keyboard focus, and not mouse focus", async () => {
    const { user } = setup(
      <AppMenu label="Actions" actions={[{ id: "a", label: "A" }]} onAction={() => {}} />,
    );
    const button = screen.getByRole("button", { name: "Actions" });
    expect(button.hasAttribute("data-focus-visible")).toBe(false);
    await user.tab();
    expect(document.activeElement).toBe(button);
    expect(button.hasAttribute("data-focus-visible")).toBe(true);
    await user.click(document.body);
    expect(button.hasAttribute("data-focus-visible")).toBe(false);
  });

  it("data-hovered follows the pointer", async () => {
    const { user } = setup(
      <AppMenu label="Actions" actions={[{ id: "a", label: "A" }]} onAction={() => {}} />,
    );
    const button = screen.getByRole("button", { name: "Actions" });
    expect(button.hasAttribute("data-hovered")).toBe(false);
    await user.hover(button);
    expect(button.hasAttribute("data-hovered")).toBe(true);
    await user.unhover(button);
    expect(button.hasAttribute("data-hovered")).toBe(false);
  });

  it("data-pressed is present while the pointer is down, and goes when it is released", async () => {
    const { user } = setup(<AppTooltip triggerLabel="Save" text="Save the draft" />);
    const button = screen.getByRole("button", { name: "Save" });
    await user.pointer({ keys: "[MouseLeft>]", target: button });
    expect(button.hasAttribute("data-pressed")).toBe(true);
    await user.pointer({ keys: "[/MouseLeft]" });
    expect(button.hasAttribute("data-pressed")).toBe(false);
  });

  it("a menu trigger stays data-pressed while its menu is open (React Aria's choice, finding F-S2)", async () => {
    const { user } = setup(
      <AppMenu label="Actions" actions={[{ id: "a", label: "A" }]} onAction={() => {}} />,
    );
    const button = screen.getByRole("button", { name: "Actions" });
    await user.click(button);
    await screen.findByRole("menu");
    expect(button.hasAttribute("data-pressed")).toBe(true);
  });

  it("aria-expanded is true while a select is open", async () => {
    const { user } = setup(<AppSelect label="Fruit" options={options} />);
    const button = screen.getByRole("button", { name: /fruit/i });
    await user.click(button);
    await screen.findByRole("listbox");
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("data-focused marks the option that has focus, and data-selected the chosen one", async () => {
    const { user } = setup(
      <AppSelect label="Fruit" options={options} defaultSelectedKey="banana" />,
    );
    await user.click(screen.getByRole("button", { name: /fruit/i }));
    await screen.findByRole("listbox");
    const banana = screen.getByRole("option", { name: "Banana" });
    await waitFor(() => expect(banana.hasAttribute("data-focused")).toBe(true));
    expect(banana.hasAttribute("data-selected")).toBe(true);
    expect(screen.getByRole("option", { name: "Apple" }).hasAttribute("data-selected")).toBe(false);
  });

  it("data-disabled marks a disabled menu item", async () => {
    const { user } = setup(
      <AppMenu
        label="Actions"
        actions={[
          { id: "a", label: "A" },
          { id: "b", label: "B", isDisabled: true },
        ]}
        onAction={() => {}}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Actions" }));
    await screen.findByRole("menu");
    expect(screen.getByRole("menuitem", { name: "B" }).hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByRole("menuitem", { name: "A" }).hasAttribute("data-disabled")).toBe(false);
  });

  it("data-selected marks the selected tab", async () => {
    const { user } = setup(
      <AppTabs
        label="Settings"
        tabs={[
          { id: "one", title: "One", content: "1" },
          { id: "two", title: "Two", content: "2" },
        ]}
      />,
    );
    expect(screen.getByRole("tab", { name: "One" }).hasAttribute("data-selected")).toBe(true);
    await user.click(screen.getByRole("tab", { name: "Two" }));
    expect(screen.getByRole("tab", { name: "Two" }).hasAttribute("data-selected")).toBe(true);
    expect(screen.getByRole("tab", { name: "One" }).hasAttribute("data-selected")).toBe(false);
  });

  it("a popover carries data-trigger and data-placement (data-entering and data-exiting are NOT checked here)", async () => {
    // Entering and exiting are animation states: React Aria sets them for the duration of a CSS animation
    // and waits for it to end. jsdom runs no CSS animation, so they cannot be observed in this test; the
    // classes that select them are checked by compiling (state-styling.test.ts), and the owner sees the
    // animation on the spike page (finding F-J2).
    const { user } = setup(
      <AppMenu label="Actions" actions={[{ id: "a", label: "A" }]} onAction={() => {}} />,
    );
    await user.click(screen.getByRole("button", { name: "Actions" }));
    const menu = await screen.findByRole("menu");
    const popover = menu.closest("[data-trigger]");
    expect(popover, "the popover element").not.toBeNull();
    expect(popover!.hasAttribute("data-placement")).toBe(true);
  });
});
