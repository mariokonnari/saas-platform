// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Avatar, initials } from "../../src/components/avatar.js";
import { BrandMark, Wordmark } from "../../src/components/brand.js";
import { Button } from "../../src/components/button.js";
import { EmptyState } from "../../src/components/empty-state.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";
import { compileCss, indexCss, ruleOf } from "../support/tailwind.js";

// The components of the visual identity, proposal B (orgs-and-invites stop 1): the avatar, the monogram and wordmark,
// and the empty state. Each one: what it renders, what it refuses, that it hides decoration from assistive
// technology, that every colour combination it renders is a classified pair, and that every class makes CSS.

/** Every class on every element of `root`, apart from the icon library's own marker classes. */
const classesOf = (root: Element) => [
  ...new Set(
    [...root.querySelectorAll("[class]")]
      .flatMap((element) => element.getAttribute("class")!.split(/\s+/))
      .filter((name) => name !== "" && !/^(lucide(-|$)|react-aria-)/.test(name)),
  ),
];

const silenceReact = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("initials", () => {
  it.each([
    ["Ada Lovelace", "AL"],
    ["ada lovelace", "AL"],
    ["  Ada    Lovelace  ", "AL"],
    ["Plato", "P"],
    ["Grace Brewster Murray Hopper", "GH"],
    ["Μαρία Παπαδοπούλου", "ΜΠ"],
    ["Émile Zola", "ÉZ"],
    ["élodie durand", "ÉD"],
    ["Zoë 🙂", "Z🙂"],
    ["istanbul ilker", "II"],
  ])("%s gives %s", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });

  it("a letter written as a base and a combining accent is kept whole, not cut in half", () => {
    // "e" followed by U+0301 COMBINING ACUTE ACCENT: one grapheme of two code points.
    expect([...initials("émile zola")]).toEqual(["E", "́", "Z"]);
  });

  it("control: a blank name is refused", () => {
    expect(() => initials("   ")).toThrow("An Avatar needs a name.");
    expect(() => initials("")).toThrow("An Avatar needs a name.");
  });
});

describe("the avatar", () => {
  it("shows the initials, is hidden from assistive technology, and uses accent on the selected tint", () => {
    const { container } = setup(<Avatar name="Ada Lovelace" />);
    const avatar = container.firstElementChild!;
    expect(avatar.textContent).toBe("AL");
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
    expect(avatar.getAttribute("class")).toContain("bg-accent/10");
    expect(avatar.getAttribute("class")).toContain("text-accent");
    expect(renderedPairProblems(container)).toEqual([]);
  });

  it("has two closed sizes, 24px and 32px", () => {
    const small = setup(<Avatar name="A B" size="small" />).container.firstElementChild!;
    expect(small.getAttribute("class")).toContain("h-6 w-6 text-caption");
    const medium = setup(<Avatar name="A B" />).container.firstElementChild!;
    expect(medium.getAttribute("class")).toContain("h-8 w-8 text-small");
  });

  it("control: a blank name is refused when it renders", () => {
    silenceReact();
    expect(() => setup(<Avatar name=" " />)).toThrow("An Avatar needs a name.");
    vi.restoreAllMocks();
  });
});

describe("the monogram and the wordmark", () => {
  it("the monogram is a decorative svg: hidden, not focusable, an accent square with a surface letter", () => {
    const { container } = setup(<BrandMark />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("focusable")).toBe("false");
    expect(svg.querySelector("rect")!.getAttribute("class")).toBe("fill-accent");
    expect(svg.querySelector("path")!.getAttribute("class")).toBe("stroke-surface");
    expect(svg.getAttribute("class")).toContain("h-8 w-8");
    expect(
      setup(<BrandMark size="medium" />)
        .container.querySelector("svg")!
        .getAttribute("class"),
    ).toContain("h-6 w-6");
  });

  it("the wordmark is the monogram and the name as real text, read once", () => {
    const { container } = setup(<Wordmark name="SaaS platform" />);
    expect(screen.getByText("SaaS platform").tagName).toBe("SPAN");
    expect(container.textContent).toBe("SaaS platform");
    expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(renderedPairProblems(container)).toEqual([]);
  });

  it("control: a wordmark with no name is refused", () => {
    silenceReact();
    expect(() => setup(<Wordmark name="  " />)).toThrow("A Wordmark needs the product's name.");
    vi.restoreAllMocks();
  });
});

describe("the empty state", () => {
  const sample = (level?: 2 | 3 | 4) => (
    <EmptyState
      icon="mail"
      {...(level === undefined ? {} : { level })}
      title="No invitations yet"
      description="Invite someone by email. They join when they accept."
      action={<Button variant="primary">Invite someone</Button>}
    />
  );

  it("has a heading at the caller's level, one sentence, one action, and a hidden large icon in a soft circle", () => {
    const { container } = setup(sample(3));
    expect(screen.getByRole("heading", { level: 3, name: "No invitations yet" })).toBeTruthy();
    expect(screen.getByText("Invite someone by email. They join when they accept.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invite someone" })).toBeTruthy();
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("class")).toContain("h-6 w-6");
    const circle = svg.parentElement!;
    expect(circle.getAttribute("class")).toContain("rounded-pill bg-accent/10 text-accent");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("is a level 2 heading by default", () => {
    setup(sample());
    expect(screen.getByRole("heading", { level: 2 })).toBeTruthy();
  });

  it("every colour combination is classified, and axe finds nothing", async () => {
    const { container } = setup(sample());
    expect(renderedPairProblems(container)).toEqual([]);
    expect(await axeViolations()).toEqual([]);
  }, 30_000);

  it("control: an empty title or an empty description is refused", () => {
    silenceReact();
    expect(() => setup(<EmptyState icon="mail" title=" " description="x" />)).toThrow(
      "needs a title",
    );
    expect(() => setup(<EmptyState icon="mail" title="x" description="" />)).toThrow(
      "needs a description",
    );
    vi.restoreAllMocks();
  });
});

describe("every class of the three components makes a rule", () => {
  it("with the real stylesheet (no dead class)", async () => {
    const { container } = setup(
      <div>
        <Avatar name="Ada Lovelace" size="small" />
        <Avatar name="Ada Lovelace" />
        <BrandMark size="medium" />
        <Wordmark name="SaaS platform" />
        <EmptyState icon="mail" title="t" description="d" />
      </div>,
    );
    const classes = classesOf(container);
    const output = await compileCss(indexCss, classes);
    expect(classes.filter((name) => ruleOf(output, name) === null)).toEqual([]);
    expect(classes).toContain("fill-accent");
    expect(classes).toContain("stroke-surface");
  });
});
