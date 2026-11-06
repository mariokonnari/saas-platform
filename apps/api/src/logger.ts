import { createLoggerOptions as coreLoggerOptions, withoutQuery } from "@saas/core";
import type { FastifyRequest, FastifyServerOptions } from "fastify";
import type { ApiEnv } from "./env.js";

// The API's logger is the core's (packages/core, ADR 0007 amendment of 2026-11-02: one logger, one redaction), plus the
// one thing only the API can do: a serializer for Fastify's request, which logs the URL without its query string
// (a reset or invite token can sit in it, and key-based redaction cannot see inside a URL, note N29).

/** Fastify's default request fields, except that the URL has no query string. */
function serializeRequest(request: FastifyRequest) {
  const remotePort = request.socket?.remotePort;
  return {
    method: request.method,
    url: withoutQuery(request.url),
    host: request.host,
    remoteAddress: request.ip,
    ...(remotePort === undefined ? {} : { remotePort }),
  };
}

type LoggerOptions = Exclude<NonNullable<FastifyServerOptions["logger"]>, boolean>;

/** The structured logger configuration: pino through Fastify, with the core's redaction. */
export function createLoggerOptions(level: ApiEnv["LOG_LEVEL"]): LoggerOptions {
  return coreLoggerOptions({
    service: "api",
    level,
    serializers: { req: serializeRequest as never },
  });
}
