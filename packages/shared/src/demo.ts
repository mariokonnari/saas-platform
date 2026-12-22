import { z } from "zod";

// The demo's shared constants (going-public stop 6; ADR 0016's amendments of 2026-12-22; brief notes N449 to N451).

/**
 * The reserved domain of every demo address (the owner's choice at sub-step 6.1, N450): `.example` is reserved by RFC 2606 for
 * examples, so no address under it can receive mail. Every fictional demo user's address ends with `@demo.example`, and from 6.2 a demo
 * organization may invite only addresses at this domain, and a real organization, sign-up and the email routes refuse them.
 */
export const DEMO_EMAIL_DOMAIN = "demo.example";

/** The domain of an address, lower-cased: what follows its LAST `@`, or "" when it has none. */
function domainOf(email: string): string {
  const at = email.trim().lastIndexOf("@");
  return at < 0
    ? ""
    : email
        .trim()
        .slice(at + 1)
        .toLowerCase();
}

/** An address a demo organization may invite: a non-empty local part at exactly the reserved domain. */
export function isDemoAddress(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.lastIndexOf("@") > 0 && domainOf(trimmed) === DEMO_EMAIL_DOMAIN;
}

/**
 * An address under the reserved domain or one of its subdomains: reserved for the demo, so a real organization never invites one, sign-up
 * never takes one, and forgot-password and resend never enqueue mail for one (nothing under `.example` can receive it).
 */
export function isReservedDemoAddress(email: string): boolean {
  const domain = domainOf(email);
  return domain === DEMO_EMAIL_DOMAIN || domain.endsWith(`.${DEMO_EMAIL_DOMAIN}`);
}

/**
 * The global cap: V demos a UTC day, by the Q1 rule (V + K) x S x H <= m x (L - U) with the smoke test's demos K inside V (F2), S = 203,776
 * bytes measured in 6.1, H = 125 days, m = 0.5, L = 1 GiB and U = 10 MiB: 531,628,032 / 25,472,000 = 20.87, so 20 (N450).
 */
export const DEMO_GLOBAL_PER_DAY = 20;

/**
 * The storage fuse (the owner, at 6.1's approval; N450, N451): no new demo once the branch's logical data size is above m x L, half of
 * Neon's 1 GB limit, so demos stop while logins and every other write still have the other half. Neon counts "the total logical size of
 * all databases on the branch", which its documentation reads with `sum(pg_database_size(datname)) FROM pg_database` (N451).
 */
export const DEMO_STORAGE_FUSE_BYTES = 0.5 * 1024 ** 3;

/** The fuse reads the size at most this often (about once a minute, the owner's instruction). */
export const DEMO_STORAGE_READ_INTERVAL_SECONDS = 60;

/** The code of the "demo is full" answer: the global cap for today, or the storage fuse. */
export const DEMO_FULL_CODE = "demo_full";

/** The code of a refusal that only a demo account gets: change password (it has none) and create an organization. */
export const DEMO_ACCOUNT_CODE = "demo_account";

/** The code of an invitation address the organization may not invite: outside the demo domain in a demo, inside it elsewhere. */
export const DEMO_ADDRESS_DOMAIN_CODE = "address_domain_refused";

const sessionAnswer = {
  organizationId: z.uuid(),
  userId: z.uuid(),
  expiresAt: z.iso.datetime(),
  csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
};

/** `POST /demo` (201): the visitor's new demo, who they are in it (its owner), when it ends, and the new session's CSRF token. */
export const demoStartResponseSchema = z.object(sessionAnswer).strict();
export type DemoStartResponse = z.infer<typeof demoStartResponseSchema>;

/** `POST /demo/switch`: the person of the caller's own demo to become. Any other shape is a 400; a person who is not one is the one refusal. */
export const demoSwitchBodySchema = z.object({ userId: z.string().max(64) }).strict();

/** `POST /demo/switch` (200): who the visitor is now, and the new session's CSRF token. */
export const demoSwitchResponseSchema = z.object(sessionAnswer).strict();
export type DemoSwitchResponse = z.infer<typeof demoSwitchResponseSchema>;

/** The `demo` of `GET /auth/me`: the caller's demo, or null for a real account. */
export const authMeDemoSchema = z
  .object({ organizationId: z.uuid(), expiresAt: z.iso.datetime() })
  .strict()
  .nullable();

/** The body of the "demo is full" 429: when the global cap reopens (the next UTC day), or null for the storage fuse, which has no time. */
export const demoFullBodySchema = z
  .object({
    error: z.object({ code: z.literal(DEMO_FULL_CODE), message: z.string() }).strict(),
    reopensAt: z.iso.datetime().nullable(),
    requestId: z.string(),
  })
  .strict();
