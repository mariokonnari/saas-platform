import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

// Going-public stop 3 (note N438): the production CSP has no 'unsafe-eval', and Zod 4 probes `Function("")` on its first object parse,
// which the browser reports as a violation. The web app turns the probe off before anything else runs. The browser half of this proof is
// apps/web/e2e-image/csp.spec.ts, through the running container (pnpm image).

const mainSource = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");

describe("Zod runs without its eval probe in the browser", () => {
  it("main.tsx imports zod-config.js before any other module", () => {
    const imports = mainSource.split("\n").filter((line) => line.startsWith("import "));
    expect(imports[0]).toBe('import "./zod-config.js";');
  });

  it("importing it turns jitless on in Zod's global configuration", async () => {
    // Control first: a fresh configuration has jitless unset in this test process, so the import is what sets it.
    expect(z.config().jitless).not.toBe(true);
    await import("../src/zod-config.js");
    expect(z.config().jitless).toBe(true);
  });

  it("schemas still parse with jitless on (the interpreter, not the compiled path)", async () => {
    await import("../src/zod-config.js");
    const schema = z.object({ email: z.string().min(3) });
    expect(schema.parse({ email: "a@b" })).toEqual({ email: "a@b" });
    expect(schema.safeParse({ email: 1 }).success).toBe(false);
  });
});
