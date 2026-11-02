// Control for `boundary:relative-workspace`: every workspace's vitest.config.ts imports the root
// vitest.base.ts by a relative path, and that is legal. Linted as "apps/api/vitest.config.ts" (a real
// file: the fixture only borrows its path); the meta-test asserts it produces no message.
import { workspaceVitestConfig } from "../../vitest.base.js";

export default workspaceVitestConfig("api");
