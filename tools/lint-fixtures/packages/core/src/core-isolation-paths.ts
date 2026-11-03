// Deliberate violations: packages/core reaching into packages/db or an app by a path. A relative path is the
// relative-workspace rule's (note N18); a path into a node_modules folder is this boundary's.
// Linted as "packages/core/src/core-isolation-paths.ts".

// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import a from "../../db/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace relative
import b from "../../../apps/api/src/main.js";
// expect: no-restricted-imports boundary:core-isolation node-modules
import c from "../../node_modules/@saas/db/dist/src/index.js";
// expect: no-restricted-imports boundary:core-isolation node-modules
import d from "../../node_modules/@saas/api/dist/src/main.js";
