import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createLogCapture } from "../log-capture.js";
import { buildSpikeApp, type SpikeAppOptions } from "../../spike/spike-app.js";

// Fixtures for the webhook raw-body spike (sub-step E, S10). The route-registry and organization-group fixtures went with
// S8 and S9 (authorization foundation stop 4, brief note N316).

export const FAKE_SECRET = `whsec_${randomBytes(16).toString("hex")}`;

/** Builds the spike app with a fake secret and a log capture. It is not ready yet. */
export function buildFixtureApp(options: Partial<SpikeAppOptions> = {}) {
  const log = createLogCapture();
  const built = buildSpikeApp({
    stripeSecret: FAKE_SECRET,
    logStream: log.stream,
    ...options,
  });
  return { ...built, log };
}

/** What a response says, without the request id (which is different for every request by design). */
export function comparable(response: {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
}) {
  const body = JSON.parse(response.body) as { requestId?: string };
  const { requestId: _requestId, ...rest } = body;
  return {
    status: response.statusCode,
    body: rest,
    contentType: response.headers["content-type"],
    contentLength: Number(response.headers["content-length"]) - String(_requestId ?? "").length,
  };
}

/** Closes every app a test opened. */
export function appCloser() {
  const apps: FastifyInstance[] = [];
  return {
    track<T extends FastifyInstance>(app: T): T {
      apps.push(app);
      return app;
    },
    async closeAll() {
      await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
    },
  };
}
