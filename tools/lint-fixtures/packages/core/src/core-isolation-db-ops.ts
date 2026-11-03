// Deliberate violations: packages/core importing the data layer or an app, in every import form. It is server-side
// infrastructure only (ADR 0007 amendment of 2026-11-02, note N145). Linted as "packages/core/src/core-isolation-db-ops.ts".

// expect: no-restricted-imports boundary:core-isolation static
import { a } from "@saas/db/ops";
// expect: no-restricted-syntax boundary:core-isolation dynamic
export const b = await import("@saas/db/ops");
// expect: no-restricted-syntax boundary:core-isolation require
export const c = require("@saas/db/ops");
