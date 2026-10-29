// Hard-coded colours in every form the rule must catch (ADR 0009 rule 11). Every line below must fail.

// expect: no-restricted-syntax design:color-literal hex-3
export const hex3 = "#fff";
// expect: no-restricted-syntax design:color-literal hex-4
export const hex4 = "#fffa";
// expect: no-restricted-syntax design:color-literal hex-6
export const hex6 = "#1d1d1f";
// expect: no-restricted-syntax design:color-literal hex-8
export const hex8 = "#1d1d1f80";
// expect: no-restricted-syntax design:color-literal hex-uppercase
export const hexUpper = "#FFAA00";
// expect: no-restricted-syntax design:color-literal hex-in-declaration
export const declaration = "border: 1px solid #ff0000";

// expect: no-restricted-syntax design:color-literal function-rgb
export const rgb = "rgb(0 0 0)";
// expect: no-restricted-syntax design:color-literal function-rgba
export const rgba = "rgba(0, 0, 0, 0.5)";
// expect: no-restricted-syntax design:color-literal function-hsl
export const hsl = "hsl(210 100% 40%)";
// expect: no-restricted-syntax design:color-literal function-oklch
export const oklch = "oklch(0.6 0.2 250)";
// expect: no-restricted-syntax design:color-literal function-color-mix
export const colorMix = "color-mix(in srgb, red, blue)";
// expect: no-restricted-syntax design:color-literal function-color
export const colorFunction = "color(display-p3 1 0 0)";
// expect: no-restricted-syntax design:color-literal function-uppercase
export const rgbUpper = "RGB(0 0 0)";

// expect: no-restricted-syntax design:color-literal named
export const named = "red";
// expect: no-restricted-syntax design:color-literal named-uppercase
export const namedUpper = "RebeccaPurple";
// expect: no-restricted-syntax design:color-literal named-padded
export const namedPadded = "  tomato ";
// expect: no-restricted-syntax design:color-literal named-declaration
export const namedDeclaration = "color: red";
// expect: no-restricted-syntax design:color-literal named-declaration
export const namedBorder = "border: 1px solid navy";
// expect: no-restricted-syntax design:color-literal named-declaration
export const namedBackground = "background-color:ivory";

// expect: no-restricted-syntax design:color-literal template-hex
export const templateHex = `#1d1d1f`;
// expect: no-restricted-syntax design:color-literal template-function
export const templateFunction = `rgb(${1} 0 0)`;
// expect: no-restricted-syntax design:color-literal template-tail
export const templateTail = `${1}px solid #abcdef`;

// expect: no-restricted-syntax design:color-literal jsx-attribute
export const attribute = <svg fill="#000000" />;
// expect: no-restricted-syntax design:color-literal object-value
export const objectValue = { fill: "#123" };
// expect: no-restricted-syntax design:color-literal array-element
export const arrayElement = ["a", "hsl(0 0% 0%)"];
// expect: no-restricted-syntax design:color-literal call-argument
console.log("#abc123");
