import { performance } from "node:perf_hooks";
import type pg from "pg";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { startApiServer, type ApiServer } from "../support/api-server.js";
import { goodPassword, postJson, uniqueAddress, verifiedUser } from "../support/auth-flows.js";
import { trackClones, type CloneDatabase } from "../support/harness.js";
import { openDatabase } from "../support/seed.js";

// THE LOCAL TIMING EXPERIMENT (note N226, decision (9); vitest.timing.config.ts says why it is outside `pnpm test`). It times login, forgot,
// resend and sign-up for a known and an unknown address through the real API on a real database, interleaving the cases so that a warm-up or a
// slow moment falls on all of them, and prints the medians. It asserts only the statuses: a timing assertion here would be a flaky test.
// Its output is A MEASUREMENT ON THIS MACHINE, NOT A PROOF. The counter of every rate limit is cleared before each request, outside the timed
// span, so the limiter never answers instead of the route.

const ROUNDS = Number(process.env["TIMING_ROUNDS"] ?? "60");
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let api: ApiServer;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  api = await startApiServer(clones, clone);
});
afterAll(async () => {
  await api?.stop();
  await app?.close();
  await owner?.end();
  await clones.finish();
});

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;

it(`times login, forgot, resend and sign-up for known and unknown addresses (${ROUNDS} rounds, interleaved)`, async () => {
  const verified = await verifiedUser(owner, api, app.database);
  const { rows } = await owner.query<{ email: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'A person') RETURNING email",
    [uniqueAddress()],
  );
  const unverified = rows[0]!.email;

  const cases: Record<string, { run: () => ReturnType<typeof postJson>; status: number }> = {
    "login, verified, wrong password": {
      run: () => postJson(api, "/auth/login", { email: verified.email, password: goodPassword() }),
      status: 401,
    },
    "login, unknown address": {
      run: () => postJson(api, "/auth/login", { email: uniqueAddress(), password: goodPassword() }),
      status: 401,
    },
    "forgot, verified": {
      run: () => postJson(api, "/auth/forgot-password", { email: verified.email }),
      status: 202,
    },
    "forgot, unverified": {
      run: () => postJson(api, "/auth/forgot-password", { email: unverified }),
      status: 202,
    },
    "forgot, unknown": {
      run: () => postJson(api, "/auth/forgot-password", { email: uniqueAddress() }),
      status: 202,
    },
    "resend, verified": {
      run: () => postJson(api, "/auth/resend-verification", { email: verified.email }),
      status: 202,
    },
    "resend, unverified": {
      run: () => postJson(api, "/auth/resend-verification", { email: unverified }),
      status: 202,
    },
    "resend, unknown": {
      run: () => postJson(api, "/auth/resend-verification", { email: uniqueAddress() }),
      status: 202,
    },
    // Sign-up (the owner's request at the commit of stop 5b): every path runs the same insert, read and enqueue; a new address writes a
    // user row and an existing one ends in a conflict. A new address is new on every round, so its row is written every time.
    "sign-up, new address": {
      run: () => postJson(api, "/auth/sign-up", { name: "A person", email: uniqueAddress() }),
      status: 202,
    },
    "sign-up, existing unverified": {
      run: () => postJson(api, "/auth/sign-up", { name: "A person", email: unverified }),
      status: 202,
    },
    "sign-up, existing verified": {
      run: () => postJson(api, "/auth/sign-up", { name: "A person", email: verified.email }),
      status: 202,
    },
  };
  const times: Record<string, number[]> = Object.fromEntries(
    Object.keys(cases).map((name) => [name, []]),
  );

  for (let round = 0; round < ROUNDS; round += 1) {
    // A different order each round, so no case is always first after the clear.
    const order = Object.keys(cases).sort(() => Math.random() - 0.5);
    for (const name of order) {
      await owner.query("DELETE FROM rate_limits");
      const started = performance.now();
      const response = await cases[name]!.run();
      const elapsed = performance.now() - started;
      expect(response.status, name).toBe(cases[name]!.status);
      if (round > 0) times[name]!.push(elapsed); // the first round warms up every path
    }
  }

  const lines = Object.entries(times).map(
    ([name, values]) =>
      `${name.padEnd(34)} median ${median(values).toFixed(2).padStart(7)} ms   p90 ${percentile(values, 0.9).toFixed(2).padStart(7)} ms   n=${values.length}`,
  );
  console.log(
    [
      "",
      "A MEASUREMENT ON THIS MACHINE, NOT A PROOF (ADR 0013: timing is tested by mechanism; this is the local check of the landing row).",
      `Node ${process.version}, ${process.platform}; the API is a child process over loopback HTTP; the rate-limit table is cleared before each request.`,
      ...lines,
      "",
    ].join("\n"),
  );
});
