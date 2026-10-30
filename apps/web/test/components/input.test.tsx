// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Input } from "../../src/components/input.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";

// The text field (step d3c): its label, hint, invalid message and disabled reason are text attached to the
// input, and an error is announced when it appears.

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);
const idsOf = (element: Element) =>
  (element.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
const textOf = (ids: string[]) => ids.map((id) => document.getElementById(id)?.textContent ?? "");

describe("the label and typing", () => {
  it("the label names the input, and typing changes the value", async () => {
    const { user } = setup(<Input label="Project name" />);
    const input = screen.getByLabelText("Project name") as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    expect(screen.getByRole("textbox", { name: "Project name" })).toBe(input);
    await user.type(input, "Apollo");
    expect(input.value).toBe("Apollo");
  });

  it("Tab focuses it, and no class removes the focus ring", async () => {
    const { user } = setup(<Input label="Project name" />);
    await user.tab();
    const input = screen.getByLabelText("Project name");
    expect(document.activeElement).toBe(input);
    expect(input.className).not.toMatch(/outline-(none|0|hidden)/);
  });

  it("passes the usual attributes through: name, type, autocomplete, placeholder-free value", () => {
    setup(
      <Input label="Email" name="email" type="email" autoComplete="email" defaultValue="a@b.co" />,
    );
    const input = screen.getByLabelText("Email") as HTMLInputElement;
    expect([input.name, input.type, input.autocomplete, input.value]).toEqual([
      "email",
      "email",
      "email",
      "a@b.co",
    ]);
  });

  it("required says so in words, and on the input", () => {
    setup(<Input label="Domain" required />);
    const input = screen.getByLabelText(/Domain/) as HTMLInputElement;
    expect(input.required).toBe(true);
    expect(screen.getByText("(required)")).toBeTruthy();
  });

  it("control: a blank label is refused", () => {
    quiet();
    expect(() => setup(<Input label="  " />)).toThrow("needs a label");
    vi.restoreAllMocks();
  });
});

describe("a hint", () => {
  it("is visible and linked to the input", () => {
    setup(<Input label="Project name" hint="Shown in the sidebar." />);
    const input = screen.getByLabelText("Project name");
    expect(textOf(idsOf(input))).toEqual(["Shown in the sidebar."]);
    expect(screen.getByText("Shown in the sidebar.")).toBeTruthy();
  });
});

describe("invalid, with its message", () => {
  it("the message makes the field invalid: aria-invalid, linked, shown with an icon, danger edge", () => {
    setup(<Input label="Email" error="Enter an address like name@example.com." />);
    const input = screen.getByLabelText("Email");
    const message = screen.getByText("Enter an address like name@example.com.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(idsOf(input)).toContain(message.id);
    expect(message.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(message.className).toContain("text-danger");
    expect(input.className).toContain("border-danger");
    expect(input.className).not.toContain("border-control-border");
    expect(input.className).not.toContain("border-hairline");
  });

  it("a valid field has no aria-invalid and a control-border edge", () => {
    setup(<Input label="Email" />);
    const input = screen.getByLabelText("Email");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.className).toContain("border-control-border");
    expect(input.className).not.toContain("border-hairline");
  });

  it("an empty or blank error is not an error", () => {
    setup(<Input label="Email" error="   " />);
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBeNull();
  });

  it("the live region exists before the message, so a screen reader announces it when it appears", () => {
    const view = setup(<Input label="Email" />);
    const region = view.container.querySelector('[aria-live="polite"]')!;
    expect(region).toBeTruthy();
    expect(region.textContent).toBe("");
    view.rerender(<Input label="Email" error="Enter an address." />);
    const same = view.container.querySelector('[aria-live="polite"]')!;
    expect(same).toBe(region);
    expect(same.textContent).toBe("Enter an address.");
    view.rerender(<Input label="Email" />);
    expect(view.container.querySelector('[aria-live="polite"]')!.textContent).toBe("");
  });
});

describe("disabled, with a visible reason", () => {
  it("is natively disabled, takes no typing, is skipped by Tab, and shows why", async () => {
    const { user } = setup(
      <>
        <Input
          label="Billing email"
          defaultValue="billing@example.com"
          disabled
          reason="Only an owner can change it."
        />
        <Input label="Other" />
      </>,
    );
    const input = screen.getByLabelText("Billing email") as HTMLInputElement;
    expect(input.disabled).toBe(true);
    await user.type(input, "zzz");
    expect(input.value).toBe("billing@example.com");
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText("Other"));
    expect(textOf(idsOf(input))).toEqual(["Only an owner can change it."]);
    expect(screen.getByText("Only an owner can change it.")).toBeTruthy();
  });

  it("control: a disabled input with no reason is refused", () => {
    quiet();
    // @ts-expect-error `disabled` needs a `reason`.
    expect(() => setup(<Input label="Email" disabled />)).toThrow("needs a visible reason");
    vi.restoreAllMocks();
  });
});

describe("the types close what a caller can do", () => {
  it("accepts no className, no style and no id", () => {
    const cases = [
      // @ts-expect-error A caller cannot add a class.
      <Input label="A" className="bg-accent" />,
      // @ts-expect-error A caller cannot add an inline style.
      <Input label="A" style={{ color: "red" }} />,
      // @ts-expect-error The id is generated, so the label is always attached.
      <Input label="A" id="mine" />,
    ];
    expect(cases).toHaveLength(3);
  });

  it("control: aria-label, aria-labelledby and aria-invalid are refused at run time, which the types cannot do", () => {
    quiet();
    expect(() => setup(<Input label="A" aria-label="B" />)).toThrow("named by its visible label");
    expect(() => setup(<Input label="A" aria-labelledby="x" />)).toThrow("aria-labelledby");
    expect(() => setup(<Input label="A" aria-invalid />)).toThrow("aria-invalid");
    vi.restoreAllMocks();
  });
});

describe("axe", () => {
  it("finds nothing in the default, hinted, invalid, required and disabled fields", async () => {
    setup(
      <>
        <Input label="Default" />
        <Input label="Hinted" hint="A hint." />
        <Input label="Invalid" error="A message." />
        <Input label="Required" required />
        <Input label="Disabled" disabled reason="A reason." />
      </>,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it("control: axe does find an input with no label", async () => {
    setup(<input type="text" />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("label");
  });
});
