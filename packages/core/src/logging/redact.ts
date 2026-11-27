// Redaction for log lines (decision note N29, moved here from apps/api in jobs-and-email sub-step 4).
//
// Redaction has two layers, because neither one is enough alone.
//
// 1. `redactSensitive`, a deep walk run by pino's `formatters.log` before serialization. It redacts any key whose NAME
//    says it holds a secret or personal data (see `isSensitiveKey`), at any depth, including properties attached to an
//    Error. It only sees the raw object handed to the logger, not what pino's serializers later produce.
// 2. pino's own `redact` paths, applied after serialization, for the places where headers appear in serialized request
//    and response objects. Fastify's default serializers log no headers at all, so this layer is a guard for a
//    serializer someone adds later.
//
// LIMIT, stated plainly (N29, and note N162 for why it matters here): redaction is by KEY NAME. A secret inside a
// message string, inside an Error's own `message`, or under an innocuous key is not caught. Never put one there. A
// value that is known in advance (a connection string, an SMTP password) is kept out of the log by never being passed
// to it, not by this walk.

export const REDACTED = "[REDACTED]";

/** A key that contains one of these anywhere is redacted: `userPassword`, `refresh_token`, `client_secret`, `smtpPassword`. */
const SUBSTRINGS =
  /password|passwd|token|secret|credential|api[-_]?key|private[-_]?key|email|csrf|rate[-_]?limit[-_]?key/i;

/** A header name that is a whole key (`authorization`, `set-cookie`): `authorized` and `cookies_enabled` are not. */
const HEADER_KEYS = /^(?:authorization|proxy-authorization|cookie|set-cookie)$/i;

/**
 * Words that make a key sensitive when they are a whole WORD of it, where a word is a run of letters and digits split at
 * `_`, `-`, spaces and camelCase: `to`, `resetLink` and `mail_body` match; `total`, `context` and `textureId` do not.
 * `session`, `sessions` and `sid` are words for the same reason (auth stop 3a, note N206): a session id, a `sid` cookie value and a CSRF
 * value are credentials, but `sid` as a substring would redact `side`, `inside` and `residual`, so it is a whole word only.
 * They are the parts of an email (addresses, subject, bodies, links) and the SMTP settings (`SMTP_USER`, `smtpHost`):
 * a template's link carries a token, and an address is personal data (ADR 0005 rule 3).
 */
const WORDS = new Set([
  "to",
  "cc",
  "bcc",
  "recipient",
  "recipients",
  "html",
  "text",
  "body",
  "subject",
  "link",
  "url",
  "smtp",
  "session",
  "sessions",
  "sid",
]);

/**
 * A person's name (orgs-and-invites stop 2; the owner's decision N314 on note N313): the four unambiguous keys, as WHOLE WORDS,
 * in any spelling the word split above gives: `displayName`, `display_name`, `DISPLAY_NAME`, `ownerFullName`, or written as one
 * word (`lastname`). NEVER the bare key `name`: it also labels queues, jobs, settings and the organization, and a log that hid them
 * all would hide what happened. So `name`, `queueName` and `jobName` stay visible, and so does `firstNameless` (another word).
 */
const PERSON_NAME_WORDS: readonly (readonly [string, string])[] = [
  ["display", "name"],
  ["full", "name"],
  ["first", "name"],
  ["last", "name"],
];

function isPersonNameKey(words: readonly string[]): boolean {
  return PERSON_NAME_WORDS.some(
    ([first, second]) =>
      words.includes(first + second) ||
      words.some((word, index) => word === first && words[index + 1] === second),
  );
}

const MAX_DEPTH = 10;

export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

function wordsOf(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());
}

/** True when the NAME of a log field says it holds a secret or personal data. */
export function isSensitiveKey(key: string): boolean {
  const words = wordsOf(key);
  return (
    SUBSTRINGS.test(key) ||
    HEADER_KEYS.test(key) ||
    words.some((w) => WORDS.has(w)) ||
    isPersonNameKey(words)
  );
}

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
      out[key] = isSensitiveKey(key) ? REDACTED : walk(item, ancestors, depth + 1);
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
