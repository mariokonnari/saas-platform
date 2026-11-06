// Deliberate violations: server code writing with console instead of the logger. Linted as "packages/core/src/no-console-violations.ts".

// expect: no-restricted-syntax server:no-console log
console.log("x");
// expect: no-restricted-syntax server:no-console info
console.info("x");
// expect: no-restricted-syntax server:no-console debug
console.debug("x");
// expect: no-restricted-syntax server:no-console warn
console.warn("x");
// expect: no-restricted-syntax server:no-console trace
console.trace("x");
// expect: no-restricted-syntax server:no-console dir
console.dir("x");
// expect: no-restricted-syntax server:no-console table
console.table("x");
// expect: no-restricted-syntax server:no-console computed
console["log"]("x");
// expect: no-restricted-syntax server:no-console reference
export const l = console.log;
// expect: no-restricted-syntax server:no-console optional-chain
console?.log("x");
// expect: no-restricted-syntax server:no-console passed-on
["a"].forEach(console.info);
