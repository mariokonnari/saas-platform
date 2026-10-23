// Deliberate violations: the spike folder of packages/db may not import apps/ops either.
// Linted as "packages/db/spike/imports-ops.ts".

// expect: no-restricted-imports boundary:ops static
import a from "@saas/ops";
