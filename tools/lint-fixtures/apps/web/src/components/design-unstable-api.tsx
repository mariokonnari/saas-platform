// Inside the wrappers React Aria may be imported, but its UNSTABLE_ exports may not (the spike showed the
// library toast fails the live-region criterion). Every form must fail.

// expect: no-restricted-syntax design:unstable-api named
import { UNSTABLE_ToastRegion } from "react-aria-components";
// expect: no-restricted-syntax design:unstable-api aliased
import { UNSTABLE_Toast as Toast } from "react-aria-components";
// expect: no-restricted-syntax design:unstable-api string-named
import { "UNSTABLE_ToastQueue" as Queue } from "react-aria-components";
// expect: no-restricted-syntax design:unstable-api among-others
import { Button, UNSTABLE_ToastContent } from "react-aria-components";
// expect: no-restricted-syntax design:unstable-api reexport
export { UNSTABLE_ToastList } from "react-aria-components";
// expect: no-restricted-syntax design:unstable-api namespace-member
export const viaNamespace = Aria.UNSTABLE_ToastRegion;
// expect: no-restricted-syntax design:unstable-api namespace-member-computed
export const viaComputed = Aria["UNSTABLE_ToastRegion"];
// expect: no-restricted-syntax design:unstable-api destructured-from-import
export const { UNSTABLE_ToastStateContext: Context } = await import("react-aria-components");

declare const Aria: Record<string, unknown>;
export const used = [UNSTABLE_ToastRegion, Toast, Queue, Button, UNSTABLE_ToastContent, Context];
