import {
  createLogger,
  createMemoryMailer,
  MailerError,
  databaseErrorHandler,
  type Mailer,
} from "@saas/core";
import { createDatabase, createJobWorker } from "@saas/db";
import { loadProcessEnv } from "../../src/env.js";
import { createHandlers } from "../../src/handlers.js";

// The real `email.send` handler under the real job layer, run as a child process by packages/db/test (auth stop 5a; the route of note N214:
// the database harness cannot be imported from an app). It is the same `createHandlers` and `createJobWorker` as main.ts, with the memory
// mailer. Each accepted message goes to the parent over IPC and NOT to standard output, so the output stays exactly what the logger wrote, and
// a test can look for a token in the log without finding the message that legitimately holds it. The parent can make the next send fail.

interface Control {
  /** `after-send` models a mail server that accepted the message and then lost the connection: the message arrives and the job still retries. */
  failNext: "after-send" | "permanent";
}

const env = loadProcessEnv();
const log = createLogger({ service: "worker", level: "info" });
const onError = databaseErrorHandler(log);
// Two connections (three until orgs-and-invites stop 4a): the real registry's pg-boss pool grew to 11 with invitation.send, and a test
// file that runs this child beside the API child must stay within 20 connections. Two cover the busiest case the tests make (two
// invitation jobs each holding one transaction, invitation-email.test.ts).
const database = createDatabase({
  connectionString: env.RUNTIME_DATABASE_URL,
  max: 2,
  onError,
});

const memory = createMemoryMailer({ from: env.MAIL_FROM });
let failNext: Control["failNext"] | undefined;

const mailer: Mailer = {
  async send(message) {
    const failure = failNext;
    failNext = undefined;
    if (failure === "permanent") {
      throw new MailerError({ kind: "permanent", code: "EENVELOPE", responseCode: 550 });
    }
    await memory.send(message);
    process.send?.({ kind: "mail", message });
    if (failure === "after-send") throw new MailerError({ kind: "transient", code: "ESOCKET" });
  },
};

process.on("message", (control: Control) => {
  failNext = control.failNext;
  process.send?.({ kind: "ack" });
});

const worker = createJobWorker({
  connectionString: env.RUNTIME_DATABASE_URL,
  database,
  handlers: createHandlers({
    log,
    mailer,
    baseUrl: env.APP_BASE_URL,
    production: false,
    messageIdDomain: "example.test",
  }),
  schedule: false,
  log,
  onError,
});

await worker.start();
process.send?.({ kind: "started" });
