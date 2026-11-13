import { createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import { AuthDataError } from "../../src/auth-input.js";

// Test support for the auth repositories (stop 1b). Every digest, token and hash is built from random bytes at run time
// (CLAUDE.md rule 15): nothing here is a credential-looking literal.

/** A SHA-256-sized digest, the only thing the data layer ever receives for a session or a token. */
export const digest = (): Buffer => createHash("sha256").update(randomBytes(16)).digest();

/** A CSRF token: 32 random bytes as 43 base64url characters. */
export const csrf = (): string => randomBytes(32).toString("base64url");

/** An argon2id PHC-shaped string made of random bytes: the shape the CHECK accepts, no real hash. */
export const phc = (): string =>
  `$argon2id$v=19$m=19456,t=2,p=1$${randomBytes(16).toString("base64url")}$${randomBytes(32).toString("base64url")}`;

export const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");

/** Every spelling of a secret that could end up in a message: hex, base64, base64url and the bytes as text. */
export function spellings(value: Uint8Array | string): string[] {
  const buffer = typeof value === "string" ? Buffer.from(value) : Buffer.from(value);
  return [
    typeof value === "string" ? value : "",
    buffer.toString("hex"),
    buffer.toString("base64"),
    buffer.toString("base64url"),
    `\\x${buffer.toString("hex")}`,
  ].filter((spelling) => spelling.length > 0);
}

/** The whole visible surface of an error: its text, its stack and every own property, serialized. */
export function everythingAbout(error: unknown): string {
  const parts: string[] = [String(error)];
  if (error instanceof Error) {
    parts.push(error.message, error.stack ?? "");
    for (const key of Object.getOwnPropertyNames(error)) {
      parts.push(`${key}=${JSON.stringify((error as unknown as Record<string, unknown>)[key])}`);
    }
  }
  return parts.join("\n");
}

/** Runs something that must be refused with an AuthDataError, and returns it. */
export async function authError(run: () => PromiseLike<unknown>): Promise<AuthDataError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AuthDataError) return error;
    throw error;
  }
  throw new Error("This was expected to be refused with an AuthDataError, and it succeeded.");
}

/**
 * Runs `run` in a process whose clock (`Date`) is `offsetMs` away from the real one. Only `Date` is faked, so the driver's
 * timers still work. The database's clock does not move: a repository that reads the PROCESS clock gives another answer, which
 * is how the tests tell the two clocks apart (they agree to the millisecond otherwise).
 */
export async function inProcessClock<T>(offsetMs: number, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + offsetMs));
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

export const YEAR_MS = 365 * 24 * 3600 * 1000;
