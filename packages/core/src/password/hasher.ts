import { argon2 as nodeArgon2, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ARGON2_MEMORY_KIB,
  ARGON2_PARALLELISM,
  ARGON2_PASSES,
  ARGON2_SALT_BYTES,
  ARGON2_TAG_BYTES,
  PASSWORD_CONCURRENCY,
  PASSWORD_QUEUE_LIMIT,
  PASSWORD_WAIT_MS,
} from "./constants.js";
import { PasswordHashError, PasswordPolicyError } from "./errors.js";
import { createGate, type Gate } from "./gate.js";
import { encodePhc, parsePhc, type Argon2Cost, type ParsedHash } from "./phc.js";
import { evaluatePolicy, withinInputSize, type PolicyContext } from "./policy.js";

// Password hashing (auth step, stop 2; ADR 0013 D7): argon2id from Node's own crypto (documented since v24.7.0, no dependency, no
// install script). This file is the whole mechanism; the numbers are in constants.ts, the string format in phc.ts, the policy
// in policy.ts and the gate in gate.ts. What it guarantees, each with a test:
//
//   * ONE DERIVATION ON EVERY PATH. `check` runs exactly one argon2 derivation whether the account exists, does not exist, or has
//     a malformed or hostile stored hash. That is how an unknown account costs the same work as a wrong password, and it is
//     tested by COUNTING derivations, never by timing. (A password that is not a string or is over the size cap is refused
//     before any derivation, for every account alike.)
//   * A HOSTILE STORED HASH COSTS ONLY THE DUMMY. `parsePhc` refuses a hash that asks for more than the bounds BEFORE any memory
//     is requested, and such a hash is treated as "no usable hash": the derivation that runs is the dummy one, with the CURRENT
//     parameters.
//   * CONSTANT-TIME COMPARISON. The derived tag and the stored tag (same length by construction) are compared with
//     `timingSafeEqual`, on every path including the dummy one.
//   * THE GATE. At most PASSWORD_CONCURRENCY derivations run at once (each holds ~19 MiB and a libuv pool thread). A full
//     gate fails with PasswordBusyError after a bounded wait.
//   * NO SECRET IN AN ERROR, and this file never logs. Every failure inside Node's argon2 becomes a PasswordHashError with a fixed
//     message and no cause.

/** One derivation: the password bytes, a salt and the cost; resolves to the raw tag. A seam: a test passes a counting function. */
export type Argon2Derive = (
  message: Buffer,
  nonce: Buffer,
  cost: Argon2Cost & { tagBytes: number },
) => Promise<Buffer>;

export const deriveWithNode: Argon2Derive = (message, nonce, cost) =>
  new Promise<Buffer>((resolve, reject) => {
    try {
      nodeArgon2(
        "argon2id",
        {
          message,
          nonce,
          parallelism: cost.parallelism,
          tagLength: cost.tagBytes,
          memory: cost.memoryKiB,
          passes: cost.passes,
        },
        (error, key) => (error === null ? resolve(Buffer.from(key)) : reject(error)),
      );
    } catch (error) {
      reject(error);
    }
  });

/** What `check` says. `needsRehash` is only ever true after a CORRECT password, because only then is there something to upgrade. */
export interface PasswordCheck {
  ok: boolean;
  needsRehash: boolean;
}

export interface PasswordHasherOptions {
  /** The hashing constants, for a test that changes them. Anything left out is the real constant. */
  cost?: Partial<Argon2Cost & { saltBytes: number; tagBytes: number }>;
  /** The derivation, so a test can count calls and see the parameters. */
  derive?: Argon2Derive;
  /** The comparison, so a test can see that it is the constant-time one that runs. */
  timingSafeEqual?: (a: Buffer, b: Buffer) => boolean;
  gate?: Gate;
  randomBytes?: (size: number) => Buffer;
}

export interface PasswordHasher {
  /** Validates the policy (throws PasswordPolicyError with codes), then hashes: a PHC string of the CURRENT parameters. */
  hash(password: string, context?: PolicyContext): Promise<string>;
  /**
   * The ONE function a login uses. `stored` is the user's hash, or null/undefined when the account does not exist (or has no
   * password yet). Exactly one derivation runs whatever `stored` is. Never throws for a wrong password.
   */
  check(password: unknown, stored: string | null | undefined): Promise<PasswordCheck>;
  /**
   * Makes the dummy hash now (one derivation, not gated) and resolves when it exists; rejects with PasswordHashError if it cannot
   * be made (after the one retry that every use gets). The API awaits it before it listens and refuses to start if it rejects.
   * Calling it again is free once the dummy exists. Never required for correctness: without it the first unknown-account login makes it.
   */
  warmUp(): Promise<void>;
  /** True or false only: the same as `check(...).ok`. */
  verify(password: unknown, stored: string | null | undefined): Promise<boolean>;
  /** True when the stored hash is weaker than the current constants, or is not a usable hash (a malformed one is replaced at the next login). */
  needsRehash(stored: string | null | undefined): boolean;
}

