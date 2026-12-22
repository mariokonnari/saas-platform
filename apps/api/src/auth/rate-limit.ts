import { isIPv4, isIPv6 } from "node:net";
import { hmacSha256 } from "@saas/core";
import { withUnscoped, withUser, type Database } from "@saas/db";
import {
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_FAILURE_RETRY_SECONDS,
  type RateLimitBucket,
} from "@saas/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { rateLimitedBody, temporarilyUnavailableBody } from "../errors.js";

// The rate limiter (auth stop 4; ADR 0013 D4 and its amendments; diagram 0013-rate-limit.mmd). A route names its buckets in
// `config.rateLimit`; the registration hook refuses an unknown one.
//
//   WHERE IT RUNS. `preValidation`: after the guards and after the body is parsed (the account key is in the body), before validation
//   and before the handler, so before any password hashing. So a request refused by CSRF or with a body that cannot be parsed is NOT
//   counted: it reached neither the database nor a hash, and it has no account key. Every other request IS counted, including one that
//   then fails: a failing request must still use up an attempt.
//   ITS OWN TRANSACTION. The hits commit before the handler starts, so nothing the handler does can undo them.
//   KEYS. HMAC-SHA-256 with RATE_LIMIT_KEY_SECRET, never the raw value and never a plain hash: a plain SHA-256 of an IPv4 address or a
//   likely email is reversed by trying every candidate (measured, note N218). Rotating the secret resets the counters for one window.
//   ADDRESS. `request.clientAddress` only (client-address.ts, going-public stop 5b, N447): CF-Connecting-IP behind Render and
//   Cloudflare when every condition there holds, otherwise `request.ip`, which the `trustProxy` setting decides. IPv4 is the whole address, an IPv4-mapped IPv6 address is that
//   IPv4, and IPv6 is grouped by /64: a client holding a whole prefix must not get a new counter per address.
//   ACCOUNT. The SUBMITTED email, after the normalization of the data layer (trim, then lower case), whether or not the account exists.
//   USER. The session's user id (stop 5b: change password, whose body names no email). Each kind keys under its own label.
//   DEMO. The caller's demo organization (going-public stop 6.2, the owner's choice, N451): on a route that declares a `demo` bucket,
//   the session user's demo is read (`demo.identity`, one primary-key read of demo_members, in its own transaction) and its organization
//   is the key, so every audited write of one demo, by whichever of its people, counts in one bucket. A real account has no demo and
//   counts nothing. The read is inside the failure rule below: if it fails, the route answers 503.
//   GLOBAL. One key for the whole service (the demo's daily cap). No route declares it (the route policy refuses one): POST /demo counts
//   it in its handler, after the address buckets and the storage fuse, so a refused request never takes one of the day's places.
//   FAILURE. If the limiter's own database call fails, the route answers 503: these routes are the attack surface, so it fails closed.
//
// STATED LIMITS. A fixed window lets a burst at its boundary reach twice the limit. A client holding a /56 or /48 can rotate through many
// /64s; the per-account limit applies whatever the address. Because the account key is the email, an attacker who knows a victim's address
// can slow the victim's login (ADR 0013 D4).

