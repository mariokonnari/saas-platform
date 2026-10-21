// Control: the rule is scoped to test files. A property called skip in ordinary code is fine.
// No expectations.
export const stream = { skip: (n: number) => n };
export const value = stream.skip(1);
