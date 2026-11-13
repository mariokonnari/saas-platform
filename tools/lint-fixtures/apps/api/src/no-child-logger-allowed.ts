// Control: things that stay legal in apps/api. A `child` that is not on a `log`, a `log` call that is not `child`, a bare `child`
// on a variable (a stated gap: an alias is not seen), and ordinary log calls. No expectations.
request.log.info({ userId }, "fine");
app.log.warn({ a }, "fine");
tree.child(node);
element.children.child(1);
parser.log.parse(text);
const alias = request.log;
alias.info({ a }, "an alias is a stated gap, not flagged unless .child is written on it");
const { log } = request;
log.child({ a });
