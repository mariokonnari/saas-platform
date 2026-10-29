// React Aria imported outside apps/web/src/components/ (the wrappers): every form must fail.

// expect: no-restricted-imports design:react-aria static
import { Button } from "react-aria-components";
// expect: no-restricted-imports design:react-aria namespace
import * as Aria from "react-aria-components";
// expect: no-restricted-imports design:react-aria type-only
import type { ButtonProps } from "react-aria-components";
// expect: no-restricted-imports design:react-aria side-effect
import "react-aria-components";
// expect: no-restricted-imports design:react-aria reexport
export { Dialog } from "react-aria-components";
// expect: no-restricted-imports design:react-aria reexport-all
export * from "react-aria-components";
// expect: no-restricted-imports design:react-aria subpath
import { useButton } from "react-aria/useButton";
// expect: no-restricted-imports design:react-aria react-aria-package
import { useFocusRing } from "react-aria";
// expect: no-restricted-imports design:react-aria react-stately
import { useToggleState } from "react-stately";
// expect: no-restricted-imports design:react-aria at-react-aria
import { mergeProps } from "@react-aria/utils";
// expect: no-restricted-syntax design:react-aria dynamic
export const lazy = await import("react-aria-components");
// expect: no-restricted-syntax design:react-aria require
export const old = require("react-aria-components");
// expect: no-restricted-imports design:react-aria import-equals
import legacy = require("react-aria-components");

export const used = [Button, Aria, useButton, useFocusRing, useToggleState, mergeProps, legacy];
export type Used = ButtonProps;
