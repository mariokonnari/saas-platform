// Deliberate violations of `boundary:relative-workspace` (decision note N18): apps/api reaching into
// another workspace by a relative path, in every import form and path shape. Linted by
// tools/test/lint-boundaries.test.ts as "apps/api/src/relative-workspace-violations.ts".
// Each "expect" comment names the rule, the tag and the form that must flag the next line.

// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace static
import a from "../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace type-only
import type { B } from "../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace inline-type
import { type C } from "../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace reexport
export { D } from "../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace reexport-all
export * from "../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace dynamic
export const e = await import("../../../packages/shared/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace dynamic-template
export const f = await import(`../../../packages/shared/src/index.js`);
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace require
export const g = require("../../../packages/shared/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace require-template
export const h = require(`../../../packages/shared/src/index.js`);
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace import-equals
import i = require("../../../packages/shared/src/index.js");
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace import-type
export type J = import("../../../packages/shared/src/index.js").K;
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace backslash
import l from "..\\..\\..\\packages\\shared\\src\\index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace folder
import m from "../../../packages/shared/";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace dot-segments
import n from "./sub/../../../../packages/shared/src/index.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace sibling-folder
import o from "../../web/src/main.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace sibling-prefix
import p from "../../api-x/src/x.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace case-variant
import q from "../../WEB/src/main.js";
// expect: workspace/no-cross-workspace-relative-import boundary:relative-workspace leaves-repository
import r from "../../../../elsewhere/x.js";
