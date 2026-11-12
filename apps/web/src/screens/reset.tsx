import { PASSWORD_RESET_TTL_SECONDS } from "@saas/shared";
import { TokenPasswordPage, type TokenPasswordConfig } from "./token-password.js";

// Reset (auth stop 7b; ADR 0013 D1 rule 1, the flow table, the stop 5b amendment). The link of the password-reset email is
// `/reset#token=...`, valid 1 hour by the database's clock. start.tsx has taken the token out of the URL before this page rendered, with the
// same code as verify (verify/fragment-token.ts). On success the API has stored the new password and ended EVERY session of the account,
// and logs nobody in, so the page goes to the login page. Every bad token (unknown, expired, reused, a verification token) is the one
// invalid_or_expired_token, and the page offers a new reset email.

const HOURS = PASSWORD_RESET_TTL_SECONDS / 3600;
const WORKS_FOR = `A reset link works for ${HOURS} ${HOURS === 1 ? "hour" : "hours"}.`;

const RESET: TokenPasswordConfig = {
  path: "/reset",
  title: "Choose a new password",
  intro:
    "After this, every device that is logged in to your account is logged out, and you log in with the new password.",
  submitLabel: "Set new password",
  failedTitle: "The password was not changed",
  noToken: {
    title: "Open the link from your email",
    message: `This page needs the link from your password reset email. Open the email and select the link again. ${WORKS_FOR} If it has expired, ask for a new one.`,
  },
  deadLinkNextStep: `Ask for a new reset email. ${WORKS_FOR}`,
  newLink: { to: "/forgot-password", label: "Ask for a new link" },
  send: (client, input) => client.resetPassword(input),
  notice: "password_reset",
  endsSessions: true,
};

export function ResetPage() {
  return <TokenPasswordPage config={RESET} />;
}
