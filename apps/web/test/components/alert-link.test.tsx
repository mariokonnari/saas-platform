// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { createRef } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { Alert } from "../../src/components/alert.js";
import { Link } from "../../src/components/link.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";

// The two components of stop 7a. Alert: the role says how urgently it is announced, the words carry the meaning, a form can focus it.
// Link: a path on this site, underlined accent text. The text field of the forms is the existing Input (test/components/input.test.tsx).

const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("Alert", () => {
  it("an error is role alert; info and success are role status", () => {
    setup(
      <div>
        <Alert tone="error">Login failed.</Alert>
        <Alert tone="info">Open the link.</Alert>
        <Alert tone="success">Done.</Alert>
      </div>,
    );
    expect(screen.getByRole("alert").textContent).toBe("Login failed.");
    expect(screen.getAllByRole("status").map((el) => el.textContent)).toEqual([
      "Open the link.",
      "Done.",
    ]);
  });

  it("has no axe violation and only classified colour pairs, in every tone, with a title", async () => {
    const { container } = setup(
      <main>
        <Alert tone="error" title="Login failed">
          The email or password is not correct.
        </Alert>
        <Alert tone="info">Open the link.</Alert>
        <Alert tone="success">Done.</Alert>
      </main>,
    );
    expect(await axeViolations(container)).toEqual([]);
    expect(renderedPairProblems(container)).toEqual([]);
  });

  it("a form can move focus to it, and it is not a Tab stop", async () => {
    const ref = createRef<HTMLDivElement>();
    const { user } = setup(
      <div>
        <Alert ref={ref} tone="error">
          Refused.
        </Alert>
        <button type="button">After</button>
      </div>,
    );
    ref.current?.focus();
    expect(document.activeElement).toBe(screen.getByRole("alert"));
    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After" }));
  });

  it("the meaning is in words: the error's icon is hidden from assistive technology", () => {
    setup(<Alert tone="error">Refused.</Alert>);
    for (const svg of screen.getByRole("alert").querySelectorAll("svg")) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("control: an empty message or an empty title is refused", () => {
    quiet();
    expect(() => setup(<Alert tone="error"> </Alert>)).toThrow("needs a message");
    expect(() =>
      setup(
        <Alert tone="info" title=" ">
          x
        </Alert>,
      ),
    ).toThrow("must not be empty");
    vi.restoreAllMocks();
  });
});

describe("Link", () => {
  const inRouter = (element: React.ReactElement) =>
    setup(
      <RouterProvider
        router={createMemoryRouter([{ path: "*", element: <main>{element}</main> }])}
      />,
    );

  it("is a link with its label as the name and the path as href, underlined accent text", async () => {
    const { container } = inRouter(<Link to="/sign-up">Create an account</Link>);
    const link = screen.getByRole("link", { name: "Create an account" });
    expect(link.getAttribute("href")).toBe("/sign-up");
    expect(link.className.split(" ")).toEqual(expect.arrayContaining(["text-accent", "underline"]));
    expect(await axeViolations(container)).toEqual([]);
    expect(renderedPairProblems(container)).toEqual([]);
  });

  it.each([
    ["an absolute URL", "https://evil.example"],
    ["a protocol-relative URL", "//evil.example"],
    ["a backslash", "/\\evil.example"],
    ["a relative path", "sign-up"],
    ["javascript:", "javascript:alert(1)"],
  ])("control: %s is refused", (_case, to) => {
    quiet();
    // Outside a router on purpose: the router's own error boundary would catch the throw, and the check runs before the router is used.
    expect(() => setup(<Link to={to}>Go</Link>)).toThrow("starting with one /");
    vi.restoreAllMocks();
  });
});
