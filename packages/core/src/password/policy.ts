import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";
import { COMMON_PASSWORDS } from "./common-passwords.js";
import { PASSWORD_MAX_INPUT_UNITS } from "./constants.js";
import type { PasswordPolicyReason } from "./errors.js";

// The password policy (auth step, stop 2; ADR 0013): a length rule and a short list of refusals, and NO composition rules
// (NIST SP 800-63B: "must contain a digit and a symbol" makes people write Password1!). It returns REASONS AS CODES and never
// echoes the password. What it decides, each with a test:
//
//   * SIZE FIRST. A raw input longer than PASSWORD_MAX_INPUT_UNITS (1024 UTF-16 code units) is refused as `too_long` before it
//     is normalized or hashed, so an enormous body costs nothing.
//   * UNICODE. The password is normalized with NFKC (so the same password typed with a full-width or a composed spelling is
//     one password), and its length is counted in CODE POINTS after that: 12 to 128. A pair of UTF-16 code units for one
//     emoji counts once, and a combining sequence that composes counts as it composes.
//   * NUL AND CONTROL CHARACTERS ARE REFUSED (`invalid_characters`): every Unicode control character (category Cc, which holds
//     NUL, tab, newline and the C1 controls) and every UNPAIRED SURROGATE. A NUL can truncate a password in C code further
//     down a chain and a newline breaks a form field; an unpaired surrogate is encoded as U+FFFD by UTF-8, so two different
//     passwords would hash alike. Ordinary spaces, including inside the password, are allowed, and nothing is trimmed: a
//     password is what the person typed (after NFKC).
//   * THE ADDRESS. A password equal to the account's email address, or to its local part (before the last @), compared after
//     NFKC and lower-casing, is refused (`same_as_email`).
//   * THE DENYLIST. A password in the small committed list (common-passwords.ts), compared after NFKC and lower-casing, is
//     refused (`common`).

export interface PolicyContext {
  /** The account's email address, when there is one (sign-up and reset have it). */
  email?: string;
}

export type PolicyResult =
  { ok: true; normalized: string } | { ok: false; reasons: PasswordPolicyReason[] };

const CONTROL_OR_LONE_SURROGATE = /[\p{Cc}\p{Cs}]/u;

/** True when the input may be hashed at all: a string within the size cap. Cheap: it does not normalize. */
export function withinInputSize(password: unknown): password is string {
  return typeof password === "string" && password.length <= PASSWORD_MAX_INPUT_UNITS;
}

export function evaluatePolicy(password: unknown, context: PolicyContext = {}): PolicyResult {
  if (typeof password !== "string") return { ok: false, reasons: ["invalid_type"] };
  if (!withinInputSize(password)) return { ok: false, reasons: ["too_long"] };

  const normalized = password.normalize("NFKC");
  const reasons: PasswordPolicyReason[] = [];

  if (CONTROL_OR_LONE_SURROGATE.test(normalized)) reasons.push("invalid_characters");

  const length = [...normalized].length; // code points
  if (length < PASSWORD_MIN_CODE_POINTS) reasons.push("too_short");
  if (length > PASSWORD_MAX_CODE_POINTS) reasons.push("too_long");

  const folded = normalized.toLowerCase();
  if (context.email !== undefined && typeof context.email === "string") {
    const address = context.email.normalize("NFKC").trim().toLowerCase();
    const at = address.lastIndexOf("@");
    const local = at > 0 ? address.slice(0, at) : address;
    if (address !== "" && (folded === address || folded === local)) reasons.push("same_as_email");
  }
  if (COMMON_PASSWORDS.has(folded)) reasons.push("common");

  return reasons.length === 0 ? { ok: true, normalized } : { ok: false, reasons };
}
