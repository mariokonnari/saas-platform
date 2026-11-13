import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SPA_HEADERS } from "../vite.env.js";
import { serveBare, serveDev, servePreview, type Served } from "./support/serve.js";

// Referrer-Policy no-referrer for the SPA (auth stop 7a; ADR 0013 D1 rule 2 and the landing row of note N205): a <meta> in index.html,
// which works on any host, and the header on the dev and preview servers. The production host's header is the hosting step.
// The control is a bare Vite server, which must send no such header: so the header is ours, not Vite's default.

const NO_REFERRER_META = /<meta\s+name="referrer"\s+content="no-referrer"\s*\/?>/;

/** The meta must be in the head, before any script or link that could start a request. */
function referrerMetaProblem(html: string): string | null {
  const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1];
  if (head === undefined) return "no head";
  const meta = head.search(NO_REFERRER_META);
  if (meta === -1) return "no referrer meta in the head";
  const firstRequest = head.search(/<(script|link)\b/);
  if (firstRequest !== -1 && firstRequest < meta) return "a script or link comes before the meta";
  return null;
}

describe("the meta tag in index.html", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  it("is in the head, before anything that loads", () => {
    expect(referrerMetaProblem(html)).toBeNull();
  });

  it("control: the same file without the meta, or with a weaker policy, is refused", () => {
    expect(referrerMetaProblem(html.replace(NO_REFERRER_META, ""))).toBe(
      "no referrer meta in the head",
    );
    expect(referrerMetaProblem(html.replace('content="no-referrer"', 'content="origin"'))).toBe(
      "no referrer meta in the head",
    );
    expect(referrerMetaProblem(html.replace("<head>", '<head><script src="/x.js"></script>'))).toBe(
      "a script or link comes before the meta",
    );
  });
});

describe("what the servers send", () => {
  let dev: Served;
  let preview: Served;
  let bare: Served;
  beforeAll(async () => {
    [dev, preview, bare] = await Promise.all([serveDev(), servePreview(), serveBare()]);
  }, 120_000);
  afterAll(async () => {
    await Promise.all([dev?.close(), preview?.close(), bare?.close()]);
  });

  it("the header the config adds is exactly no-referrer", () => {
    expect(SPA_HEADERS).toEqual({ "Referrer-Policy": "no-referrer" });
  });

  // In development Vite injects its own client script at the top of the head, before our meta; that script is same-origin and the header
  // already covers the page, so here the meta's presence is checked. The order is checked on the source file and on the built page.
  it.each(["/", "/verify", "/login", "/sign-up", "/account"])(
    "the dev server sends the header and the meta on %s",
    async (path) => {
      const response = await fetch(`${dev.origin}${path}`);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(NO_REFERRER_META.test(await response.text())).toBe(true);
    },
  );

  it.each(["/", "/verify"])(
    "the built app, as preview serves it, has the header and the meta on %s",
    async (path) => {
      const response = await fetch(`${preview.origin}${path}`);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(referrerMetaProblem(await response.text())).toBeNull();
    },
  );

  it("control: a bare Vite server sends no Referrer-Policy, so the header above is ours", async () => {
    const response = await fetch(`${bare.origin}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBeNull();
  });
});
