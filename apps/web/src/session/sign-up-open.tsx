import { useEffect, useState, type ReactNode } from "react";
import { NotFoundPage } from "../screens/not-found.js";
import { Loading } from "../screens/page.js";
import { useSession } from "./session.js";

// Whether public sign-up is open (going-public stop 2; ADR 0016 D4, the owner's choice Q2 = A). The server says so at `GET /auth/options`
// (SIGNUP_ENABLED); the web shows the sign-up link and the sign-up page only when that answer says it is open.
//
// FAIL CLOSED, the owner's rule: the state starts "pending" (no link), and anything but an answer of `true` is "closed": a network error,
// an error status, an answer of another shape (the client's `authOptions` already turns those into `false`). So a server that cannot be
// asked never shows a link to a route that may answer 404. This is display only: the API's route is not registered when sign-up is off,
// whatever the page shows.

export type SignUpState = "pending" | "open" | "closed";

/** Asks the server once per mount. Display only: the server decides whether the route exists. */
export function useSignUpState(): SignUpState {
  const { client } = useSession();
  const [state, setState] = useState<SignUpState>("pending");
  useEffect(() => {
    let current = true;
    void client.authOptions().then(({ signUp }) => {
      if (current) setState(signUp ? "open" : "closed");
    });
    return () => {
      current = false;
    };
  }, [client]);
  return state;
}

/**
 * The /sign-up route's gate: "Loading" until the server has answered, the page when sign-up is open, and the not-found page otherwise,
 * the same page as any address the app does not have. The form is never shown before the answer, so it cannot flash.
 */
export function RequireSignUpOpen({ children }: { children: ReactNode }) {
  const state = useSignUpState();
  if (state === "pending") return <Loading />;
  if (state === "closed") return <NotFoundPage />;
  return children;
}
