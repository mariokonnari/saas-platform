import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The spike's dependency policy (brief, "Sub-step d2"): exact pins, no ranges, and the version the spike
// was run against. A caret or a tilde would let a new React Aria version change the behaviour that the
// criteria proved, without a test noticing.

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"),
) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
const all = { ...manifest.dependencies, ...manifest.devDependencies };

const PINNED = {
  "react-aria-components": "1.22.1",
  jsdom: "30.1.3",
  "@testing-library/react": "16.3.3",
  "@testing-library/dom": "10.4.2",
  "@testing-library/user-event": "14.6.8",
  "axe-core": "4.14.0",
} as const;

function rangeProblems(versions: Record<string, string>): string[] {
  return Object.entries(versions)
    .filter(([name, version]) => /^[~^<>=*]|\sx\b|\|\|/.test(version) && !name.startsWith("@saas/"))
    .map(([name, version]) => `${name}: "${version}" is a range`);
}

describe("spike dependencies are pinned exactly", () => {
  it.each(Object.entries(PINNED))("%s is %s", (name, version) => {
    expect(all[name]).toBe(version);
  });

  it("no dependency of apps/web is a range", () => {
    expect(rangeProblems(all)).toEqual([]);
  });

  it("negative control: a caret on react-aria-components is reported", () => {
    expect(rangeProblems({ ...all, "react-aria-components": "^1.22.1" })).toEqual([
      'react-aria-components: "^1.22.1" is a range',
    ]);
  });
});
