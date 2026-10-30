// The focus ring must never be removed (design principles R13): outline-none, outline-0 and outline-hidden.

// expect: no-restricted-syntax design:outline-none plain
export const plain = "outline-none";
// expect: no-restricted-syntax design:outline-none zero
export const zero = "outline-0";
// expect: no-restricted-syntax design:outline-none hidden
export const hidden = "outline-hidden";
// expect: no-restricted-syntax design:outline-none variant-prefix
export const variantPrefix = "focus-visible:outline-none";
// expect: no-restricted-syntax design:outline-none stacked-variants
export const stackedVariants = "actionable:focus-visible:outline-0";
// expect: no-restricted-syntax design:outline-none among-others
export const amongOthers = "rounded-control px-3 outline-none border";
// expect: no-restricted-syntax design:outline-none template
export const template = `p-2 ${"flex"} outline-none`;
// expect: no-restricted-syntax design:outline-none jsx-attribute
export const attribute = <input className="border border-control-border outline-hidden" />;
