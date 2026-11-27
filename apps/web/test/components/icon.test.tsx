// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Icon, ICON_NAMES, ICON_STROKE_WIDTH } from "../../src/components/icon.js";
import { setup } from "../support/dom.js";

// Icons (step d3c, decision note N102): stroke width 1.5, hidden unless they carry a meaning, one closed set,
// and the icon library imported in one file.

const srcDir = path.join(import.meta.dirname, "../../src");

describe("a decorative icon", () => {
  it("is hidden from assistive technology, has no role, and has the stroke width 1.5", () => {
    const { container } = setup(<Icon name="check" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("role")).toBeNull();
    expect(svg.getAttribute("aria-label")).toBeNull();
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
    expect(ICON_STROKE_WIDTH).toBe(1.5);
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("every icon in the set renders an svg with the same stroke width and size", () => {
    for (const name of ICON_NAMES) {
      const { container, unmount } = setup(<Icon name={name} />);
      const svg = container.querySelector("svg")!;
      expect(svg, name).toBeTruthy();
      expect(svg.getAttribute("stroke-width"), name).toBe("1.5");
      expect(svg.getAttribute("class"), name).toContain("h-4 w-4");
      unmount();
    }
  });

  it("only the loading icon spins", () => {
    for (const name of ICON_NAMES) {
      const { container, unmount } = setup(<Icon name={name} />);
      expect(
        container.querySelector("svg")!.getAttribute("class")!.includes("animate-spin"),
        name,
      ).toBe(name === "loading");
      unmount();
    }
  });
});

describe("the two sizes (orgs-and-invites stop 1)", () => {
  /** Our classes on the svg, without the marker classes the icon library adds itself (lucide, lucide-<name>). */
  const ours = (svg: Element) =>
    svg
      .getAttribute("class")!
      .split(" ")
      .filter((name) => !/^lucide(-|$)/.test(name))
      .join(" ");

  it("small is the default, 16px; large is 24px, for the empty state; nothing else exists", () => {
    const small = setup(<Icon name="mail" />).container.querySelector("svg")!;
    expect(ours(small)).toBe("h-4 w-4 shrink-0");
    const large = setup(<Icon name="mail" size="large" />).container.querySelector("svg")!;
    expect(ours(large)).toBe("h-6 w-6 shrink-0");
    const spinning = setup(<Icon name="loading" size="large" />).container.querySelector("svg")!;
    expect(ours(spinning)).toBe("h-6 w-6 shrink-0 animate-spin");
  });

  it("control: a size outside the two is a compile error", () => {
    // @ts-expect-error "huge" is not a size.
    const element = <Icon name="mail" size="huge" />;
    expect(element).toBeTruthy();
  });
});

describe("an icon that carries a meaning", () => {
  it("is an image with a name, and is not hidden", () => {
    setup(<Icon name="alert" label="Payment failed" />);
    const image = screen.getByRole("img", { name: "Payment failed" });
    expect(image.getAttribute("aria-hidden")).toBeNull();
    expect(image.getAttribute("stroke-width")).toBe("1.5");
  });

  it("control: an empty label is refused (leave it out for a decorative icon)", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => setup(<Icon name="alert" label="  " />)).toThrow("must not be empty");
    vi.restoreAllMocks();
  });
});

describe("the set", () => {
  it("is closed: adding an icon is a deliberate change to icon.tsx and to this list", () => {
    expect(ICON_NAMES).toEqual(["alert", "check", "loading", "mail", "plus"]);
  });

  it("control: a name outside the set is a compile error", () => {
    // @ts-expect-error "trash" is not in the set.
    const element = <Icon name="trash" />;
    expect(element).toBeTruthy();
  });

  it("the icon library is imported by components/icon.tsx and by nothing else under src", () => {
    const files = readdirSync(srcDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
      .map((entry) => path.join(entry.parentPath, entry.name));
    const importing = files
      .filter((file) =>
        /from\s+["']lucide-react|import\s+["']lucide-react|require\(["']lucide-react/.test(
          readFileSync(file, "utf8"),
        ),
      )
      .map((file) => path.relative(srcDir, file).split(path.sep).join("/"));
    expect(files.length).toBeGreaterThan(10);
    expect(importing).toEqual(["components/icon.tsx"]);
  });
});
