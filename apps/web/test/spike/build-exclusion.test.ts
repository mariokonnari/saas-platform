import { describe, expect, it } from "vitest";
import { buildWeb, filesContaining, type BuildOutput } from "../support/build.js";

// The spike page (spike.html and src/spike/main.tsx) is dev only. It is outside the production build by
// configuration, not by a branch in the code: Vite builds index.html and nothing imports the spike. The
// proof builds the real app, then scans the output for the page's name and for its unique marker. The
// control builds again with spike.html added to the input and must find both, so the scan is shown able
// to fail. Assumption 32's check, first form (the /design page repeats it in step d3).

const MARKER = "spike-page-marker-5d1c9e";
const BUILD_TIMEOUT_MS = 120_000;

let production: BuildOutput;
let withSpike: BuildOutput;

describe("the spike page is not in the production build", () => {
  it(
    "the real build has no spike file, no marker and no reference to the page",
    async () => {
      production = await buildWeb();
      expect(production.files).toContain("index.html");
      expect(production.files.filter((file) => file.endsWith(".html"))).toEqual(["index.html"]);
      expect(filesContaining(production, MARKER)).toEqual([]);
      expect(filesContaining(production, "spike")).toEqual([]);
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "negative control: the same build with spike.html in the input DOES contain the page and its marker",
    async () => {
      withSpike = await buildWeb({ extraInputs: ["spike.html"] });
      expect(withSpike.files).toContain("spike.html");
      expect(filesContaining(withSpike, MARKER).length).toBeGreaterThan(0);
      expect(filesContaining(withSpike, "spike").length).toBeGreaterThan(0);
    },
    BUILD_TIMEOUT_MS,
  );

  it("the production build still contains the placeholder app, so an empty scan is not an empty build", () => {
    const text = [...production.contents.values()].join("\n");
    expect(text).toContain("Scaffold placeholder");
  });
});
