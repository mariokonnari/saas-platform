// What the React Aria rules must allow inside apps/web/src/components/: the stable exports, from any of the
// React Aria packages. This file must produce no message.

import { Button, Dialog, DialogTrigger, Modal } from "react-aria-components";
import type { ButtonProps } from "react-aria-components";
import { useFocusRing } from "react-aria";
import { useToggleState } from "react-stately";

export const used = [Button, Dialog, DialogTrigger, Modal, useFocusRing, useToggleState];
export type Props = ButtonProps;
export const name = "a string that says UNSTABLE_ in prose is not an import";
