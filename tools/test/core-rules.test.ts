import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  coreManifestProblems,
  coreSourceFiles,
  passwordBoundsProblems,
  coreScanFiles,
  importSpecifiers,
  reachesDbOrApp,
  scanConsole,
  scanCore,
  scanCoreIsolation,
} from "../src/policy/core-rules.js";

// packages/core (jobs-and-email sub-step 4, ADR 0007 amendment of 2026-11-02): server-side infrastructure that imports
// nothing from packages/db or an app, and no console.log in server code. These scans are the second guard behind the
// lint tags (tools/test/lint-boundaries.test.ts proves those on fixtures). Each rule has violating samples that must be
// flagged and legitimate ones that must not (the controls), and the real tree must be clean. The samples are in-memory
// strings: nothing violating exists in the repository.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const CORE_FILE = "packages/core/src/logging/logger.ts";

describe("importSpecifiers", () => {
  it("finds every import form", () => {
    const source = [
      'import a from "one";',
      'import type { B } from "two";',
      'export { c } from "three";',
      'export * from "four";',
      'const d = await import("five");',
      'const e = require("six");',
      'import f = require("seven");',
      'import "eight";',
      "const g = await import(`nine`);",
    ].join("\n");
    expect(importSpecifiers(source).map((s) => s.specifier)).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
    ]);
  });

  it("ignores a specifier inside a comment", () => {
    expect(importSpecifiers('// import a from "@saas/db";\n/* require("@saas/api") */')).toEqual(
      [],
    );
  });
});

describe("isolation: packages/core imports nothing from packages/db or an app", () => {
  it.each([
    'import { x } from "@saas/db";',
    'import type { X } from "@saas/db/ops";',
    'export * from "@saas/api";',
    'const w = await import("@saas/worker");',
    'const o = require("@saas/ops");',
    'import web = require("@saas/web");',
    'import x from "../../db/src/index.js" ; import y from "../../../packages/db/src/x.js";',
    'import z from "../../../apps/api/src/main.js";',
    'import n from "../../node_modules/@saas/db/dist/index.js";',
  ])("flags %s", (text) => {
    expect(scanCoreIsolation(CORE_FILE, text).length).toBeGreaterThan(0);
  });

  it.each([
    'import pino from "pino";',
    'import { hostname } from "node:os";',
    'import { logLevelSchema } from "@saas/shared";',
    'import a from "@saas/dbx";',
    'import b from "@saas/api-client";',
    'import c from "@saas/webhook";',
    'import d from "./logger.js";',
    'import e from "../test/helper.js";',
    '// import { x } from "@saas/db";',
  ])("does not flag %s", (text) => {
    expect(scanCoreIsolation(CORE_FILE, text)).toEqual([]);
  });

  it("reachesDbOrApp: the names and paths of the data layer and the apps, and nothing else", () => {
    for (const yes of [
      "@saas/db",
      "@saas/db/ops",
      "@saas/api",
      "@saas/worker",
      "@saas/ops",
      "@saas/web",
      "../../packages/db/src/x.js",
      "../apps/api/src/main.js",
    ]) {
      expect(reachesDbOrApp(yes), yes).toBe(true);
    }
    for (const no of [
      "@saas/shared",
      "@saas/core",
      "pino",
      "node:os",
      "./a.js",
      "@saas/dbx",
      "@saas/webhook",
    ]) {
      expect(reachesDbOrApp(no), no).toBe(false);
    }
  });

  it("the manifest of packages/core lists neither the data layer nor an app; a manifest that does is flagged (control)", () => {
    const manifest = JSON.parse(read("packages/core/package.json")) as Parameters<
      typeof coreManifestProblems
    >[0];
    expect(coreManifestProblems(manifest)).toEqual([]);
    // pino (logging, N145), nodemailer (the SMTP transport, decision D5 / N147, pinned to 10.1.7 after the probe of N179) and the
    // shared workspace (the password length bounds, the owner's option A, note N212).
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([
      "@saas/shared",
      "nodemailer",
      "pino",
    ]);
    expect(manifest.dependencies?.["nodemailer"]).toBe("10.1.7");
    expect(
      coreManifestProblems({ dependencies: { pino: "10.4.0", "@saas/db": "workspace:*" } }),
    ).toEqual(["dependencies lists @saas/db"]);
    expect(coreManifestProblems({ devDependencies: { "@saas/api": "workspace:*" } })).toEqual([
      "devDependencies lists @saas/api",
    ]);
  });

  it("apps MAY import core: the API and the worker list it and import it (the control that the scan reads the right place)", () => {
    for (const app of ["api", "worker"]) {
      const manifest = JSON.parse(read(`apps/${app}/package.json`)) as {
        dependencies: Record<string, string>;
      };
      expect(manifest.dependencies["@saas/core"], app).toBe("workspace:*");
      expect(read(`apps/${app}/src/main.ts`), app).toContain('from "@saas/core"');
    }
  });
});

