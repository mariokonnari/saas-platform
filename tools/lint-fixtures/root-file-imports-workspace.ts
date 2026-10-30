// A file of the repository root reaching into a workspace by a relative path is flagged too: the root is
// not a workspace, and nothing there may bypass a package's `exports` either. Linted as
// "root-file-imports-workspace.ts" (a path at the repository root).
import ok from "./vitest.base.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace root-to-workspace
import bad from "./apps/api/src/app.js";

export const all = [ok, bad];
