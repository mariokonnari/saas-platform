import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createDatabase, withUnscoped } from "../../src/index.js";

// A child program for packages/db/test/runtime-timeouts.test.ts (going-public stop 2), run from its COMPILED output
// (`dist/test/support/idle-transaction-child.js`) with the clone's runtime URL in IDLE_CHILD_DATABASE_URL. It opens a Database of ONE
// connection, leaves a transaction idle past the runtime role's idle_in_transaction_session_timeout (30 s), then runs one more
// transaction, and prints the outcome as one JSON line.
//
// It is a separate process on purpose: when the server ends the idle transaction, pg emits `error` on the checked-out client. If
// runInTransaction did not listen for it, that event would end a real process (an `error` event with no listener throws). Inside the
// test runner the same event is only an "unhandled error" of the run, with no test named; here it is an exit code the test asserts.

const url = process.env["IDLE_CHILD_DATABASE_URL"];
if (url === undefined) {
  console.error("IDLE_CHILD_DATABASE_URL is not set");
  process.exit(2);
}

const database = createDatabase({ connectionString: url, max: 1, onError: () => undefined });
const stuck = await withUnscoped(database, async (scope) => {
  await scope.users.findById(randomUUID());
  await sleep(31_000); // a stuck caller inside the transaction
  return scope.users.findById(randomUUID());
}).then(
  () => "committed",
  () => "failed",
);
// The pool holds ONE connection: if the failed client had been returned or leaked, this would wait and fail.
const next = await withUnscoped(database, (scope) => scope.users.findById(randomUUID()));
await database.close();
console.log(JSON.stringify({ stuck, next }));
