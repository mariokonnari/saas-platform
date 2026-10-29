import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWeb, type BuildOutput } from "../support/build.js";
import { allowlist, fontProblems, fontsDir } from "../support/fonts.js";
import { indexCss, readStyle } from "../support/tailwind.js";

// Inter is vendored (decision note N98) and no SF font file may ship (ADR 0009 rule 3). Three things are
// proved: the vendored files are exactly the ones recorded; our @font-face says what it should; and the
// production build contains no font that is not on the allowlist, with controls that must fail.

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const fontFiles = readdirSync(fontsDir).filter((file) => file.endsWith(".woff2"));
const provenance = readFileSync(path.join(fontsDir, "PROVENANCE.md"), "utf8");

describe("the vendored Inter files", () => {
  it("are exactly the files on the allowlist, byte for byte", () => {
    expect(fontFiles.sort()).toEqual(Object.keys(allowlist).sort());
    for (const file of fontFiles) {
      expect(sha256(readFileSync(path.join(fontsDir, file))), file).toBe(allowlist[file]);
    }
  });

  it("are woff2 files", () => {
    for (const file of fontFiles) {
      expect(readFileSync(path.join(fontsDir, file)).subarray(0, 4).toString("latin1"), file).toBe(
        "wOF2",
      );
    }
  });

  it("carry the licence text, unchanged, and a provenance note that agrees with the allowlist", () => {
    const licence = readFileSync(path.join(fontsDir, "OFL.txt"), "utf8");
    expect(licence).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(sha256(licence)).toBe(
      "3b0a5fca3d17942cde889069889dedbbbd075e9b599968c82a95f4d944e9b345",
    );
    expect(provenance).toContain("@fontsource-variable/inter` 5.3.0");
    expect(provenance).toContain(
      "3b0a5fca3d17942cde889069889dedbbbd075e9b599968c82a95f4d944e9b345",
    );
    for (const [file, hash] of Object.entries(allowlist)) {
      expect(provenance, file).toContain(hash);
      expect(provenance, file).toContain(`\`${file}\``);
    }
  });
});