export function createPasswordHasher(options: PasswordHasherOptions = {}): PasswordHasher {
  const cost = {
    memoryKiB: options.cost?.memoryKiB ?? ARGON2_MEMORY_KIB,
    passes: options.cost?.passes ?? ARGON2_PASSES,
    parallelism: options.cost?.parallelism ?? ARGON2_PARALLELISM,
    saltBytes: options.cost?.saltBytes ?? ARGON2_SALT_BYTES,
    tagBytes: options.cost?.tagBytes ?? ARGON2_TAG_BYTES,
  };
  const derive = options.derive ?? deriveWithNode;
  const equal = options.timingSafeEqual ?? timingSafeEqual;
  const random = options.randomBytes ?? randomBytes;
  const gate =
    options.gate ??
    createGate({
      limit: PASSWORD_CONCURRENCY,
      maxQueued: PASSWORD_QUEUE_LIMIT,
      waitMs: PASSWORD_WAIT_MS,
    });

  /** One derivation, with every failure turned into a fixed-message error that keeps no cause (it could name parameters or sizes). */
  const rawDerive = async (
    message: Buffer,
    salt: Buffer,
    forCost: Argon2Cost & { tagBytes: number },
  ): Promise<Buffer> => {
    try {
      return await derive(message, salt, forCost);
    } catch {
      throw new PasswordHashError();
    }
  };

  /** The derivation of a REQUEST: inside the gate, so only a few run at once. */
  const derived = (
    message: Buffer,
    salt: Buffer,
    forCost: Argon2Cost & { tagBytes: number },
  ): Promise<Buffer> => gate.run(() => rawDerive(message, salt, forCost));

  const currentCost = {
    memoryKiB: cost.memoryKiB,
    passes: cost.passes,
    parallelism: cost.parallelism,
    tagBytes: cost.tagBytes,
  };

  // The DUMMY hash, made with the CURRENT parameters from a random password and a random salt. The unknown-account path derives
  // against it, so that path costs what a real one costs.
  //
  // It is made by `warmUp()` (the API awaits it before it listens) or, if nobody called that, by the first unknown-account login.
  // NOTHING IS DERIVED WHEN THE HASHER IS MADE OR WHEN THIS PACKAGE IS IMPORTED (auth stop 3a): the worker and the ops commands
  // import @saas/core and must not pay for ~45 ms and 19 MiB they never use. Without a warm-up the first unknown-account login
  // would cost two derivations and the others one, which is why the API warms up.
  //
  // If making it FAILS (an allocation, a thread), two things must hold. (1) The failure must not become an unhandled rejection:
  // an unhandled rejection ends a Node process. So every attempt carries a handler of its own at once; the failure is kept in the
  // promise and surfaces when a login (or the warm-up) uses it.
  // (2) The failure must not be PERMANENT: if every unknown-account login failed for the rest of the process while known accounts
  // worked, the difference would tell an attacker which addresses exist. So the next use makes a new attempt (one, shared by
  // callers that arrive together). If that fails too, the caller gets a PasswordHashError, as it would for any hash.
  const makeDummy = (): Promise<ParsedHash> => {
    const attempt = (async () => {
      const salt = random(cost.saltBytes);
      const tag = await rawDerive(random(32), salt, currentCost); // once, at start: not a request, so not gated
      return {
        memoryKiB: cost.memoryKiB,
        passes: cost.passes,
        parallelism: cost.parallelism,
        salt,
        tag,
      };
    })();
    attempt.catch(() => undefined); // handled at once: no unhandled rejection, whatever happens to it later
    return attempt;
  };
  let dummy: Promise<ParsedHash> | undefined;
  const currentDummy = (): Promise<ParsedHash> => {
    dummy ??= makeDummy();
    const seen = dummy;
    return seen.catch(() => {
      // the first caller to see the failure retries; the others share that attempt
      if (dummy === seen) dummy = makeDummy();
      return dummy ?? seen;
    });
  };

  const weaker = (parsed: ParsedHash): boolean =>
    parsed.memoryKiB < cost.memoryKiB ||
    parsed.passes < cost.passes ||
    parsed.parallelism < cost.parallelism ||
    parsed.salt.length < cost.saltBytes ||
    parsed.tag.length < cost.tagBytes;

  const prepared = (password: unknown): Buffer | null =>
    withinInputSize(password) ? Buffer.from(password.normalize("NFKC"), "utf8") : null;

  async function check(
    password: unknown,
    stored: string | null | undefined,
  ): Promise<PasswordCheck> {
    const message = prepared(password);
    // Not a string, or over the size cap: refused before any derivation and before looking at the account, the same for all.
    if (message === null) return { ok: false, needsRehash: false };

    const parsed = parsePhc(stored);
    if (parsed === null) {
      // No account, no password yet, or a hash that is not usable (malformed, another algorithm, hostile parameters): the
      // DUMMY derivation, once, with the current parameters, and a comparison that can never succeed.
      const against = await currentDummy();
      const tag = await derived(message, against.salt, {
        ...currentCost,
        tagBytes: against.tag.length,
      });
      equal(tag, against.tag);
      return { ok: false, needsRehash: false };
    }

    const tag = await derived(message, parsed.salt, {
      memoryKiB: parsed.memoryKiB,
      passes: parsed.passes,
      parallelism: parsed.parallelism,
      tagBytes: parsed.tag.length,
    });
    // The derivation is asked for the stored tag's length, so the two always match; a derivation that returned another length
    // (a broken seam) is a mismatch, not an exception from the comparison.
    const ok = tag.length === parsed.tag.length && equal(tag, parsed.tag);
    return { ok, needsRehash: ok && weaker(parsed) };
  }

  return {
    async hash(password, context) {
      const result = evaluatePolicy(password, context);
      if (!result.ok) throw new PasswordPolicyError(result.reasons);
      const salt = random(cost.saltBytes);
      const tag = await derived(Buffer.from(result.normalized, "utf8"), salt, currentCost);
      return encodePhc(cost, salt, tag);
    },
    check,
    async warmUp() {
      await currentDummy();
    },
    async verify(password, stored) {
      return (await check(password, stored)).ok;
    },
    needsRehash(stored) {
      const parsed = parsePhc(stored);
      return parsed === null || weaker(parsed);
    },
  };
}
