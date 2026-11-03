// Deliberate violations: packages/core importing the data layer or an app, in every import form. It is server-side
// @saas/ops is ALSO banned everywhere by boundary:ops (nothing imports apps/ops), so each line has both messages.
// infrastructure only (ADR 0007 amendment of 2026-11-02, note N145). Linted as "packages/core/src/core-isolation-ops.ts".

// expect: no-restricted-imports boundary:core-isolation static
// expect: no-restricted-imports boundary:ops static
import { a } from "@saas/ops";
// expect: no-restricted-syntax boundary:core-isolation dynamic
// expect: no-restricted-syntax boundary:ops dynamic
export const b = await import("@saas/ops");
// expect: no-restricted-syntax boundary:core-isolation require
// expect: no-restricted-syntax boundary:ops require
export const c = require("@saas/ops");
