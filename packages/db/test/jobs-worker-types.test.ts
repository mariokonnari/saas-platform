import { JOB_QUEUES } from "@saas/shared";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createJobWorker, type JobWorker } from "../src/index.js";
import {
  createJobWorkerFor,
  type JobWorkerOptions,
  type JobWorkerTestSeams,
} from "../src/jobs/worker.js";

// The test-only seams of the worker stay off the public function (jobs-and-email sub-step 5c, the owner's gap): the
// supervisor's interval (`maintenanceIntervalSeconds`) exists to let the kill test finish in seconds, and a production
// worker that could set it would let a caller poll the database every second. It is a field of `JobWorkerTestSeams`,
// the THIRD parameter of `createJobWorkerFor`, which no entry exports; `createJobWorker(options)` takes neither that
// parameter nor that field.
//
// These checks are made by the compiler, and `pnpm test` and `pnpm typecheck` both run `tsc -b` first: if the seam ever
// moves onto the public type, each `@ts-expect-error` below becomes an UNUSED directive, which is a compile error, and
// the `expectTypeOf` lines fail to compile. Vitest itself does not type-check, so one assertion is also a plain run-time
// one (the public function takes exactly one argument). No database is needed.

/** Never called: it only has to compile. */
function compileOnly(options: JobWorkerOptions): JobWorker[] {
  return [
    // @ts-expect-error `maintenanceIntervalSeconds` is not an option of the public worker (excess property)
    createJobWorker({ ...options, maintenanceIntervalSeconds: 1 }),
    // @ts-expect-error the public function has no second parameter for the seams
    createJobWorker(options, { maintenanceIntervalSeconds: 1 }),
    // CONTROL: the internal function takes the seam as its third parameter, so the two errors above are about the
    // public function and not about a mistake of the test
    createJobWorkerFor(JOB_QUEUES, options, { maintenanceIntervalSeconds: 1 }),
  ];
}

describe("the worker's test-only seams are not on the public function", () => {
  it("maintenanceIntervalSeconds is a seam of createJobWorkerFor and not an option of createJobWorker (checked by tsc)", () => {
    expectTypeOf<JobWorkerOptions>().not.toHaveProperty("maintenanceIntervalSeconds");
    expectTypeOf<JobWorkerTestSeams>().toHaveProperty("maintenanceIntervalSeconds");
    expect(compileOnly).toBeTypeOf("function"); // referenced, never called: it would build a real pg-boss
  });

  it("the public function takes exactly one argument, so a seams argument is ignored even by a caller that bypasses the types", () => {
    expect(createJobWorker.length).toBe(1);
  });
});
