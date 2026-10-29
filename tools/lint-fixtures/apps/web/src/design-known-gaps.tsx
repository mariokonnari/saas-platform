// Known gaps of the design rules (see the comment above DESIGN_RULES in eslint.config.js). Lint reads string
// literals, so none of these is caught. This file must produce no message; tools/test/lint-design.test.ts
// asserts that, so the gap stays visible and a rule that starts catching one is noticed.

declare const size: string;
declare function cn(...parts: string[]): string;

// A class assembled at run time.
export const concatenated = "bg-" + "red-500";
export const joined = ["w", "[13px]"].join("-");
export const called = cn("p-", size);
// An interpolation hides the rest of the class from the template element.
export const interpolatedColor = `bg-${size}-500`;
// A class that names nothing is not a violation to lint, and Tailwind silently ignores it (note N101).
export const typo = "bg-surfce text-mutted";
// A colour split over two strings.
export const splitColor = "#" + "ff0000";
