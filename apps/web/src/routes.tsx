import { Navigate, type RouteObject } from "react-router";
import { AccountPage } from "./screens/account.js";
import { CheckEmailPage } from "./screens/check-email.js";
import { LoginPage } from "./screens/login.js";
import { NotFoundPage } from "./screens/not-found.js";
import { SignUpPage } from "./screens/sign-up.js";
import { VerifyPage } from "./screens/verify.js";
import { RequireSession, RequireSignedOut } from "./session/gate.js";

// The pages of the app (auth stop 7a; react-router 8.4.0, ADR 0013 D8). One list, so a test can compare it with the paths the worker
// writes into its emails (the landing row "The links in the emails name pages that do not exist yet"). /forgot-password and /reset are
// stop 7b; until then a link to them shows the "not found" page, and the test holds them on a list that must shrink.

export const PATHS = {
  home: "/",
  signUp: "/sign-up",
  checkEmail: "/check-email",
  verify: "/verify",
  login: "/login",
  account: "/account",
} as const;

export function appRoutes(): RouteObject[] {
  return [
    { path: PATHS.home, element: <Navigate to={PATHS.account} replace /> },
    {
      path: PATHS.signUp,
      element: (
        <RequireSignedOut>
          <SignUpPage />
        </RequireSignedOut>
      ),
    },
    { path: PATHS.checkEmail, element: <CheckEmailPage /> },
    // Not gated: a link from an email is followed whoever is signed in on this browser, and the POST, not the page, decides.
    { path: PATHS.verify, element: <VerifyPage /> },
    {
      path: PATHS.login,
      element: (
        <RequireSignedOut>
          <LoginPage />
        </RequireSignedOut>
      ),
    },
    {
      path: PATHS.account,
      element: (
        <RequireSession>
          <AccountPage />
        </RequireSession>
      ),
    },
    { path: "*", element: <NotFoundPage /> },
  ];
}
