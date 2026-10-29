// The icon library imported outside apps/web/src/components/icon.tsx: every form must fail.

// expect: no-restricted-imports design:icon-import static
import { Check } from "lucide-react";
// expect: no-restricted-imports design:icon-import namespace
import * as Icons from "lucide-react";
// expect: no-restricted-imports design:icon-import type-only
import type { LucideIcon } from "lucide-react";
// expect: no-restricted-imports design:icon-import side-effect
import "lucide-react";
// expect: no-restricted-imports design:icon-import reexport
export { Plus } from "lucide-react";
// expect: no-restricted-imports design:icon-import reexport-all
export * from "lucide-react";
// expect: no-restricted-imports design:icon-import subpath
import { Trash } from "lucide-react/dist/esm/icons/trash";
// expect: no-restricted-syntax design:icon-import dynamic
export const lazy = await import("lucide-react");
// expect: no-restricted-syntax design:icon-import require
export const old = require("lucide-react");
// expect: no-restricted-imports design:icon-import import-equals
import legacy = require("lucide-react");

export const used = [Check, Icons, Trash, legacy];
export type Props = LucideIcon;
