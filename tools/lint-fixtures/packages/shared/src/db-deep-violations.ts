// Deliberate violations: packages/shared is covered by the default profile, which carries the same
// rule. Linted as "packages/shared/src/db-deep-violations.ts".

// expect: no-restricted-imports boundary:db-deep static
import a from "@saas/db/dist/src/migrate.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import b from "../../../packages/db/src/migrate.js";
