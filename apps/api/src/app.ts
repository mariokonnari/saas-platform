import { healthResponseSchema } from "@saas/shared";
import Fastify, { type FastifyInstance } from "fastify";
import type { ApiEnv } from "./env.js";
import { errorHandler, notFoundHandler } from "./errors.js";
import { createLoggerOptions } from "./logger.js";

export interface BuildAppOptions {
  logLevel: ApiEnv["LOG_LEVEL"];
  /**
   * Where log lines go. Defaults to standard output. A test passes a stream to capture them. This is
   * an injected seam, not a test branch in the code (ADR 0008 rule 17).
   */
  logStream?: { write(line: string): void };
}

/**
 * Builds the API without listening on a port, so tests can call it in-process with `app.inject`.
 *
 * Scaffold scope: only GET /health. There is no route-registration architecture, no body validation
 * and no CORS or security-header plugin yet. The route registry is decided in the runnable spike.
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: {
      ...createLoggerOptions(options.logLevel),
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // Liveness only: the process is up and can answer. No database, no body to validate.
  app.get("/health", async (_request, reply) => {
    void reply.header("cache-control", "no-store");
    return healthResponseSchema.parse({ status: "ok" });
  });

  return app;
}
