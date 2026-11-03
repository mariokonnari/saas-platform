import { randomUUID } from "node:crypto";
import { createLogger } from "@saas/core";
import type { JobContext } from "@saas/db";
import { describe, expect, it } from "vitest";
import { createHandlers } from "../src/handlers.js";

// The TEMPORARY email.send handler (jobs-and-email sub-step 5a; replaced by the real one in sub-step 6). It has no mailer
// and no address, so the only things to prove are what it logs and that it logs through the real redacting logger.

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: "worker",
    level: "info",
    stream: { write: (line: string) => lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return { log, parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>) };
}

const context = {} as JobContext<never>;
const call = (handler: unknown, job: object) =>
  (handler as (job: object, context: JobContext<never>) => Promise<void>)(job, context);

describe("the TEMPORARY email.send handler", () => {
  it("logs 'email send requested' with the template, the user id and the correlation id, and completes", async () => {
    const { log, parsed } = capture();
    const userId = randomUUID();
    const correlationId = randomUUID();
    const handlers = createHandlers(log);
    await expect(
      call(handlers["email.send"], {
        jobId: randomUUID(),
        attempt: 1,
        correlationId,
        signal: new AbortController().signal,
        payload: { v: 1, correlationId, userId, template: "test-email" },
      }),
    ).resolves.toBeUndefined();
    expect(parsed()).toEqual([
      expect.objectContaining({
        level: 30,
        service: "worker",
        msg: "email send requested",
        template: "test-email",
        userId,
        correlationId,
      }),
    ]);
  });

  it("writes no address and no body: the line holds nothing but the three ids and the fixed fields", async () => {
    const { log, parsed } = capture();
    const correlationId = randomUUID();
    await call(createHandlers(log)["email.send"], {
      jobId: randomUUID(),
      attempt: 1,
      correlationId,
      signal: new AbortController().signal,
      payload: { v: 1, correlationId, userId: randomUUID(), template: "test-email" },
    });
    const keys = Object.keys(parsed()[0]!).sort();
    expect(keys).toEqual(
      [
        "correlationId",
        "hostname",
        "level",
        "msg",
        "pid",
        "service",
        "template",
        "time",
        "userId",
      ].sort(),
    );
  });
});
