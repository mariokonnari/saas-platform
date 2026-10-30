// Deliberate violations: the tests of packages/db are outside the in-package raw-SQL rules, but
// not outside the dependency boundaries: they may never import apps/ops or tools/. This proves
// the `packages-db` profile, which the `packages-db-src` profile otherwise shadows in the fixtures.
// Linted as "packages/db/test/imports-ops-and-tools.ts".

// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
// expect: no-restricted-imports boundary:tools static
import b from "@saas/tools";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-syntax boundary:ops dynamic
export const c = await import("../../../apps/ops/src/index.js");
