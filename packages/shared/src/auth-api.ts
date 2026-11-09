import { z } from "zod";

// The wire contract of the auth API (auth stop 3b; ADR 0013 "The flows"). Pure Zod and constants: the API validates against these and
// the web client will read the same types.

/** The header that carries the CSRF token on every state-changing request of a session (ADR 0013 D3). */
export const CSRF_HEADER = "x-csrf-token";

/** The one error code of every CSRF failure, whichever check refused the request (ADR 0013 D3). */
export const CSRF_REJECTED_CODE = "csrf_rejected";

/** `GET /auth/me` takes nothing. */
export const authMeQuerySchema = z.object({}).strict();

/** What `GET /auth/me` answers (ADR 0013: `200 {user, csrfToken}`). The CSRF token is 32 random bytes as 43 base64url characters. */
export const authMeResponseSchema = z
  .object({
    user: z
      .object({
        id: z.uuid(),
        name: z.string(),
        email: z.string(),
        emailVerifiedAt: z.iso.datetime().nullable(),
      })
      .strict(),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();

export type AuthMeResponse = z.infer<typeof authMeResponseSchema>;
