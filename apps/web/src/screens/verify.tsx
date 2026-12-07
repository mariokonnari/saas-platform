import { useSignUpState } from "../session/sign-up-open.js";
import { TokenPasswordPage, type TokenPasswordConfig } from "./token-password.js";

// Verify (auth stop 7a; ADR 0013 D1 B). The link of the email is `/verify#token=...`; the person chooses a password here, which confirms the
// address. No session is created (the flow table), so success goes to the login page, which says the address is confirmed. The page is
// the shared token page (token-password.tsx, stop 7b), so verify and reset cannot drift apart.

const NO_TOKEN_TITLE = "Open the link from your email";

/**
 * While public sign-up is closed (going-public stop 2, ADR 0016 D4), or not yet known, the page sends nobody to /sign-up: no link, and no
 * sentence that says to sign up again. Only the server's answer of "open" adds them (fail closed).
 */
const VERIFY_SIGN_UP_CLOSED: TokenPasswordConfig = {
  path: "/verify",
  title: "Choose your password",
  intro: "This confirms your email address. You will log in with the password next.",
  submitLabel: "Set password",
  failedTitle: "The password was not set",
  noToken: {
    title: NO_TOKEN_TITLE,
    message: "This page needs the link from your email. Open the email and select the link again.",
  },
  send: (client, input) => client.verify(input),
  notice: "verified",
  endsSessions: false,
};

/** Public sign-up open: a dead or missing link says to sign up again, with the link. */
const VERIFY: TokenPasswordConfig = {
  ...VERIFY_SIGN_UP_CLOSED,
  noToken: {
    title: NO_TOKEN_TITLE,
    message:
      "This page needs the link from your email. Open the email and select the link again. If the link has expired, sign up again with the same address to get a new one.",
  },
  deadLinkNextStep: "Sign up again with the same email to get a new link.",
  newLink: { to: "/sign-up", label: "Sign up again" },
};

export function VerifyPage() {
  const open = useSignUpState() === "open";
  return <TokenPasswordPage config={open ? VERIFY : VERIFY_SIGN_UP_CLOSED} />;
}
