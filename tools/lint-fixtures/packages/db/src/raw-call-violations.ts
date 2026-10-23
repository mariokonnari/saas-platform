// Deliberate violations: a module of packages/db/src that is not in the exceptions register running
// SQL text or reaching the connection (decision note N71). Linted as
// "packages/db/src/raw-call-violations.ts". This rule is by name only: there are no types.

// expect: no-restricted-syntax boundary:raw-call execute
export const a = (tx: Tx) => tx.execute(q);
// expect: no-restricted-syntax boundary:raw-call query
export const b = (c: C) => c.query("select 1");
// expect: no-restricted-syntax boundary:raw-call computed
export const d = (tx: Tx) => tx["execute"](q);
// expect: no-restricted-syntax boundary:raw-call optional-chain
export const e = (tx: Tx) => tx?.execute(q);
// expect: no-restricted-syntax boundary:raw-call optional-call
export const f = (tx: Tx) => tx.execute?.(q);
// expect: no-restricted-syntax boundary:raw-call client
export const g = (db: Db) => db.$client;
// expect: no-restricted-syntax boundary:raw-call computed-client
export const h = (db: Db) => db["$client"];
// expect: no-restricted-syntax boundary:raw-call client
// expect: no-restricted-syntax boundary:raw-call query
export const i = (db: Db) => db.$client.query("select 1");
