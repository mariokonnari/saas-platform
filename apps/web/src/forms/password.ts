import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";
import { PASSWORD_MESSAGES } from "../api/errors.js";

// The client's check of a new password (auth stop 7a). A HINT, never the authority: the server runs the whole policy (the length after
// NFKC, the denylist, control characters, the address rule) and its code is what the page finally shows. This checks only what can be
// checked without the server, with the same numbers (packages/shared) and the same counting: code points after NFKC, as the server
// counts them, not UTF-16 units (an emoji is one code point and two units).

export const PASSWORD_HINT = `Use ${PASSWORD_MIN_CODE_POINTS} to ${PASSWORD_MAX_CODE_POINTS} characters. A few unrelated words make a good one.`;

export function passwordProblem(value: string): string | undefined {
  if (value === "") return "Enter a password.";
  const length = [...value.normalize("NFKC")].length;
  if (length < PASSWORD_MIN_CODE_POINTS) return PASSWORD_MESSAGES.password_too_short;
  if (length > PASSWORD_MAX_CODE_POINTS) return PASSWORD_MESSAGES.password_too_long;
  return undefined;
}
