// Control: console.error stays legal (the environment failure in main.ts, before a logger exists), a method with the
// same name on another object is not the console, and a local called console is not the global one's methods. No
// expectations.
console.error("invalid configuration");
const logger = { log: (text: string) => text, info: (text: string) => text };
logger.log("x");
logger.info("y");
const other = { console: { log: 1 } };
export const n = other.console.log;
