import type { FastifyRequest, FastifyServerOptions } from "fastify";
import type { ApiEnv } from "./env.js";

export const REDACTED = "[REDACTED]";

// Redaction has two layers, because neither one is enough alone.
//
// 1. `redactSensitive`, a deep walk run by pino's `formatters.log` before serialization. It redacts
//    any key whose name contains password, token or secret, and the headers authorization, cookie
//    and set-cookie, at any depth, including properties attached to an Error. It only sees the raw
//    object handed to the logger, not what pino's serializers later produce.
// 2. pino's own `redact` paths, applied after serialization, for the places where headers appear in
//    serialized request and response objects. Fastify's default serializers log no headers at all,
//    so this layer is a guard for a serializer someone adds later.
//
// Limit: redaction is by key name. A secret inside a message string, or under an innocuous key, is
// not caught. Never put one there.
const SENSITIVE_KEY =
  /password|token|secret|^(?:authorization|proxy-authorization|cookie|set-cookie)$/i;
const MAX_DEPTH = 10;

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function walk(value: unknown, ancestors: Set<object>, depth: number): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated]";

  const isError = value instanceof Error;
  if (!Array.isArray(value) && !isError && !isPlainObject(value)) {
    // Class instances (a Fastify request, a socket, a Date) are left to pino's serializers and to
    // the path-based layer. Walking them risks huge or cyclic structures.
    return value;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => walk(item, ancestors, depth + 1));

    // An Error's copy keeps its prototype, so pino's error serializer still reads the real class name
    // (TypeError, or one of our own) as the logged `type`. A plain object would be logged as "Object".
    const out = (isError ? Object.create(Object.getPrototypeOf(value)) : {}) as Record<
      string,
      unknown
    >;
    if (isError) {
      // An Error's message, stack and cause are not enumerable, so copy them explicitly.
      out["message"] = value.message;
      if (value.stack !== undefined) out["stack"] = value.stack;
      if ("cause" in value) out["cause"] = walk(value.cause, ancestors, depth + 1);
    }
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : walk(item, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Returns a copy of a log object with sensitive keys redacted at any depth. */
export function redactSensitive(value: Record<string, unknown>): Record<string, unknown> {
  return walk(value, new Set(), 0) as Record<string, unknown>;
}

/**
 * A request's URL with the query string removed. Fastify's default request serializer logs the full
 * URL, and a query string can carry a secret (a password-reset or invite token in a link). Key-based
 * redaction cannot see inside a URL, so the query is dropped here.
 */
export function withoutQuery(url: string): string {
  const index = url.indexOf("?");
  return index === -1 ? url : `${url.slice(0, index)}?[query omitted]`;
}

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

/** The structured logger configuration: pino through Fastify, with redaction. */
export function createLoggerOptions(level: ApiEnv["LOG_LEVEL"]): LoggerOptions {
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    formatters: { log: redactSensitive },
    serializers: { req: serializeRequest },
  };
}
