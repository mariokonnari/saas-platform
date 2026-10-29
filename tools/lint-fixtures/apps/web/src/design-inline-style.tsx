// The JSX `style` attribute is banned whole (ADR 0009 rule 11): it bypasses the tokens and the lint.

// expect: no-restricted-syntax design:inline-style style-object
export const object = <div style={{ width: 4 }} />;
// expect: no-restricted-syntax design:inline-style style-variable
export const variable = <div style={style} />;
// expect: no-restricted-syntax design:inline-style style-string
export const text = <div style="width: 4px" />;
// expect: no-restricted-syntax design:inline-style style-on-component
export const component = <Panel style={{ margin: 0 }} />;
// expect: no-restricted-syntax design:inline-style style-and-color
// expect: no-restricted-syntax design:color-literal hex-3
export const withColor = <div style={{ color: "#fff" }} />;

declare const style: object;
declare function Panel(props: { style?: object }): null;
