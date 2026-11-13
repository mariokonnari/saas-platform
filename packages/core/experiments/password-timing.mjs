// A LOCAL MEASUREMENT, not a test and not a proof (auth step, stop 2; ADR 0013). It is not run by `pnpm test` and nothing in CI
// reads its output. It shows, on the machine that runs it, how long `checkPassword` takes for each kind of account, with the real
// parameters. The claim "an unknown account costs the same work as a wrong password" is PROVED elsewhere, by counting
// derivations (packages/core/test/password-hasher.test.ts); this only lets a person see the cost with their own eyes.
//
// Run, from the repository root, after `pnpm exec tsc -b`:
//   node packages/core/experiments/password-timing.mjs [rounds]
import process from "node:process";
import { performance } from "node:perf_hooks";
import { checkPassword, hashPassword } from "../dist/src/index.js";

const rounds = Number(process.argv[2] ?? 40);
const password = `Timing-${Math.random().toString(36).slice(2)}-passphrase`;
const stored = await hashPassword(password);

const cases = [
  ["existing account, right password", () => checkPassword(password, stored)],
  ["existing account, wrong password", () => checkPassword(`${password}!`, stored)],
  ["unknown account (no hash)", () => checkPassword(password, null)],
  ["malformed stored hash", () => checkPassword(password, "$argon2id$v=19$garbage")],
  [
    "hostile stored hash (4 TiB of memory)",
    () =>
      checkPassword(
        password,
        "$argon2id$v=19$m=4294967295,t=2,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA",
      ),
  ],
  [
    "password over the size cap (refused before hashing)",
    () => checkPassword("a".repeat(2000), stored),
  ],
];

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

for (const [, run] of cases) for (let i = 0; i < 5; i++) await run(); // warm-up, not measured

process.stdout.write(
  `rounds per case: ${rounds}. Times in milliseconds, one request at a time. A measurement on this machine, not a proof.\n`,
);
const results = [];
for (let round = 0; round < rounds; round++) {
  // Interleaved, so a slow moment of the machine hits every case alike.
  for (const [index, [, run]] of cases.entries()) {
    const start = performance.now();
    await run();
    (results[index] ??= []).push(performance.now() - start);
  }
}
for (const [index, [name]] of cases.entries()) {
  const times = results[index];
  process.stdout.write(
    `${name.padEnd(54)} median ${median(times).toFixed(1).padStart(6)}  p10 ${percentile(times, 0.1).toFixed(1).padStart(6)}  p90 ${percentile(times, 0.9).toFixed(1).padStart(6)}\n`,
  );
}
