import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWeb, filesContaining, type BuildOutput } from "../support/build.js";
import { serveBare, serveDev, servePreview, type Served } from "../support/serve.js";

// The /design page is dev only (decision note N99, assumption 32). It is outside the production build by
// configuration: Vite builds index.html and nothing imports the page. There is no route code: Vite's own HTML
// fallback serves /design from design.html (finding F-D1). Three proofs, each with a control that must find the
// page, so the scan is shown able to fail: the production build, the dev server, and `vite preview` (what
// production would serve).

const MARKER = "design-page-marker-7b3f0a";
const TIMEOUT_MS = 120_000;

const get = async (origin: string, path: string) => {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, text: await response.text() };
};

describe("the page is not in the production build", () => {
  let production: BuildOutput;
  let withDesign: BuildOutput;

  beforeAll(async () => {
    production = await buildWeb();
    withDesign = await buildWeb({ extraInputs: ["design.html"] });
  }, TIMEOUT_MS);

  it("the real build has one html file, no design file, no marker and no reference to the page", () => {
    expect(production.files).toContain("index.html");
    expect(production.files.filter((file) => file.endsWith(".html"))).toEqual(["index.html"]);
    expect(production.files.filter((file) => /design/i.test(file))).toEqual([]);
    expect(filesContaining(production, MARKER)).toEqual([]);
    expect(filesContaining(production, "design-page")).toEqual([]);
    expect(filesContaining(production, "Design foundation")).toEqual([]);
  });

  it("negative control: the same build with design.html in the input DOES contain the page and its marker", () => {
    expect(withDesign.files).toContain("design.html");
    expect(filesContaining(withDesign, MARKER).length).toBeGreaterThan(0);
    expect(filesContaining(withDesign, "Design foundation")).toContain("design.html");
  });

  it("the production build holds nothing of the identity preview: no preview class, and no use of the indigo primitive (orgs-and-invites stop 1)", () => {
    expect(filesContaining(production, "identity-b")).toEqual([]);
    expect(filesContaining(production, "var(--indigo-700)")).toEqual([]);
    // Stated limit: the primitive itself is declared in tokens.css, so its unused declaration ships until approval.
    expect(filesContaining(production, "--indigo-700:").length).toBe(1);
  });

  it("control: the build with design.html in the input does hold the preview class and its use of the primitive", () => {
    expect(filesContaining(withDesign, "identity-b").length).toBeGreaterThan(0);
    expect(filesContaining(withDesign, "var(--indigo-700)").length).toBeGreaterThan(0);
  });

  it("the production build still contains the app (the sign-up screen of stop 7a), so an empty scan is not an empty build", () => {
    expect([...production.contents.values()].join("\n")).toContain("Create your account");
  });
});

describe("the dev server answers /design with the page", () => {
  let dev: Served;
  beforeAll(async () => {
    dev = await serveDev();
  }, TIMEOUT_MS);
  afterAll(() => dev.close());

  it("/design is design.html, and its script is the page's entry", async () => {
    const page = await get(dev.origin, "/design");
    expect(page.status).toBe(200);
    expect(page.text).toContain("<title>Design foundation</title>");
    expect(page.text).toContain("/src/design-page/main.tsx");
  });

  it("the page's code is served and carries the marker", async () => {
    const code = await get(dev.origin, "/src/design-page/DesignPage.tsx");
    expect(code.status).toBe(200);
    expect(code.text).toContain(MARKER);
  });

  it("control: / is still the app, not the page", async () => {
    const app = await get(dev.origin, "/");
    expect(app.text).toContain("/src/main.tsx");
    expect(app.text).not.toContain("design-page");
    expect(app.text).not.toContain("Design foundation");
  });
});

// Finding F-D1. The plan assumed a plugin was needed to make /design work. It is not: Vite 8's HTML fallback
// serves /design from design.html on its own (it tries the path plus ".html"). This test keeps that true on a
// bare Vite server, with no plugin and none of the app's configuration. If a Vite upgrade stops doing it, it
// fails, and a route becomes necessary.
describe("what Vite does on its own with /design (no plugin, no app config)", () => {
  let bare: Served;
  beforeAll(async () => {
    bare = await serveBare();
  }, TIMEOUT_MS);
  afterAll(() => bare.close());

  it("serves /design from design.html already", async () => {
    expect((await get(bare.origin, "/design")).text).toContain("<title>Design foundation</title>");
  });
});

describe("vite preview, which is what production serves, shows the app at /design", () => {
  let preview: Served;
  let control: Served;
  beforeAll(async () => {
    preview = await servePreview();
    control = await servePreview({ extraInputs: ["design.html"] });
  }, TIMEOUT_MS);
  afterAll(async () => {
    await preview.close();
    await control.close();
  });

  it("/design and /design.html answer with exactly the document that / answers, and not the page", async () => {
    const root = await get(preview.origin, "/");
    expect(root.status).toBe(200);
    expect(root.text).not.toContain("Design foundation");
    for (const path of ["/design", "/design/", "/design.html"]) {
      const answer = await get(preview.origin, path);
      expect(answer.text, path).toBe(root.text);
    }
  });

  // Vite preview serves a clean URL from a file of the same name (/design from design.html), with no plugin
  // involved. So the only thing that keeps /design from the page in production is that design.html is not in
  // the build, which the scan above proves. This control shows the preview check can see the page.
  it("control: a build that includes design.html shows the page at /design and /design.html", async () => {
    for (const path of ["/design", "/design.html"]) {
      const page = await get(control.origin, path);
      expect(page.text, path).toContain("<title>Design foundation</title>");
    }
    const script = /src="(\/assets\/[^"]+\.js)"/.exec(
      (await get(control.origin, "/design")).text,
    )?.[1];
    expect(script).toBeDefined();
    expect((await get(control.origin, script!)).text).toContain(MARKER);
    expect((await get(control.origin, "/")).text).not.toContain("Design foundation");
  });
});
