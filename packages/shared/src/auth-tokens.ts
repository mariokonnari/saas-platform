import { z } from "zod";

/**
 * What a single-use emailed token is for (ADR 0013). The list is the single source, like ROLES: the database CHECK
 * `auth_tokens_purpose_check` is built from it by packages/db and a test compares the two, so a purpose cannot exist
 * in the code and not in the database, or the other way round. A token of one purpose must never work for another:
 * every lookup names the purpose, and the CHECK stops a third value from being stored.
 */
export const AUTH_TOKEN_PURPOSES = ["email_verification", "password_reset"] as const;

export type AuthTokenPurpose = (typeof AUTH_TOKEN_PURPOSES)[number];

export const authTokenPurposeSchema = z.enum(AUTH_TOKEN_PURPOSES);