describe("console: no console.log in server code, console.error only in main.ts", () => {
  const API_FILE = "apps/api/src/app.ts";
  it.each([
    'console.log("x");',
    "console.info(a);",
    "console.debug(a);",
    "console.warn(a);",
    "console.trace();",
    "console.dir(a);",
    "console.table(a);",
    'console["log"]("x");',
    'console?.log("x");',
    "  console\n    .log(a);",
  ])("flags %s", (text) => {
    expect(scanConsole(API_FILE, text).length).toBeGreaterThan(0);
    expect(scanConsole("apps/worker/src/main.ts", text).length).toBeGreaterThan(0);
    expect(scanConsole("packages/core/src/x.ts", text).length).toBeGreaterThan(0);
  });

  it.each([
    "logger.log(a);",
    "const logs = 1; log(a);",
    "other.console.log(a);",
    "// console.log(a);",
    "/* console.warn(a) */",
  ])("does not flag %s", (text) => {
    expect(scanConsole(API_FILE, text)).toEqual([]);
  });

  it("console.error is allowed in an app's main.ts and nowhere else", () => {
    const text = 'console.error("invalid configuration");';
    expect(scanConsole("apps/api/src/main.ts", text)).toEqual([]);
    expect(scanConsole("apps/worker/src/main.ts", text)).toEqual([]);
    expect(scanConsole("apps/api/src/app.ts", text)).toHaveLength(1);
    expect(scanConsole("apps/worker/src/handlers.ts", text)).toHaveLength(1);
    expect(scanConsole("packages/core/src/index.ts", text)).toHaveLength(1);
    expect(scanConsole("apps/api/src/sub/main.ts", text)).toHaveLength(1);
  });
});

describe("the real tree", () => {
  it("is clean", () => {
    expect(scanCore(repoRoot)).toEqual([]);
  });

  it("reads a real list of files (so an empty list cannot pass), and the one console.error that exists is in a main.ts", () => {
    const files = coreScanFiles(repoRoot);
    for (const expected of [
      "packages/core/src/logging/logger.ts",
      "packages/core/src/shutdown.ts",
      "packages/core/test/logger.test.ts",
    ]) {
      expect(files.isolation).toContain(expected);
    }
    for (const expected of [
      "apps/api/src/main.ts",
      "apps/worker/src/main.ts",
      "packages/core/src/index.ts",
    ]) {
      expect(files.console).toContain(expected);
    }
    expect(read("apps/api/src/main.ts")).toContain("console.error(");
    expect(read("apps/worker/src/main.ts")).toContain("console.error(");
  });

  it("a real file copied with a violation added is flagged: a db import in the logger, a console.log in the API, a console.error in the worker", () => {
    const logger = "packages/core/src/logging/logger.ts";
    expect(
      scanCoreIsolation(logger, `import { createDatabase } from "@saas/db";\n${read(logger)}`),
    ).toHaveLength(1);
    const app = "apps/api/src/app.ts";
    expect(scanConsole(app, `${read(app)}\nconsole.log("debug");\n`)).toHaveLength(1);
    const worker = "apps/worker/src/handlers.ts";
    expect(scanConsole(worker, `${read(worker)}\nconsole.error("debug");\n`)).toHaveLength(1);
  });
});

describe("the password length bounds are defined once, in packages/shared (note N212)", () => {
  const POLICY = "packages/core/src/password/policy.ts";
  const OK =
    'import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";\nif (n < PASSWORD_MIN_CODE_POINTS) x();';

  it("accepts a policy that imports them", () => {
    expect(passwordBoundsProblems([{ file: POLICY, source: OK }])).toEqual([]);
  });

  it.each([
    [
      "a constant of its own in constants.ts",
      "packages/core/src/password/constants.ts",
      "export const PASSWORD_MIN_CODE_POINTS = 12;",
    ],
    [
      "the maximum as a let",
      "packages/core/src/password/other.ts",
      "let PASSWORD_MAX_CODE_POINTS = 128;",
    ],
    ["the minimum as a literal in the policy", POLICY, `${OK}\nif (n < 12) y();`],
    ["the maximum as a literal in the policy", POLICY, `${OK}\nif (n > 128) y();`],
    [
      "a policy that imports them from somewhere else",
      POLICY,
      'import { PASSWORD_MIN_CODE_POINTS } from "./constants.js";',
    ],
  ])("flags %s", (_name, file, source) => {
    expect(passwordBoundsProblems([{ file, source }]).length).toBeGreaterThan(0);
  });

  it("ignores a comment that names the numbers, and a longer number", () => {
    expect(
      passwordBoundsProblems([
        { file: POLICY, source: `${OK}\n// between 12 and 128\nconst a = 1024;` },
      ]),
    ).toEqual([]);
  });

  it("the real packages/core defines no bound of its own, and reads real files", () => {
    const files = coreSourceFiles(repoRoot);
    expect(files.map((f) => f.file)).toContain(POLICY);
    expect(passwordBoundsProblems(files)).toEqual([]);
  });

  it("the real manifests: core depends on shared as a workspace package, and shared does not depend on core (no cycle)", () => {
    const manifest = (name: string) =>
      JSON.parse(read(`packages/${name}/package.json`)) as Record<
        string,
        Record<string, string> | undefined
      >;
    expect(manifest("core")["dependencies"]?.["@saas/shared"]).toBe("workspace:*");
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      expect(manifest("shared")[field]?.["@saas/core"]).toBeUndefined();
    }
  });
});
