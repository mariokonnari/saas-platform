// Deliberate violations: packages/shared importing @saas/core. Only the server apps may (ADR 0007 amendment of 2026-11-02, note N145).
// Linted as "packages/shared/src/core-users-violations.ts".

// expect: no-restricted-imports boundary:core-users static
import { a } from "@saas/core";
// expect: no-restricted-syntax boundary:core-users dynamic
export const b = await import("@saas/core");
// expect: no-restricted-syntax boundary:core-users require
export const c = require("@saas/core");
