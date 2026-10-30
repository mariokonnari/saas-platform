// What `boundary:relative-workspace` cannot see, because it reads syntax and resolves only a plain
// relative specifier (note N18, eslint-rules/relative-workspace.js). Each form below reaches into
// packages/db and is NOT flagged; tools/test/lint-boundaries.test.ts asserts exactly that, so the day
// one of them becomes visible this fixture must move to the violations. The second guards are pnpm's
// strict resolution for the driver and `tsc -b` for a workspace the project does not reference.
// Linted as "packages/shared/src/relative-known-gaps.ts".
import { createRequire } from "node:module";

const name = "../../db/src/migrate.js";

export const computed = await import(name);
export const fromUrl = new URL("../../db/src/migrate.js", import.meta.url);
export const viaCreateRequire = createRequire(import.meta.url)("../../db/src/migrate.js");
