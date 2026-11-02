// A deliberate violation: packages/shared reaching into packages/db by a sibling-folder path. Until the
// data foundation this was a known gap (note N18): no pattern can tell `../../db/src` from a legitimate
// folder, and `tsc -b` accepts it because the project references packages/db. The rule
// `boundary:relative-workspace` resolves the path and sees that it lands in another workspace.
// Linted as "packages/shared/src/relative-sibling-folder.ts".

// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace sibling-folder
import a from "../../db/src/migrate.js";

export const all = [a];
