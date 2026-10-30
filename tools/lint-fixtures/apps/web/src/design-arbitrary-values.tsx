// Tailwind arbitrary values in every form the rule must catch (ADR 0009 rule 1). Tailwind itself cannot
// switch them off (test/design/palette.test.ts shows `p-[13px]` produces a rule), so lint is the guard.

// expect: no-restricted-syntax design:arbitrary-value width
export const width = "w-[13px]";
// expect: no-restricted-syntax design:arbitrary-value among-others
export const amongOthers = "flex gap-2 w-[13px] p-2";
// expect: no-restricted-syntax design:arbitrary-value variant-prefix
export const variantPrefix = "hover:w-[13px]";
// expect: no-restricted-syntax design:arbitrary-value important
export const important = "!w-[13px]";
// expect: no-restricted-syntax design:arbitrary-value negative
export const negative = "-mt-[3px]";
// expect: no-restricted-syntax design:arbitrary-value data-attribute
export const dataAttribute = "data-[selected]:font-medium";
// expect: no-restricted-syntax design:arbitrary-value aria-attribute
export const ariaAttribute = "aria-[sort=ascending]:p-2";
// expect: no-restricted-syntax design:arbitrary-value group-variant
export const groupVariant = "group-data-[open]:p-2";
// expect: no-restricted-syntax design:arbitrary-value arbitrary-variant
export const arbitraryVariant = "[&>*]:p-2";
// expect: no-restricted-syntax design:arbitrary-value arbitrary-property
export const arbitraryProperty = "[mask-type:luminance]";
// expect: no-restricted-syntax design:arbitrary-value css-variable-shorthand
export const variableShorthand = "min-w-(--trigger-width)";
// expect: no-restricted-syntax design:arbitrary-value css-variable-shorthand-variant
export const variableShorthandVariant = "md:w-(--my-width)";
// expect: no-restricted-syntax design:arbitrary-value template
export const template = `w-[${1}px]`;
// expect: no-restricted-syntax design:arbitrary-value template-tail
export const templateTail = `${"flex"} grid-cols-[1fr_2fr]`;
// expect: no-restricted-syntax design:arbitrary-value jsx-attribute
export const attribute = <div className="p-[13px]" />;
// expect: no-restricted-syntax design:arbitrary-value arbitrary-and-color
// expect: no-restricted-syntax design:color-literal hex-6
export const withColor = "text-[#1d1d1f]";
