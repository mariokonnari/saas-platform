// The named constants of password hashing and policy (auth step, stop 2; ADR 0013 D7 and the passwords section; ADR 0003 "the
// hashing parameters are configuration constants, not hard-coded"). They live HERE, in packages/core, and not in packages/shared
// where the ADR's wording puts the auth constants: packages/core declares no dependency on packages/shared, and adding one would
// change the lockfile, which this step may not do. The numbers move (or are re-exported) when stop 3 creates the shared auth-policy
// module and its dependency is a visible change (note N200).

/** The hash this module WRITES (OWASP's documented minimum for argon2id: 19 MiB, 2 passes, 1 lane). Raising them is a change here and `needsRehash` upgrades hashes at login. */
export const ARGON2_MEMORY_KIB = 19_456;
export const ARGON2_PASSES = 2;
export const ARGON2_PARALLELISM = 1;
export const ARGON2_SALT_BYTES = 16;
export const ARGON2_TAG_BYTES = 32;
/** The only version this module reads or writes (0x13). Node's API has no version option: it always computes version 19. */
export const ARGON2_VERSION = 19;

// What a STORED hash may ask of `verify`. A hash read from the database is not trusted: a row written by an attacker (or by a
// bug) could name 4 TiB of memory, and `verify` would try to allocate it. So the parser refuses anything outside these bounds
// BEFORE any memory is asked for. The bounds are above what this module writes, so a later increase of the constants above
// (up to the bounds) still verifies the hashes of both generations; raising a bound is a deliberate edit here.

/** 64 MiB: 3.4 times what is written today. With the gate (PASSWORD_CONCURRENCY) the worst case is this times the gate size. */
export const MAX_STORED_MEMORY_KIB = 65_536;
/** Time is proportional to memory times passes: 65536 KiB x 6 passes is about 10 times the cost of today's hash. */
export const MAX_STORED_PASSES = 6;
export const MAX_STORED_PARALLELISM = 4;
export const MIN_STORED_SALT_BYTES = 8; // Node's own minimum
export const MAX_STORED_SALT_BYTES = 64;
export const MIN_STORED_TAG_BYTES = 16;
export const MAX_STORED_TAG_BYTES = 64;
/** The database CHECK `user_credentials_password_hash_check` holds the stored string to 255 characters. */
export const MAX_STORED_HASH_LENGTH = 255;

// The policy (ADR 0013): length, not composition rules (NIST SP 800-63B).
export const PASSWORD_MIN_CODE_POINTS = 12;
export const PASSWORD_MAX_CODE_POINTS = 128;
/**
 * The longest raw input looked at, in UTF-16 code units, checked BEFORE normalizing or hashing so that an enormous body costs
 * nothing. It is well above anything the policy accepts (128 code points; NFKC can shrink a sequence a few times over, never
 * a hundred) and far below what could cost memory.
 */
export const PASSWORD_MAX_INPUT_UNITS = 1024;

// The gate around hashing. Each hash holds ~19 MiB and one libuv thread-pool thread for ~45 ms; the pool (4 threads by default)
// is shared with fs, DNS and other asynchronous crypto, so the gate must stay BELOW the pool size or a burst of logins starves
// everything else (measured, note N200: with 4 hashes on a pool of 4, an unrelated fs.stat waited one whole hash time).
export const PASSWORD_CONCURRENCY = 2;
/** Requests waiting for a slot beyond this fail at once: a flood must not queue without bound. */
export const PASSWORD_QUEUE_LIMIT = 32;
/** How long a request waits for a slot before it fails with PasswordBusyError (the API turns it into 503). */
export const PASSWORD_WAIT_MS = 2_000;
