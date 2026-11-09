import { randomBytes } from "node:crypto";
import { sha256 } from "./digest.js";

// The single-use token of a verification or reset email (auth stop 5; ADR 0013 D1, ADR 0005). 32 random bytes as base64url. The raw value
// exists only in the email: the worker makes it, stores its SHA-256 and sends the link, and the API hashes what comes back.

const EMAIL_TOKEN_BYTES = 32;

/** 32 bytes in base64url is exactly 43 characters. */
const EMAIL_TOKEN_TEXT = /^[A-Za-z0-9_-]{43}$/;

export const newEmailToken = (): string => randomBytes(EMAIL_TOKEN_BYTES).toString("base64url");

/** Anything else is not a token and is refused without a database read. */
export const isWellFormedEmailToken = (value: unknown): value is string =>
  typeof value === "string" && EMAIL_TOKEN_TEXT.test(value);

/** What the database holds in place of the token. */
export const emailTokenDigest = (token: string): Buffer => sha256(token);
