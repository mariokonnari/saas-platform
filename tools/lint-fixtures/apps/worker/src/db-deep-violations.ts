// Deliberate violations: apps/worker importing a subpath of @saas/db. The same rule covers every
// service app, not only apps/api. Linted as "apps/worker/src/db-deep-violations.ts".

// expect: no-restricted-imports boundary:db-deep static
import a from "@saas/db/dist/src/jobs/runtime.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import b from "../../../packages/db/src/jobs/runtime.js";
// expect: no-restricted-syntax boundary:db-deep dynamic
export const c = await import("@saas/db/dist/src/jobs/runtime.js");
