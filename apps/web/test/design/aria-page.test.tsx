// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { overlayClass, scrimClass } from "../../src/components/classes.js";
import { formatRatio } from "../../src/design/contrast.js";
import { scrimCandidates, scrimPercent } from "../../src/design/scrim.js";
import { Aria, MANUAL_CHECKLIST } from "../../src/design-page/Aria.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";
import { readStyle } from "../support/tailwind.js";

// The dialog, select, menu, tabs, tooltip and toast on /design (step d4a): every state is on the page, each
// live sample works with the keyboard, axe finds nothing in any open state, and every colour combination of
// the open overlays is a classified pair. The wrappers themselves are proved by test/spike (the criteria with
// their negative controls); this is the page that shows them.

const tokens = readStyle("tokens.css");
const page = () => setup(<Aria tokens={tokens} />);

/** The captions of the samples under a heading. */
function captionsUnder(heading: string): string[] {
  const title = screen.getByRole("heading", { name: heading });
  return [...title.parentElement!.querySelectorAll("li > span:first-child")].map(
    (span) => span.textContent ?? "",
  );
}

describe("every state is on the page", () => {
  it("the live samples, by component", () => {
    page();
    expect(captionsUnder("Dialog")).toEqual([
      "Dialog: Escape or a click outside closes it",
      "Alert dialog, destructive: a click outside does not close it",
      "Information only, with a close button",
    ]);
    expect(captionsUnder("Select")).toEqual(["Closed, with a placeholder", "Closed, with a value"]);
    expect(captionsUnder("Menu")).toEqual(["Opens on Enter, Space or Down; one item is disabled"]);
    expect(captionsUnder("Tooltip")).toEqual(["Shows on keyboard focus; Escape hides it"]);
    expect(captionsUnder("Toast")).toEqual([
      "Closes by itself after five seconds",
      "Stays until it is dismissed",
    ]);
    expect(screen.getByRole("tablist", { name: "Settings" })).toBeTruthy();
  });

  it("the static previews: options and menu items, tabs, tooltip and toast, each with its states", () => {
    page();
    expect(captionsUnder("States that need a pointer or a key")).toEqual([
      "Options and menu items",
      "Tooltip",
      "Toast",
      "Tabs",
    ]);
    const items = screen.getByRole("list", { name: "Option and menu item states, static preview" });
    expect(
      within(items)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Default", "Hovered", "Focused", "Pressed", "Selected", "Disabled"]);
    const states = ["hovered", "focused", "pressed", "selected", "disabled"];
    for (const state of states) {
      expect(items.querySelectorAll(`[data-${state}]`), state).toHaveLength(1);
    }
    const tabs = screen.getByRole("group", { name: "Tab states, static preview" });
    expect(tabs.textContent).toBe("DefaultHoveredPressedSelectedDisabled");
    for (const state of ["hovered", "pressed", "selected", "disabled"]) {
      expect(tabs.querySelectorAll(`[data-${state}]`), state).toHaveLength(1);
    }
  });

  it("the static previews have no focusable element, so they add no Tab stop", () => {
    page();
    const frames = [
      screen.getByRole("list", { name: "Option and menu item states, static preview" }),
      screen.getByRole("group", { name: "Tab states, static preview" }),
    ];
    for (const frame of frames) {
      expect(
        frame.querySelectorAll("button, a[href], input, select, textarea, [tabindex]"),
      ).toHaveLength(0);
    }
  });

  it("the manual checklist is carried over from the spike page: six lines, each a thing to try", () => {
    page();
    expect(MANUAL_CHECKLIST).toHaveLength(6);
    for (const line of MANUAL_CHECKLIST) expect(screen.getByText(line)).toBeTruthy();
  });

  it("the spike page is gone: its files do not exist", () => {
    const web = path.join(import.meta.dirname, "../..");
    expect(existsSync(path.join(web, "spike.html"))).toBe(false);
    expect(existsSync(path.join(web, "src/spike"))).toBe(false);
  });
});

describe("the dialogs, with the keyboard", () => {
  it("a dialog opens on Enter, focus starts inside it, Tab stays inside, Escape closes, focus returns", async () => {
    const { user } = page();
    const trigger = screen.getByRole("button", { name: "Rename project" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Rename project?" });
    // React Aria starts a plain dialog on the dialog itself; Tab then cycles Cancel, Rename, Cancel.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Rename" }));
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("the alert dialog is an alertdialog named by its title, with a danger trigger and a danger confirm button", async () => {
    const { user } = page();
    const trigger = screen.getByRole("button", { name: "Delete project" });
    expect(trigger.className).toContain("bg-danger");
    await user.click(trigger);
    const dialog = await screen.findByRole("alertdialog", { name: "Delete project?" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const confirm = within(dialog).getByRole("button", { name: "Delete project" });
    expect(confirm.className).toContain("bg-danger");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
    );
  });

  it("a click outside closes a dialog but not an alert dialog", async () => {
    const { user } = page();
    await user.click(screen.getByRole("button", { name: "Rename project" }));
    await screen.findByRole("dialog");
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Delete project" }));
    await screen.findByRole("alertdialog");
    await user.click(document.body);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("confirming the destructive action closes the dialog, runs it, and the toast says so", async () => {
    const { user } = page();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete project" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByText("Project deleted"),
    ).toBeTruthy();
  });

  it("cancelling runs nothing", async () => {
    const { user } = page();
    await user.click(screen.getByRole("button", { name: "Delete project" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByText("Project deleted")).toBeNull();
  });

  it("the information dialog has only a close button", async () => {
    const { user } = page();
    await user.click(screen.getByRole("button", { name: "What is a project?" }));
    const dialog = await screen.findByRole("dialog", { name: "Projects" });
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Close"]);
  });
});

describe("select, menu, tabs, tooltip and toast, with the keyboard", () => {
  it("a select opens on Enter, skips the disabled option, and chooses with Enter", async () => {
    const { user } = page();
    const select = screen.getByRole("button", { name: /Choose a plan/ });
    select.focus();
    await user.keyboard("{Enter}");
    const list = await screen.findByRole("listbox");
    const options = within(list).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Free",
      "Team",
      "Business",
      "Enterprise",
    ]);
    expect(options[3]!.getAttribute("aria-disabled")).toBe("true");
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(screen.getByRole("button", { name: /Business/ })).toBeTruthy();
  });

  it("a menu opens on Enter, skips the disabled item, and runs the chosen action once", async () => {
    const { user } = page();
    screen.getByRole("button", { name: "Actions" }).focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Edit", "Duplicate", "Archive", "Delete"]);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Delete" }));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getAllByText("Action: delete")).toHaveLength(1);
  });

  it("tabs move with the arrow keys, Home and End, and show one panel at a time", async () => {
    const { user } = page();
    const list = screen.getByRole("tablist", { name: "Settings" });
    const tab = (name: string) => within(list).getByRole("tab", { name });
    tab("Overview").focus();
    await user.keyboard("{ArrowRight}");
    expect(tab("Billing").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").textContent).toBe("Billing content");
    await user.keyboard("{End}");
    expect(tab("Members").getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Home}");
    expect(tab("Overview").getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  });

  it("the tooltip shows on keyboard focus and Escape hides it without moving focus", async () => {
    const { user } = page();
    const button = screen.getByRole("button", { name: "Save" });
    button.focus();
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toBe("Save the draft");
    expect(button.getAttribute("aria-describedby")).toBe(tip.id);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("the toast region and its live region exist before any toast, and a toast appears in them", async () => {
    const { user, container } = page();
    const region = screen.getByRole("region", { name: "Notifications" });
    const live = region.querySelector("[aria-live]")!;
    expect(live).toBeTruthy();
    expect(live.textContent).toBe("");
    await user.click(screen.getByRole("button", { name: "Show a toast" }));
    expect(region.querySelector("[aria-live]")).toBe(live);
    expect(within(region).getByText("Project saved")).toBeTruthy();
    expect(container.contains(region) || document.body.contains(region)).toBe(true);
  });

  it("F6 moves focus to the toast region, and Escape closes the toast that holds focus", async () => {
    const { user } = page();
    await user.click(screen.getByRole("button", { name: "Show a toast that stays" }));
    const region = screen.getByRole("region", { name: "Notifications" });
    await user.keyboard("{F6}");
    expect(document.activeElement).toBe(region);
    await user.tab();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(within(region).queryByText("Export ready")).toBeNull());
  });
});

describe("axe finds nothing in any open state", () => {
  // axe walks the whole page, which took about 4.6 s on a machine under load (the default timeout is 5 s), so these
  // tests carry an explicit generous timeout, as the slow component tests do (a flaky timeout is not a result).
  it("the closed page", async () => {
    page();
    expect(await axeViolations()).toEqual([]);
  }, 60_000);

  it("the dialog, the alert dialog, the select, the menu, the tooltip and a toast, each open", async () => {
    const { user } = page();
    const open = async (name: string | RegExp, role: string) => {
      await user.click(screen.getByRole("button", { name }));
      await screen.findByRole(role);
    };
    await open("Rename project", "dialog");
    expect(await axeViolations()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await open("Delete project", "alertdialog");
    expect(await axeViolations()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await open(/Choose a plan/, "listbox");
    expect(await axeViolations()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    await open("Actions", "menu");
    expect(await axeViolations()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    screen.getByRole("button", { name: "Save" }).focus();
    await screen.findByRole("tooltip");
    expect(await axeViolations()).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Show a toast that stays" }));
    expect(await axeViolations()).toEqual([]);
  }, 120_000);

  it("control: axe does find a dialog with no name", async () => {
    setup(<div role="dialog" aria-modal="true" />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("aria-dialog-name");
  }, 60_000);
});

describe("every colour combination of the section is classified, closed and open", () => {
  it("the closed page, including the static previews", () => {
    const { container } = page();
    expect(renderedPairProblems(container)).toEqual([]);
  });

  it("the open dialog, alert dialog, select and menu", async () => {
    const { user } = page();
    for (const [name, role] of [
      ["Rename project", "dialog"],
      ["Delete project", "alertdialog"],
      [/Choose a plan/, "listbox"],
      ["Actions", "menu"],
    ] as const) {
      await user.click(screen.getByRole("button", { name }));
      await screen.findByRole(role);
      expect(renderedPairProblems(document.body), String(name)).toEqual([]);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole(role)).toBeNull());
    }
  }, 60_000);

  it("control: a muted label on the danger trigger would be reported", () => {
    const root = document.createElement("div");
    root.innerHTML = '<button class="bg-danger text-muted">Delete</button>';
    document.body.append(root);
    expect(renderedPairProblems(root)).toHaveLength(1);
    root.remove();
  });
});

describe("the dialog scrim", () => {
  it("the page draws the scrim in use, and it is the one the dialog overlay uses", () => {
    page();
    expect(scrimClass).toBe("bg-text/50");
    expect(overlayClass).toContain(scrimClass);
    const preview = screen.getByRole("group", { name: "Dialog scrim preview, not interactive" });
    expect(preview.hasAttribute("inert")).toBe(true);
    expect(preview.querySelector(`.${CSS.escape(scrimClass)}`)).toBeTruthy();
  });

  it("the table has one row per candidate, marks the one in use, and shows the computed ratios", () => {
    page();
    const table = screen.getByRole("table", { name: /dialog surface and its hairline edge/ });
    const rows = within(table).getAllByRole("row").slice(1);
    const candidates = scrimCandidates(tokens);
    expect(rows).toHaveLength(candidates.length);
    rows.forEach((row, index) => {
      const cells = [...row.querySelectorAll("th, td")].map((cell) => cell.textContent);
      const candidate = candidates[index]!;
      expect(cells).toEqual([
        `text at ${candidate.percent}%${candidate.percent === scrimPercent(scrimClass) ? " (in use)" : ""}`,
        candidate.hex,
        formatRatio(candidate.surfaceRatio),
        formatRatio(candidate.edgeRatio),
        candidate.meetsUi ? "Yes" : "No",
      ]);
    });
    expect(within(table).getAllByText(/\(in use\)/)).toHaveLength(1);
  });

  it("the numbers the decision rests on, as the page shows them", () => {
    page();
    const table = screen.getByRole("table", { name: /dialog surface and its hairline edge/ });
    const row = (label: string) =>
      [
        ...within(table)
          .getByRole("rowheader", { name: label })
          .parentElement!.querySelectorAll("td"),
      ].map((cell) => cell.textContent);
    expect(row("text at 10%")).toEqual(["#e8e8e9", "1.22:1", "1.02:1", "No"]);
    expect(row("text at 40%")).toEqual(["#a5a5a5", "2.46:1", "1.96:1", "No"]);
    expect(row("text at 50% (in use)")).toEqual(["#8e8e8f", "3.27:1", "2.60:1", "Yes"]);
  });
});
