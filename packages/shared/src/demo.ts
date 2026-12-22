// The demo's shared constants (going-public stop 6; ADR 0016's amendment of 2026-12-22; brief notes N449 and N450).

/**
 * The reserved domain of every demo address (the owner's choice at sub-step 6.1, N450): `.example` is reserved by RFC 2606 for
 * examples, so no address under it can receive mail. Every fictional demo user's address ends with `@demo.example`, and from 6.2 a demo
 * organization may invite only addresses at this domain.
 */
export const DEMO_EMAIL_DOMAIN = "demo.example";