/** Eight hextets of an IPv6 address, or null. A zone id is dropped; a trailing dotted quad becomes two hextets. */
function hextets(ip: string): number[] | null {
  const [address] = ip.split("%");
  if (address === undefined || !isIPv6(address)) return null;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  const text =
    dotted === null
      ? address
      : `${dotted[1]}${((Number(dotted[2]) << 8) | Number(dotted[3])).toString(16)}:${((Number(dotted[4]) << 8) | Number(dotted[5])).toString(16)}`;
  const parse = (part: string) =>
    part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16));
  const [head = "", tail] = text.split("::");
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** What identifies a client, before it is keyed: the IPv4 address, or the /64 of an IPv6 one. */
export function addressMaterial(ip: string): string {
  if (isIPv4(ip)) return `v4:${ip}`;
  const groups = hextets(ip);
  if (groups === null) return `other:${ip}`;
  const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (mapped) {
    const [high = 0, low = 0] = groups.slice(6);
    return `v4:${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `v6:${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}/64`;
}

/** How many hex characters of the keyed hash a log line keeps: 64 bits, enough to follow one client through the logs. */
export const CLIENT_PSEUDONYM_HEX_LENGTH = 16;

/**
 * The client as a log line names it (note N220): a keyed hash under its OWN label, so a value in a log cannot be matched to a stored
 * rate-limit key, and truncated. It is still personal data: whoever holds the secret can test a guess, and rotating the secret breaks the
 * linkage. It uses the same grouping as the limiter, so an IPv6 client is its /64.
 */
export function clientPseudonym(ip: string, secret: string): string {
  return hmacSha256(secret, `log-client|${addressMaterial(ip)}`)
    .toString("hex")
    .slice(0, CLIENT_PSEUDONYM_HEX_LENGTH);
}

/** The submitted email as the data layer would read it: trimmed and lower-cased. */
export const accountMaterial = (email: string): string => email.trim().toLowerCase();

function submittedEmail(request: FastifyRequest): string | undefined {
  const body = request.body as { email?: unknown } | null | undefined;
  const email = body?.email;
  return typeof email === "string" && email.trim() !== "" ? email : undefined;
}

export interface RateLimiterOptions {
  database: Database;
  keySecret: string;
}

/**
 * What a key is made from, before it is keyed. Each kind has its OWN label (domain separation, the owner's decision (6), note N226), and a
 * label holds no `|`, so the material of one kind can never equal the material of another whatever the value: an email that looks like an
 * address, or a user id typed as an email, still keys a different counter. The log pseudonym's label (`log-client|`) is a fourth.
 */
export function keyMaterial(
  kind: "address" | "account" | "user" | "organization" | "demo" | "global",
  value: string,
): string {
  switch (kind) {
    case "demo":
      return `demo|${value}`;
    case "global":
      return `global|${value}`;
    case "address":
      return `address|${addressMaterial(value)}`;
    case "account":
      return `account|${accountMaterial(value)}`;
    case "user":
      return `user|${value}`;
    case "organization":
      return `organization|${value}`;
  }
}

/**
 * A request's counters. An account bucket counts only when the body names an email; a body without one still counts by address. A user
 * bucket counts the session's user (a session route, so the guards have proved the identity before this hook); with no identity it counts
 * nothing, which cannot happen on a session route, because the guard has already answered 401.
 */
function planHits(
  request: FastifyRequest,
  declared: readonly RateLimitBucket[],
  secret: string,
  demoOrganizationId: string | undefined,
) {
  return declared.flatMap((bucket) => {
    const { key } = RATE_LIMIT_BUCKETS[bucket];
    let value: string | undefined;
    if (key === "global") throw new Error("a route declared the global bucket");
    if (key === "demo") value = demoOrganizationId;
    else if (key === "address") value = request.clientAddress;
    else if (key === "account") value = submittedEmail(request);
    // The organization of an organization route, as the group's membership hook proved it (preParsing, before this preValidation hook):
    // never the raw path value, so a stranger's 404 is not counted against the organization (orgs-and-invites stop 5).
    else if (key === "organization") value = request.organization?.organizationId;
    else value = request.identity?.userId;
    if (value === undefined) return [];
    return [{ bucket, keyHash: hmacSha256(secret, keyMaterial(key, value)) }];
  });
}

/** The caller's demo organization, read only when a declared bucket is keyed by it and there is a session; undefined otherwise. */
async function callerDemo(
  database: Database,
  request: FastifyRequest,
  declared: readonly RateLimitBucket[],
): Promise<string | undefined> {
  const userId = request.identity?.userId;
  if (
    userId === undefined ||
    !declared.some((bucket) => RATE_LIMIT_BUCKETS[bucket].key === "demo")
  ) {
    return undefined;
  }
  const demo = await withUser(database, userId, (scope) => scope.demo.identity());
  return demo?.organizationId;
}

export function installRateLimiter(app: FastifyInstance, options: RateLimiterOptions): void {
  app.addHook("preValidation", async (request, reply) => {
    const declared = request.routeOptions.config?.rateLimit;
    if (declared === undefined) return undefined;
    let exceeded: number[];
    try {
      const planned = planHits(
        request,
        declared,
        options.keySecret,
        await callerDemo(options.database, request, declared),
      );
      exceeded = await withUnscoped(options.database, async (scope) => {
        const retries: number[] = [];
        for (const { bucket, keyHash } of planned) {
          const { max, windowSeconds } = RATE_LIMIT_BUCKETS[bucket];
          const hit = await scope.rateLimits.hit({ bucket, keyHash, windowSeconds });
          if (hit.count > max) retries.push(hit.resetsInSeconds);
        }
        return retries;
      });
    } catch (error) {
      request.log.error({ err: error }, "the rate limiter failed, refusing the request");
      return reply
        .code(503)
        .header("retry-after", String(RATE_LIMIT_FAILURE_RETRY_SECONDS))
        .send(temporarilyUnavailableBody(request.id));
    }
    if (exceeded.length === 0) return undefined;
    request.log.warn({ limitedBuckets: declared }, "a rate limit refused a request");
    return reply
      .code(429)
      .header("retry-after", String(Math.max(...exceeded)))
      .send(rateLimitedBody(request.id));
  });
}
