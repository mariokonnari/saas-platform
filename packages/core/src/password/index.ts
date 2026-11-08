// The password module of packages/core (auth step, stop 2): hashing, verification, the policy and the gate. Server-side infrastructure
// only: no domain logic, no database, nothing from packages/db or the apps. The functions below use ONE hasher made when this
// module is first imported, so its dummy hash (for unknown accounts) exists before the first login. `createPasswordHasher` is the
// seam for tests that change the constants, count derivations or fill the gate.
import { createPasswordHasher } from "./hasher.js";
import { evaluatePolicy, type PolicyContext } from "./policy.js";
import type { PasswordPolicyReason } from "./errors.js";

const hasher = createPasswordHasher();

/** Validates the policy (throws `PasswordPolicyError` with reason codes) and returns the PHC string to store. */
export const hashPassword = hasher.hash;
/** True if the password matches. The unknown-account path: pass `null` as the stored hash. */
export const verifyPassword = hasher.verify;
/** The login function: exactly one derivation whatever `stored` is, and `needsRehash` after a correct password with an old hash. */
export const checkPassword = hasher.check;
/** True when the stored hash is weaker than the current constants or is not a usable hash. */
export const needsRehash = hasher.needsRehash;

export type PolicyOutcome = { ok: true } | { ok: false; reasons: PasswordPolicyReason[] };

/** The policy alone, with no hashing: reason CODES, never the password. A flow calls it BEFORE it consumes a token (landing row of stop 1b). */
export function validatePassword(password: unknown, context?: PolicyContext): PolicyOutcome {
  const result = evaluatePolicy(password, context);
  return result.ok ? { ok: true } : { ok: false, reasons: result.reasons };
}

export {
  createPasswordHasher,
  type PasswordCheck,
  type PasswordHasher,
  type PasswordHasherOptions,
} from "./hasher.js";
export { createGate, type Gate, type GateOptions } from "./gate.js";
export {
  PasswordBusyError,
  PasswordHashError,
  PasswordPolicyError,
  type PasswordPolicyReason,
} from "./errors.js";
export type { PolicyContext } from "./policy.js";
export * from "./constants.js";
