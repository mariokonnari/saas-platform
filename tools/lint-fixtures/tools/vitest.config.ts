// Control for `boundary:relative-workspace`: the same import one level up, for the tools workspace
// (tools/ is one folder deep, the apps and packages two). Linted as "tools/vitest.config.ts".
import { workspaceVitestConfig } from "../vitest.base.js";

export default workspaceVitestConfig("tools");
