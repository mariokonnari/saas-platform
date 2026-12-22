import { randomBytes } from "node:crypto";
import type { Database } from "@saas/db";
import type { SessionSettings } from "@saas/shared";
import { buildApp, type BuildAppOptions } from "../../src/app.js";

// The real app for a test that needs no database. The database it gets was not made by `createDatabase`, so any use of it throws
// (`withUnscoped` finds no connection for it): a route that answers normally here has not touched a session, a user or anything else.

export const TEST_ORIGIN = "http://app.example.test";

/** The headers a same-origin browser request carries, for a test that is not about CSRF. */
export const SAME_ORIGIN = { origin: TEST_ORIGIN } as const;

export const TEST_SESSION: SessionSettings = {
  cookieName: "__Host-sid",
  idleSeconds: 604_800,
  absoluteSeconds: 2_592_000,
  touchSeconds: 300,
};

export const databaseThatRefuses = (): Database => ({ close: async () => undefined });

export function buildTestApp(
  options: Omit<
    BuildAppOptions,
    "database" | "session" | "appOrigin" | "rateLimitKey" | "signUp" | "demo"
  > &
    Partial<
      Pick<
        BuildAppOptions,
        "database" | "session" | "appOrigin" | "rateLimitKey" | "signUp" | "demo"
      >
    >,
) {
  return buildApp({
    database: databaseThatRefuses(),
    // Sign-up open, as outside production (SIGNUP_ENABLED defaults to true there); a test of the closed case passes `signUp: false`.
    signUp: true,
    // The demo off, as outside production (DEMO_ENABLED defaults to false there); a test of the demo passes `demo: true`.
    demo: false,
    session: TEST_SESSION,
    appOrigin: TEST_ORIGIN,
    rateLimitKey: randomBytes(32).toString("base64url"),
    ...options,
  });
}
