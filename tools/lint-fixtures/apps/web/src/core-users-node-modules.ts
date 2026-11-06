// Deliberate violation: apps/web importing @saas/core through its node_modules path.
// Linted as "apps/web/src/core-users-node-modules.ts".

// expect: no-restricted-imports boundary:core-users node-modules
import a from "../../node_modules/@saas/core/dist/src/index.js";
