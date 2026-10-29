// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "../../src/components/button.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";

// The button (step d3c): its accessible name, the keyboard, a disabled button with a visible reason, and a
// loading button that keeps focus. Colours and the CSS of each state are in class-rules.test.tsx.

/** React logs a thrown render error; silence it for the tests that expect one. */
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("the name and the keyboard", () => {
  it("is a button named by its label, and it does not submit a form by default", async () => {
    const submit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const { user } = setup(
      <form onSubmit={submit}>
        <Button>Cancel</Button>
      </form>,
    );
    const button = screen.getByRole("button", { name: "Cancel" });
    expect(button.getAttribute("type")).toBe("button");
    await user.click(button);
    expect(submit).not.toHaveBeenCalled();
  });

  it("Tab reaches it, and Enter and Space each activate it once", async () => {
    const onClick = vi.fn();
    const { user } = setup(<Button onClick={onClick}>Save changes</Button>);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save changes" }));
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(1);
    await user.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("a submit button submits, so the type can be chosen", async () => {
    const submit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const { user } = setup(
      <form onSubmit={submit}>
        <Button type="submit" variant="primary">
          Send
        </Button>
      </form>,
    );
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("never removes the focus ring: no outline-none, outline-0 or outline-hidden in any variant", () => {
    for (const variant of ["primary", "secondary", "danger", "ghost"] as const) {
      const { unmount } = setup(<Button variant={variant}>Go</Button>);
      expect(screen.getByRole("button").className, variant).not.toMatch(/outline-(none|0|hidden)/);
      unmount();
    }
  });
});

describe("an icon", () => {
  it("is hidden from assistive technology and does not change the name", () => {
    setup(<Button icon="plus">Add member</Button>);
    const button = screen.getByRole("button", { name: "Add member" });
    const svg = button.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
  });
});

describe("disabled, with a visible reason", () => {
  it("is natively disabled, not focusable, and its onClick never runs", async () => {
    const onClick = vi.fn();
    const { user } = setup(
      <>
        <Button disabled reason="Only an owner can delete a project." onClick={onClick}>
          Delete project
        </Button>
        <Button>Next</Button>
      </>,
    );
    const button = screen.getByRole("button", { name: "Delete project" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await user.click(button);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Next" }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("shows the reason as plain text next to the button, and links it with aria-describedby", () => {
    setup(
      <Button disabled reason="Only an owner can delete a project.">
        Delete project
      </Button>,
    );
    const reason = screen.getByText("Only an owner can delete a project.");
    const button = screen.getByRole("button", { name: "Delete project" });
    expect(reason.tagName).toBe("SPAN");
    expect(button.getAttribute("aria-describedby")).toBe(reason.id);
    expect(reason.id).not.toBe("");
  });

  it("keeps a caller's aria-describedby and adds the reason to it", () => {
    setup(
      <>
        <p id="extra">More help</p>
        <Button aria-describedby="extra" disabled reason="Not yet.">
          Go
        </Button>
      </>,
    );
    const ids = screen.getByRole("button").getAttribute("aria-describedby")!.split(" ");
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe("extra");
  });

  it("an enabled button has no reason text and no aria-describedby", () => {
    setup(<Button>Go</Button>);
    expect(screen.getByRole("button").getAttribute("aria-describedby")).toBeNull();
  });

  it("control: a disabled button with no reason, or a blank one, is refused", () => {
    quiet();
    // @ts-expect-error `disabled` needs a `reason`.
    expect(() => setup(<Button disabled>Go</Button>)).toThrow("needs a visible reason");
    expect(() =>
      setup(
        <Button disabled reason="   ">
          Go
        </Button>,
      ),
    ).toThrow("needs a visible reason");
    vi.restoreAllMocks();
  });
});

describe("loading", () => {
  function Saving({ onSave }: { onSave: () => void }) {
    const [loading, setLoading] = useState(false);
    return (
      <Button
        variant="primary"
        loading={loading}
        onClick={() => {
          onSave();
          setLoading(true);
        }}
      >
        Save
      </Button>
    );
  }

  it("is aria-busy, shows a spinner hidden from assistive technology, and keeps its name", () => {
    setup(
      <Button variant="primary" loading>
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(button.querySelector("svg")!.getAttribute("class")).toContain("animate-spin");
  });

  it("keeps keyboard focus when it starts loading, and ignores every later click, Enter and Space", async () => {
    const onSave = vi.fn();
    const { user } = setup(<Saving onSave={onSave} />);
    await user.tab();
    const button = screen.getByRole("button", { name: "Save" });
    await user.keyboard("{Enter}");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.click(button);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);
  });

  it("a loading submit button does not submit again", async () => {
    const submit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    const { user } = setup(
      <form onSubmit={submit}>
        <Button type="submit" loading>
          Send
        </Button>
      </form>,
    );
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.tab();
    await user.keyboard("{Enter}");
    expect(submit).not.toHaveBeenCalled();
  });

  it("control: the same button when it is not loading does call onClick", async () => {
    const onClick = vi.fn();
    const { user } = setup(<Button onClick={onClick}>Save</Button>);
    await user.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("the label is the name", () => {
  it("control: an aria-label or aria-labelledby is refused at run time (the types cannot refuse it)", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => setup(<Button aria-label="Other">Save</Button>)).toThrow("named by its label");
    expect(() => setup(<Button aria-labelledby="x">Save</Button>)).toThrow("aria-labelledby");
    vi.restoreAllMocks();
  });
});

describe("the types close what a caller can do", () => {
  it("accepts no className, no style, no children but a string, and no reason without disabled", () => {
    // These are checked by the compiler (`tsc -b`); the markers fail the build if one stops being an error.
    const cases = [
      // @ts-expect-error A caller cannot add a class.
      <Button className="bg-accent">Go</Button>,
      // @ts-expect-error A caller cannot add an inline style.
      <Button style={{ color: "red" }}>Go</Button>,
      // @ts-expect-error The label is a string, so a button always has a name.
      <Button>{1}</Button>,
      // @ts-expect-error A reason belongs to a disabled button.
      <Button reason="Because">Go</Button>,
    ];
    expect(cases).toHaveLength(4);
  });
});

describe("axe", () => {
  it("finds nothing in any variant, disabled or loading", async () => {
    setup(
      <>
        {(["primary", "secondary", "danger", "ghost"] as const).map((variant) => (
          <div key={variant}>
            <Button variant={variant}>{`${variant} default`}</Button>
            <Button
              variant={variant}
              disabled
              reason="Not allowed."
            >{`${variant} disabled`}</Button>
            <Button variant={variant} loading>{`${variant} loading`}</Button>
          </div>
        ))}
      </>,
    );
    expect(await axeViolations()).toEqual([]);
  });

  it("control: axe does find a button with no name", async () => {
    setup(<button type="button" />);
    expect((await axeViolations()).map((violation) => violation.id)).toContain("button-name");
  });
});
