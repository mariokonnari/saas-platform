// Deliberate violations: apps/ops importing a subpath of @saas/db. apps/ops may import the public
// entry (see allowed-imports.ts), nothing deeper. Linted as "apps/ops/src/db-deep-violations.ts".

// expect: no-restricted-imports boundary:db-deep static
import a from "@saas/db/dist/src/migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import b from "../../../packages/db/src/migrate.js";
// expect: no-restricted-syntax boundary:db-deep require
export const c = require("@saas/db/dist/src/migrate.js");
// apps/ops may import @saas/db/ops itself (db-ops-allowed.ts), and nothing below it.
// expect: no-restricted-imports boundary:db-deep ops-subpath
import d from "@saas/db/ops/migrate.js";
// expect: no-restricted-imports boundary:db-deep ops-trailing-slash
import e from "@saas/db/ops/";
