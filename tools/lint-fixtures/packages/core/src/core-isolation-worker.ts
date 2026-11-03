// Deliberate violations: packages/core importing the data layer or an app, in every import form. It is server-side
// infrastructure only (ADR 0007 amendment of 2026-11-02, note N145). Linted as "packages/core/src/core-isolation-worker.ts".

// expect: no-restricted-imports boundary:core-isolation static
import { a } from "@saas/worker";
// expect: no-restricted-syntax boundary:core-isolation dynamic
export const b = await import("@saas/worker");
// expect: no-restricted-syntax boundary:core-isolation require
export const c = require("@saas/worker");
