import { createLoggerOptions as coreLoggerOptions, withoutQuery } from "@saas/core";
import type { FastifyRequest, FastifyServerOptions } from "fastify";
import { clientPseudonym } from "./auth/rate-limit.js";
import { clientAddressOf } from "./client-address.js";
import type { ApiEnv } from "./env.js";

// The API's logger is the core's (packages/core, ADR 0007 amendment of 2026-11-02: one logger, one redaction), plus the
// one thing only the API can do: a serializer for Fastify's request, which logs the URL without its query string
// (a reset or invite token can sit in it, and key-based redaction cannot see inside a URL, note N29).

/**
 * Fastify's default request fields, except that the URL has no query string and the client is a pseudonym, not its address or port (notes
 * N218 and N220): the limiter keys an address with a secret so that a dump reveals nothing, and a plain copy in every log line would undo
 * that.
 */
function requestSerializer(keySecret: string) {
  return (request: FastifyRequest) => ({
    method: request.method,
    url: withoutQuery(request.url),
    host: request.host,
    // The same address the limiter keys (client-address.ts), so a log line and a counter name the same client. Through clientAddressOf,
    // because this serializer also runs in apps that do not install clientAddress (the Stripe spike's), where it is request.ip.
    clientKey: clientPseudonym(clientAddressOf(request), keySecret),
  });
}

type LoggerOptions = Exclude<NonNullable<FastifyServerOptions["logger"]>, boolean>;

/** The structured logger configuration: pino through Fastify, with the core's redaction. */
export function createLoggerOptions(level: ApiEnv["LOG_LEVEL"], keySecret: string): LoggerOptions {
  return coreLoggerOptions({
    service: "api",
    level,
    serializers: { req: requestSerializer(keySecret) as never },
  });
}
