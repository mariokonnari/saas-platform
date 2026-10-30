// Deliberate violations: packages/shared (and tools/) fall under the default profile, which is the
// only profile that applies to them. Found by a mutation of the real config (sub-step F): once api,
// worker and ops got a profile of their own, nothing proved the default profile's driver, ops and
// tools boundaries any more. Linted as "packages/shared/src/default-profile-violations.ts".

// expect: no-restricted-imports boundary:driver static
import a from "pg";
// expect: no-restricted-syntax boundary:driver dynamic
export const b = await import("drizzle-orm");
// expect: no-restricted-imports boundary:ops static
import c from "@saas/ops";
// expect: no-restricted-imports boundary:tools static
import d from "@saas/tools";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:tools relative
import e from "../../../tools/src/index.js";
