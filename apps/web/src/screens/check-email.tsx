import { EMAIL_VERIFICATION_TTL_SECONDS } from "@saas/shared";
import { Link } from "../components/link.js";
import { Page } from "./page.js";

// The one result of sign-up (auth stop 7a). Worded so it is true in every case the API cannot reveal: a new address gets a link, an
// unverified one a new link, an existing account an "account exists" email with a login link (ADR 0013, the flow table).

const HOURS = EMAIL_VERIFICATION_TTL_SECONDS / 3600;

export function CheckEmailPage() {
  return (
    <Page title="Check your email">
      <p className="text-body">
        We sent a message to the address you entered. Open the link in it to choose your password.
        The link works for {HOURS} hours.
      </p>
      <p className="text-body text-muted">
        Nothing arrived? Check your spam folder, or sign up again with the same address to get a new
        link.
      </p>
      <p className="text-body">
        <Link to="/login">Back to log in</Link>
      </p>
    </Page>
  );
}