describe("our @font-face", () => {
  const css = readStyle("fonts.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((match) => match[1]!);
  const declaration = (face: string, name: string) =>
    new RegExp(`${name}:\\s*([^;]+);`).exec(face)?.[1]?.replace(/\s+/g, " ").trim();

  it("declares the three files, each once, as a variable woff2 under one family", () => {
    expect(faces).toHaveLength(3);
    const targets = faces.map(
      (face) => /url\("\.\.\/fonts\/([^"]+)"\)/.exec(declaration(face, "src") ?? "")?.[1],
    );
    expect(targets.sort()).toEqual(Object.keys(allowlist).sort());
    for (const face of faces) {
      expect(declaration(face, "font-family")).toBe('"Inter Variable"');
      expect(declaration(face, "font-weight")).toBe("100 900");
      expect(declaration(face, "font-style")).toBe("normal");
      expect(declaration(face, "src")).toMatch(/format\("woff2"\)$/);
    }
  });

  it("swaps (shows the fallback at once) and splits by unicode-range", () => {
    for (const face of faces) {
      expect(declaration(face, "font-display"), face).toBe("swap");
      expect(declaration(face, "unicode-range"), face).toMatch(/^U\+[0-9A-F-]+(, U\+[0-9A-F-]+)*$/);
    }
    const ranges = faces.map((face) => declaration(face, "unicode-range"));
    expect(new Set(ranges).size).toBe(3);
  });

  it("loads only from the vendored folder: no local(), no remote URL", () => {
    expect(css).not.toMatch(/local\(|https?:|\/\//);
  });

  it("is imported by the entry, and the stack names SF first, then Inter, then system-ui", () => {
    expect(indexCss).toContain('@import "./fonts.css";');
    const stack = /--font-sans:\s*([^;]+);/
      .exec(readStyle("tokens.css"))?.[1]
      ?.replace(/\s+/g, " ");
    expect(stack).toBe(
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", system-ui, sans-serif',
    );
  });
});

// Real builds of apps/web. The control builds add a stray file through `publicDir`, which Vite copies into
// the output as is, exactly where a careless commit of an SF file would end up.
describe("the font scan of the production build", () => {
  let production: BuildOutput;
  const scratch: string[] = [];
  const inter = path.join(fontsDir, "inter-latin-wght-normal.woff2");

  /** A build with the given extra files copied into the output. */
  async function buildWith(files: Record<string, Buffer>): Promise<BuildOutput> {
    const dir = mkdtempSync(path.join(tmpdir(), "saas-web-public-"));
    scratch.push(dir);
    for (const [name, data] of Object.entries(files)) writeFileSync(path.join(dir, name), data);
    return buildWeb({ publicDir: dir });
  }

  beforeAll(async () => {
    production = await buildWeb();
  }, 90_000);
  afterAll(() => {
    for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  });

  it("finds the three Inter files in the build, and nothing else is a font", () => {
    const fonts = production.files.filter((file) => /\.(woff2?|ttf|otf|eot)$/i.test(file));
    expect(fonts).toHaveLength(3);
    expect(fonts.map((file) => production.sha256.get(file)).sort()).toEqual(
      Object.values(allowlist).sort(),
    );
  });

  it("is clean", () => {
    expect(fontProblems(production)).toEqual([]);
  });

  it("control: a stray SF-Pro.woff2 in the build fails, by name and by hash", async () => {
    const output = await buildWith({
      "SF-Pro.woff2": Buffer.concat([Buffer.from("wOF2"), randomBytes(64)]),
    });
    expect(fontProblems(output)).toEqual([
      "SF-Pro.woff2: a font file that is not on the allowlist",
      "SF-Pro.woff2: named like an SF font",
    ]);
  }, 90_000);

  it("control: a modified Inter file in the build fails", async () => {
    const bytes = readFileSync(inter);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    const output = await buildWith({ "inter-latin-wght-normal.woff2": bytes });
    expect(fontProblems(output)).toEqual([
      "inter-latin-wght-normal.woff2: a font file that is not on the allowlist",
    ]);
  }, 90_000);

  it("control: an SF file renamed and with its hash added to the allowlist still fails by name", async () => {
    const sf = Buffer.concat([Buffer.from("wOF2"), randomBytes(64)]);
    const output = await buildWith({ "SF-Pro-Text.woff2": sf });
    const widened = { ...allowlist, "SF-Pro-Text.woff2": sha256(sf) };
    expect(fontProblems(output, widened)).toEqual([
      "SF-Pro-Text.woff2: named like an SF font",
      "allowlist entry SF-Pro-Text.woff2: named like an SF font",
    ]);
  }, 90_000);

  it("control: an SF file renamed to something innocent fails by hash", async () => {
    const output = await buildWith({
      "body.woff2": Buffer.concat([Buffer.from("wOF2"), randomBytes(64)]),
    });
    expect(fontProblems(output)).toEqual(["body.woff2: a font file that is not on the allowlist"]);
  }, 90_000);

  it("control: an SF file renamed to data.bin is still found, by the first four bytes", async () => {
    const output = await buildWith({
      "data.bin": Buffer.concat([Buffer.from("wOF2"), randomBytes(64)]),
    });
    expect(fontProblems(output)).toEqual(["data.bin: a font file that is not on the allowlist"]);
  }, 90_000);

  // The scan itself, without a build, for the shapes a build cannot easily produce.
  const synthetic = (files: Record<string, string>): BuildOutput => ({
    files: Object.keys(files),
    contents: new Map(Object.entries(files)),
    sha256: new Map(Object.entries(files).map(([name, text]) => [name, sha256(text)])),
    magic: new Map(Object.entries(files).map(([name, text]) => [name, text.slice(0, 4)])),
  });

  it("control: a font inlined as a data: URI fails", () => {
    const output = synthetic({
      "assets/index.css": "@font-face{src:url(data:font/woff2;base64,AAAA)}",
    });
    expect(fontProblems(output, {})).toEqual(["assets/index.css: a font inlined as a data: URI"]);
  });

  it("control: other font formats and SF names are all caught, and Inter's names are not", () => {
    const output = synthetic({
      "a/SFNS.ttf": "x",
      "b/sf mono.otf": "x",
      "c/SF_Symbols.eot": "x",
      "d/San Francisco.woff": "x",
      "assets/inter-latin-wght-normal-Ab12SfPr.woff2": "x",
      "assets/transformer.js": "x",
    });
    const named = fontProblems(output, {}).filter((problem) =>
      problem.endsWith("named like an SF font"),
    );
    expect(named.map((problem) => problem.split(":")[0])).toEqual([
      "a/SFNS.ttf",
      "b/sf mono.otf",
      "c/SF_Symbols.eot",
      "d/San Francisco.woff",
    ]);
  });

  it("control: an allowlisted font missing from the build is reported, so the scan cannot be vacuous", () => {
    const [name] = Object.keys(allowlist);
    const output = synthetic({ "assets/index.js": "" });
    expect(fontProblems(output)).toContain(
      `allowlisted ${name!} is not in the build (the scan would prove nothing)`,
    );
  });
});
