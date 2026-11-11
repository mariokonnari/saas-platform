import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkResolution,
  DATA_PACKAGES,
  DATA_WORKSPACE,
  resolvesFrom,
  workspaceDirs,
} from "../src/policy/driver-resolution.js";

// Assumption 18, as a permanent test (data foundation sub-step 2, landing table). Before this it was observed by
// hand on 2026-10-23 and nothing kept it true. The claim: no workspace except packages/db can resolve `pg` or
// `drizzle-orm`, so pnpm's strict resolution is a second guard behind the lint rule, and an app that imports the
// driver would fail at run time as well as at lint.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

// Every test below starts fresh `node` processes (one per workspace and data package, one after another), so its time is the cost of
// process spawns, which grows with the load of the other test files running in parallel. Measured in the whole tools workspace: up to
// 6419 ms, over Vitest's default 5000 ms (the open observation of 2026-11-06, closed in auth stop 7a, note N238). An explicit limit, as the
// other process and database tests have; the assertions are unchanged.
const PROCESS_TEST_TIMEOUT_MS = 60_000;

describe(
  "assumption 18: only packages/db can resolve the driver and the ORM",
  { timeout: PROCESS_TEST_TIMEOUT_MS },
  () => {
    it("finds the workspaces, and packages/db is one of them", () => {
      expect(workspaceDirs(repoRoot)).toEqual([
        "apps/api",
        "apps/ops",
        "apps/web",
        "apps/worker",
        "packages/core",
        "packages/db",
        "packages/shared",
        "tools",
      ]);
    });

    it("checks the driver and the ORM, both (a shorter list would quietly check less)", () => {
      expect([...DATA_PACKAGES]).toEqual(["pg", "drizzle-orm"]);
    });

    it("packages/db resolves both (the control: the check is able to say yes)", () => {
      for (const name of DATA_PACKAGES) {
        expect(resolvesFrom(path.join(repoRoot, DATA_WORKSPACE), name), name).toBe(true);
      }
    });

    it.each(workspaceDirs(repoRoot).filter((dir) => dir !== DATA_WORKSPACE))(
      "%s cannot resolve pg or drizzle-orm",
      (workspace) => {
        for (const name of DATA_PACKAGES) {
          expect(
            resolvesFrom(path.join(repoRoot, workspace), name),
            `${workspace} -> ${name}`,
          ).toBe(false);
        }
      },
    );

    it("the whole repository, in one report", () => {
      expect(checkResolution(repoRoot)).toEqual({ leaks: [], controlMisses: [] });
    });
  },
);

describe(
  "assumption 18: the check can fail (negative controls on a scratch folder, not the repository)",
  { timeout: PROCESS_TEST_TIMEOUT_MS },
  () => {
    function scratchWorkspace(link: boolean) {
      const root = mkdtempSync(path.join(os.tmpdir(), "saas-resolution-"));
      const dir = path.join(root, "app");
      mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      if (link) {
        // The shape `pnpm add pg` leaves behind: a link in the workspace's own node_modules.
        const real = path.dirname(
          path.join(repoRoot, "packages", "db", "node_modules", "pg", "package.json"),
        );
        symlinkSync(real, path.join(dir, "node_modules", "pg"), "junction");
      }
      return { dir, remove: () => rmSync(root, { recursive: true, force: true }) };
    }

    it("a workspace with the driver linked in resolves it", () => {
      const scratch = scratchWorkspace(true);
      try {
        expect(resolvesFrom(scratch.dir, "pg")).toBe(true);
      } finally {
        scratch.remove();
      }
    });

    it("a workspace without it does not (so the yes above is not a property of the folder)", () => {
      const scratch = scratchWorkspace(false);
      try {
        expect(resolvesFrom(scratch.dir, "pg")).toBe(false);
      } finally {
        scratch.remove();
      }
    });

    it("the reason the check asks a clean process: with the NODE_PATH a pnpm shim sets, an app resolves the driver", () => {
      // A finding of this sub-step: under vitest, tsc, eslint and drizzle-kit the hoisted folder is visible to
      // every package, so the strict-resolution guard holds for the running API and worker, not for tooling.
      const hoisted = path.join(repoRoot, "node_modules", ".pnpm", "node_modules");
      expect(resolvesFrom(path.join(repoRoot, "apps", "api"), "pg")).toBe(false);
      expect(resolvesFrom(path.join(repoRoot, "apps", "api"), "pg", hoisted)).toBe(true);
    });

    it("a folder that does not exist is an error, not a quiet 'not found'", () => {
      expect(() => resolvesFrom(path.join(repoRoot, "apps", "no-such-app"), "pg")).toThrow(
        /not a folder/,
      );
    });
  },
);
