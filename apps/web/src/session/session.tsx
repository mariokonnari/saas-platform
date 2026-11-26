import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ApiClient, Me } from "../api/client.js";

// Who is signed in, for the whole app (auth stop 7a). The answer comes from the server only: `GET /auth/me` when the app starts, the
// login answer after a login, and "signed out" after a logout or after ANY 401 on a request that needs a session (the client tells us).
// Nothing is cached in storage: a reload asks the server again, so a session ended elsewhere (log out everywhere, a password reset) is
// seen at the next load. The page shows nothing that depends on the session until the first answer arrives (`loading`).
//
// Orgs-and-invites stop 6a: `onSignedOut` is called the moment the page becomes signed out, BEFORE the next render, so the app can clear
// what belonged to the session (the query cache, D12) before any screen could read it. `from` is set when this page logged the person out
// (Log out, Log out everywhere) and absent after a 401 (src/App.tsx says what each removes).

export type Session =
  | { status: "loading" }
  /**
   * `loggedOut` is set when THIS page logged the person out, so the login page can say so: "here" after Log out, "everywhere" after Log out
   * everywhere (stop 7b). It travels in the session, not in the router's state: the gate then makes the one redirect (account to login),
   * and no second navigation can race it.
   */
  | { status: "signed-out"; loggedOut?: LoggedOutFrom }
  | { status: "signed-in"; user: Me }
  /** `/auth/me` failed for another reason (the API is down, or busy): we do not know, so the page says so and offers a retry. */
  | { status: "unknown"; error: unknown };

export type LoggedOutFrom = "here" | "everywhere";

export interface SessionContextValue {
  session: Session;
  client: ApiClient;
  /** After a successful login: the user from the login answer. */
  signedIn(user: Me): void;
  /** After a 401 anywhere (the client calls it). */
  signedOut(): void;
  /** After the person pressed Log out (or Log out everywhere) and the API agreed (a 204, or the 401 of a session already gone). */
  loggedOut(from: LoggedOutFrom): void;
  /** Ask `/auth/me` again (the retry of the `unknown` state). */
  reload(): void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({
  client,
  onSignedOut,
  children,
}: {
  client: ApiClient;
  onSignedOut?: (from?: LoggedOutFrom) => void;
  children: ReactNode;
}) {
  const [session, setSession] = useState<Session>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    client.me().then(
      (user) =>
        active &&
        setSession(user === null ? { status: "signed-out" } : { status: "signed-in", user }),
      (error: unknown) => active && setSession({ status: "unknown", error }),
    );
    return () => {
      active = false;
    };
  }, [client, attempt]);

  useEffect(
    () =>
      client.onUnauthorized(() => {
        onSignedOut?.();
        setSession({ status: "signed-out" });
      }),
    [client, onSignedOut],
  );

  const signedIn = useCallback((user: Me) => setSession({ status: "signed-in", user }), []);
  const signedOut = useCallback(() => {
    onSignedOut?.();
    setSession({ status: "signed-out" });
  }, [onSignedOut]);
  const loggedOut = useCallback(
    (from: LoggedOutFrom) => {
      onSignedOut?.(from);
      setSession({ status: "signed-out", loggedOut: from });
    },
    [onSignedOut],
  );
  const reload = useCallback(() => {
    setSession({ status: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  const value = useMemo(
    () => ({ session, client, signedIn, signedOut, loggedOut, reload }),
    [session, client, signedIn, signedOut, loggedOut, reload],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error("useSession is used outside the SessionProvider.");
  return value;
}
