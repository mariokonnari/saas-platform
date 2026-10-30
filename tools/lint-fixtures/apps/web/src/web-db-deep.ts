// Deliberate violations: apps/web may not import @saas/db in any shape. The existing
// boundary:web-db pattern already covers the deep forms, so each line gets that one message and
// not a second one from boundary:db-deep. Linted as "apps/web/src/web-db-deep.ts".

// expect: no-restricted-imports boundary:web-db static
import a from "@saas/db/dist/src/migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
// expect: no-restricted-imports boundary:web-db relative
import b from "../../../packages/db/src/migrate.js";
