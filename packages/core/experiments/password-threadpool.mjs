// A LOCAL MEASUREMENT, not a test (auth step, stop 2). The question: does the asynchronous crypto.argon2 run on the libuv thread
// pool that fs, DNS and other asynchronous crypto also use? The Node documentation does not say. K hashes are started, and at
// once an unrelated pool job (fs.stat) is started. If every pool thread is busy hashing, the stat waits for one: its latency is
// about one hash time. If hashes ran elsewhere, the stat would be immediate whatever K is.
//
// Run with a pool size and a number of hashes (the pool size must be set before the first pool use, so it is an environment variable):
//   UV_THREADPOOL_SIZE=4 node packages/core/experiments/password-threadpool.mjs 4
import { Buffer } from "node:buffer";
import { argon2 } from "node:crypto";
import { stat } from "node:fs/promises";
import process from "node:process";
import { performance } from "node:perf_hooks";

const hashes = Number(process.argv[2] ?? 4);
// The real parameters of the password module, with a different salt per call.
const cost = { parallelism: 1, tagLength: 32, memory: 19456, passes: 2 };
const one = () =>
  new Promise((resolve, reject) =>
    argon2(
      "argon2id",
      { message: Buffer.from("probe"), nonce: Buffer.alloc(16, 7), ...cost },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );

await one(); // warm-up
const t0 = performance.now();
await one();
const single = performance.now() - t0;

const start = performance.now();
const jobs = Array.from({ length: hashes }, () => one().then(() => performance.now() - start));
const statted = stat(".").then(() => performance.now() - start);
const [statMs, ...hashMs] = await Promise.all([statted, ...jobs]);
const round = (n) => Math.round(n);
process.stdout.write(
  `UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? "unset (default 4)"}, ${hashes} hashes started together: one hash alone ${round(single)} ms; ` +
    `an fs.stat started with them finished after ${round(statMs)} ms; the hashes finished after ${hashMs.map(round).join(", ")} ms\n`,
);
