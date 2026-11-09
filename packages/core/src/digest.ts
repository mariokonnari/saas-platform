import { createHash, createHmac } from "node:crypto";

/**
 * SHA-256 of a value, as the 32 raw bytes the data layer stores (auth step, stop 3b; ADR 0003 rule 2 and ADR 0013). A session cookie
 * is hashed here, so a database leak does not yield usable cookies. It is a plain digest and not a password hash on purpose: the input
 * is 256 random bits, so there is nothing to guess and nothing for a slow hash to protect.
 */
export function sha256(value: string | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * HMAC-SHA-256, as 32 raw bytes (auth stop 4, note N218). A rate-limit key is an IP address or a likely email, which a plain hash does not
 * protect: every candidate can be tried. With a server-side key a database dump alone reveals nothing.
 */
export function hmacSha256(key: string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}
