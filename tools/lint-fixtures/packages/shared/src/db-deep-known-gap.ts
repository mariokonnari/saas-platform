// KNOWN GAP, not a control: a sibling-folder path into packages/db that does not spell "packages/db"
// ("../../db/src/x.js" from packages/shared/src). Text cannot tell it from a legitimate folder, and
// tsc accepts it when the project references the target. Decision note N18: the general "no relative
// import across workspaces" rule of the data foundation closes it. When that rule lands, this
// fixture must start failing, and its entry in tools/test/lint-boundaries.test.ts moves to the
// violations. Linted as "packages/shared/src/db-deep-known-gap.ts".
import a from "../../db/src/migrate.js";

export const all = [a];
