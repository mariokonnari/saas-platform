// Control: log calls that stay legal. A fixed message with the variable parts in the fields object, a template literal
// WITHOUT expressions, a template or a concatenation INSIDE the fields object, a message in a variable (the shape the
// rule cannot see, a stated gap), and methods with the same names on things that are not loggers called with fixed
// strings. No expectations.
log.info({ userId }, "email sent");
log.info("fixed");
log.info(`fixed template`);
log.error({ err, note: `id ${id}` }, "failed");
log.warn({ detail: "a" + id }, "kept");
log.info({ a: 1 + 2 }, "numbers add up");
const message = "built " + id;
log.info(message);
log.info(message, extra);
const result = 1 + 2;
export const total = result + 1;
other.send(`not a log ${id}`);
other.errors("a" + id);
console.error("main.ts only");
