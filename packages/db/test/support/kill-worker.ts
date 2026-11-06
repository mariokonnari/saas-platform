import { createDatabase } from "../../src/index.js";
import { createJobWorkerFor } from "../../src/jobs/worker.js";
import { KILL_QUEUES } from "./worker-registry.js";

// The child process of the kill test (sub-step 5b). It is compiled with the rest of the package (`tsc -b`) and run with
// `node`, so it is the real facade over a real connection, in a process that the parent can kill. It takes the runtime
// URL from KILL_DATABASE_URL, works the queue "k.hold" with a handler that never finishes, and writes ONE line to
// standard output when the handler has the job: `started <jobId>`. The parent reads that line and kills the process.

const connectionString = process.env["KILL_DATABASE_URL"];
if (connectionString === undefined) throw new Error("KILL_DATABASE_URL is not set");

const database = createDatabase({ connectionString, max: 2, onError: () => undefined });
const quiet = () => undefined;
const worker = createJobWorkerFor(KILL_QUEUES, {
  connectionString,
  database,
  handlers: {
    "k.hold": async (job) => {
      process.stdout.write(`started ${job.jobId}\n`);
      await new Promise<never>(() => undefined);
    },
  },
  schedule: false,
  log: { info: quiet, warn: quiet, error: quiet },
  onError: quiet,
});
await worker.start();
process.stdout.write("ready\n");
// Keep the process alive until it is killed: a pending timer, nothing else.
setInterval(quiet, 60_000);
