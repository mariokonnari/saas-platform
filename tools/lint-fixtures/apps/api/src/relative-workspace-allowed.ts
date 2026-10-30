// Control for `boundary:relative-workspace`: relative imports that must NOT be flagged. Linted as
// "apps/api/src/relative-workspace-allowed.ts"; the meta-test asserts it produces no message.
import local from "./local.js";
import parent from "../parent.js";
import sibling from "../test/support.js"; // another folder of the same workspace
import itself from "../../api/src/self.js"; // reaches its own workspace by its own name
import workspaceRoot from "..";
import root from "../../../vitest.base.js"; // a file of the repository root belongs to no workspace
import docs from "../../../docs/readme.js"; // a root folder that is not a workspace
import nested from "../../node_modules/x/index.js"; // `apps/node_modules` is not a workspace
import shared from "@saas/shared"; // a package name is never a relative path
import lookalike from "./.hidden/x.js";

export const all = [local, parent, sibling, itself, workspaceRoot, root, docs, nested, shared, lookalike];
