import {
  ARGON2_VERSION,
  MAX_STORED_HASH_LENGTH,
  MAX_STORED_MEMORY_KIB,
  MAX_STORED_PARALLELISM,
  MAX_STORED_PASSES,
  MAX_STORED_SALT_BYTES,
  MAX_STORED_TAG_BYTES,
  MIN_STORED_SALT_BYTES,
  MIN_STORED_TAG_BYTES,
} from "./constants.js";

// The PHC string format of an argon2id hash, written and read by hand (Node's argon2 returns raw bytes):
//   $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<tag>      (salt and tag: base64 without padding)
// The parser is STRICT. A stored hash is read from a table and is not trusted, so anything but exactly this shape is "not a hash":
// the algorithm name is case-sensitive and must be argon2id (an argon2i or argon2d string is refused, not verified as something
// else), the version must be 19, the three parameters must appear in the order m, t, p with plain decimal numbers (no sign, no
// leading zero, no spaces) inside bounds, and the salt and tag must be canonical base64 of a sane length. Refusal happens before
// any memory is asked for.

export interface Argon2Cost {
  memoryKiB: number;
  passes: number;
  parallelism: number;
}

export interface ParsedHash extends Argon2Cost {
  salt: Buffer;
  tag: Buffer;
}

const NUMBER = "(0|[1-9][0-9]{0,9})";
const BASE64 = "[A-Za-z0-9+/]";
// base64 characters for N bytes without padding: ceil(N * 4 / 3). 8 bytes: 11, 64 bytes: 86, 16 bytes: 22.
const length = (bytes: number) => Math.ceil((bytes * 4) / 3);
const PHC = new RegExp(
  `^\\$argon2id\\$v=${ARGON2_VERSION}\\$m=${NUMBER},t=${NUMBER},p=${NUMBER}\\$(${BASE64}{${length(MIN_STORED_SALT_BYTES)},${length(MAX_STORED_SALT_BYTES)}})\\$(${BASE64}{${length(MIN_STORED_TAG_BYTES)},${length(MAX_STORED_TAG_BYTES)}})$`,
);

const unpadded = (bytes: Buffer): string => bytes.toString("base64").replace(/=+$/, "");

/** Canonical, unpadded base64 to bytes, or null: re-encoding must give the same text, so non-canonical trailing bits are refused. */
function decode(text: string, min: number, max: number): Buffer | null {
  const bytes = Buffer.from(text, "base64");
  if (bytes.length < min || bytes.length > max) return null;
  return unpadded(bytes) === text ? bytes : null;
}

export function encodePhc(cost: Argon2Cost, salt: Buffer, tag: Buffer): string {
  return `$argon2id$v=${ARGON2_VERSION}$m=${cost.memoryKiB},t=${cost.passes},p=${cost.parallelism}$${unpadded(salt)}$${unpadded(tag)}`;
}

/** The parsed hash, or null for anything that is not exactly a sane argon2id v19 string. Never throws. */
export function parsePhc(stored: unknown): ParsedHash | null {
  if (typeof stored !== "string" || stored.length > MAX_STORED_HASH_LENGTH) return null;
  const match = PHC.exec(stored);
  if (match === null) return null;
  const memoryKiB = Number(match[1]);
  const passes = Number(match[2]);
  const parallelism = Number(match[3]);
  if (parallelism < 1 || parallelism > MAX_STORED_PARALLELISM) return null;
  if (passes < 1 || passes > MAX_STORED_PASSES) return null;
  // Node requires memory >= 8 x parallelism and rounds DOWN to a multiple of 4 x parallelism: a value that is not one is refused
  // instead of meaning something else than it says.
  if (memoryKiB < 8 * parallelism || memoryKiB > MAX_STORED_MEMORY_KIB) return null;
  if (memoryKiB % (4 * parallelism) !== 0) return null;
  const salt = decode(match[4]!, MIN_STORED_SALT_BYTES, MAX_STORED_SALT_BYTES);
  const tag = decode(match[5]!, MIN_STORED_TAG_BYTES, MAX_STORED_TAG_BYTES);
  if (salt === null || tag === null) return null;
  return { memoryKiB, passes, parallelism, salt, tag };
}
