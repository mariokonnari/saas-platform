// THROWAWAY (runnable spike, sub-step E). A small app that wires the webhook spike (S10) to the real logger and error handler
// of src/, so the tests exercise the same redaction and the same generic error bodies as the product. It is built WITHOUT
// listening: tests call it with `app.inject`, no port is opened. The route-registry and organization-group spikes (S8 and S9)
// were retired in the authorization foundation's stop 4 (brief note N316); this file keeps only what S10 needs, until the
// Stripe step (decision D6).
import Fastify, { type FastifyInstance } from "fastify";
import { errorHandler, notFoundHandler } from "../src/errors.js";
import { createLoggerOptions } from "../src/logger.js";
import { registerStripeWebhook, rawBodyParser } from "./webhook.js";

export interface SpikeAppOptions {
  stripeSecret: string;
  logStream?: { write(line: string): void };
  /** Where the raw-body parser lives. Only "plugin" is the design. */
  rawParser?: "plugin" | "root" | "none";
  /** Routes a test adds after the standard ones and before the app is ready, to break a rule on purpose. */
  extraRoutes?: (app: FastifyInstance) => void;
}

export function buildSpikeApp(options: SpikeAppOptions) {
  const app = Fastify({
    logger: {
      ...createLoggerOptions("info", "spike-only-not-a-secret"),
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // A route outside the webhook plugin, so a test can show that it still parses JSON normally.
  app.post("/spike/echo", async (request) => ({
    type: Buffer.isBuffer(request.body) ? "Buffer" : typeof request.body,
    body: Buffer.isBuffer(request.body) ? request.body.toString("utf8") : request.body,
  }));

  const parser = options.rawParser ?? "plugin";
  if (parser === "root")
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, rawBodyParser);
  registerStripeWebhook(app, { secret: options.stripeSecret, parser });

  options.extraRoutes?.(app);
  return { app };
}
