import type { Me } from "../api/client.js";
import { useSession } from "./session.js";

/** The signed-in person, for a page behind RequireSession (which renders nothing else). Throws if used outside one: that is a bug. */
export function useSignedInUser(): Me {
  const { session } = useSession();
  if (session.status !== "signed-in")
    throw new Error("useSignedInUser is used outside RequireSession.");
  return session.user;
}
