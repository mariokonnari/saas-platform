# Project Brief

## Purpose

A multi-tenant B2B SaaS built as a portfolio project to prepare for interviews. The product domain is deliberately secondary; the value is in demonstrating production-grade handling of the hard parts of SaaS: tenant isolation, access control, authentication, billing, and reliability.

## Scope

### Core

- **Organizations** (tenants) and membership
- **Invites** (create, send, accept, expire, revoke)
- **Roles and permissions** (RBAC with a fixed set of roles)
- **Stripe subscriptions** with webhooks
- **Usage limits per plan**
- **Audit log**
- **Transactional emails**

### Optional stretch (only if core is done, tested and documented)

- **OAuth** login (core auth is email/password with server-side sessions, per ADR 0003; OAuth would end by creating a session)
- **Custom roles** (core RBAC uses a fixed role set)
- **Postgres RLS** as a second layer of tenant isolation (core isolation is org-scoped queries in application code)
- **Transfer or reassign a removed member's projects** (closes the documented re-join gap from ADR 0004, where a re-joining member regains `own` rights on projects they created)
- **Session list** (user-visible list of their sessions with per-session revoke; core only has "log out everywhere")
- **API tokens** (personal access tokens or API keys with hashed storage, expiry and revocation, for non-browser clients; own ADR when started)
- **Remember-me rotation** (long-lived, hashed, rotating token that mints new sessions, with reuse detection; own ADR when started)

Stretch items are not built by default. If we skip them, they are named in interviews as known extensions, with an explanation of how we would add them.

## Demo domain: projects

The tenant-owned resource is **projects**: `id`, `organization_id`, `name`, `created_by_user_id` (never changes; drives the `own` scope from ADR 0004), timestamps.

- The table lands in the schema during the **data and tenancy** step (Identity phase), so tenant-isolation tests have a real target from the start.
- Its API and UI come later, in the **projects and audit log** step (Teams phase).
- It also gives usage limits something concrete to count (e.g. projects per plan).

## Skills to demonstrate

| Area | Specifics |
|---|---|
| Multi-tenancy | Tenant isolation, org-scoped queries, cross-tenant access tests |
| RBAC | Roles, permissions, enforcement points, permission tests |
| Auth | Server-side sessions, CSRF, password reset (OAuth is stretch). JWT and rotating refresh tokens are **explained in ADR 0003, not built** |
| Stripe | Subscriptions, webhooks, idempotency, out-of-order and duplicate events |
| Background jobs | Emails, webhook processing, retries |
| Rate limiting | Auth endpoints, API, per-tenant limits |
| DB migrations | Versioned, reversible where possible, safe for live data |
| Validation | Zod schemas at every boundary |

## Build order

Four phases, each step is one reviewable unit of work.

1. **Foundation:** decisions (ADRs), scaffold, design foundation (creates `docs/design-principles.md`)
2. **Identity:** data and tenancy (incl. `projects` schema), jobs spike (time-boxed gate for ADR 0005), auth, jobs and email
3. **Teams:** audit foundation (table and in-transaction writer), authorization foundation (roles on memberships, authorization function, permission matrix, route registry, deny-by-default CI test), orgs and invites (built behind the authorization foundation), projects (API/UI) and audit query endpoint/UI
4. **Money and ship:** Stripe, usage limits, security hardening, polish and deploy

```mermaid
flowchart LR
    subgraph P1["1. Foundation"]
        direction TB
        A1[Decisions / ADRs] --> A2[Scaffold] --> A3[Design foundation]
    end
    subgraph P2["2. Identity"]
        direction TB
        B1[Data and tenancy<br/>incl. projects schema] --> BS["Jobs spike<br/>rolled-back enqueue leaves no job"] --> B2[Auth] --> B3[Jobs and email]
    end
    subgraph P3["3. Teams"]
        direction TB
        C0[Audit foundation<br/>table + in-transaction writer] --> C1["Authorization foundation<br/>roles, authorize function, matrix,<br/>route registry, CI test"] --> C2[Orgs and invites] --> C3[Projects API/UI<br/>and audit query/UI]
    end
    subgraph P4["4. Money and ship"]
        direction TB
        D1[Stripe] --> D2[Usage limits] --> D3[Security hardening] --> D4[Polish and deploy]
    end
    P1 --> P2 --> P3 --> P4
    S[/"Optional stretch:<br/>OAuth, custom roles, Postgres RLS"/]:::stretch -.-> P2
    S -.-> P3
    classDef stretch stroke-dasharray: 5 5
```

Source: [docs/diagrams/build-order.mmd](diagrams/build-order.mmd). Keep the two in sync.

## Feature-to-skill map

| Feature | Phase | Skills exercised |
|---|---|---|
| Organizations | Teams | Multi-tenancy, migrations, Zod |
| Invites | Teams (after the authorization foundation) | Auth, RBAC, background jobs (email), token security and expiry |
| Roles and permissions | Teams (authorization foundation, before invites) | RBAC, tenancy tests |
| Projects | Identity (schema), Teams (API/UI) | Tenant-owned data, isolation tests |
| Audit log | Teams (table and writer first, query/UI later) | Tenancy, RBAC (who can read it), append-only design |
| Transactional emails | Identity | Background jobs, retries, templating |
| Stripe subscriptions | Money and ship | Webhooks, idempotency, background jobs |
| Usage limits | Money and ship | Plan enforcement, rate limiting, tenancy |

## Non-negotiable rules

(Full list in `CLAUDE.md`.)

- Every query on tenant-owned data is scoped to an organization.
- Every security-relevant behavior (auth, permissions, tenancy) has a test.
- Every ADR and feature has a Mermaid diagram in `docs/diagrams/`.
- No architecture decision is made without presenting options and getting the owner's choice.

## Constraints

- **PostgreSQL is the database.** It is a given, not an open decision, and has no ADR of its own.

### Hosting constraints so far

- **Custom domain (ADR 0003).** The frontend and API must be same-site: a shared registrable domain (for example `app.example.com` and `api.example.com`), or one origin behind a reverse proxy. Two different shared public-suffix hosts, such as a frontend on `*.vercel.app` and an API on `*.onrender.com`, will not work.
- **Long-lived worker (ADR 0005).** A worker process that stays running (or scheduled invocations) is required, so serverless-only hosting does not fit.
- **Public HTTPS webhook endpoint (ADR 0006).** Stripe must be able to reach the deployed API over HTTPS. In development, deliveries are forwarded locally (tool chosen at implementation).
- **PostgreSQL.** The database is PostgreSQL. How pg-boss's own schema is migrated, and with what database permissions, is settled in ADR 0007.

## ADR index

The order is fixed. Options are always presented first and the owner chooses (see `CLAUDE.md`). Update the status here when an ADR is accepted.

| # | Title | Status |
|---|---|---|
| 0001 | [Tenancy model](adr/0001-tenancy-model.md) | Accepted |
| 0002 | [User, organization and membership data model](adr/0002-user-org-membership-model.md) | Accepted |
| 0003 | [Auth: sessions vs JWT](adr/0003-auth-sessions-vs-jwt.md) | Accepted |
| 0004 | [RBAC model](adr/0004-rbac-model.md) | Accepted |
| 0005 | [Background jobs](adr/0005-background-jobs.md) | Accepted |
| 0006 | [Stripe source of truth and webhook strategy](adr/0006-stripe-source-of-truth-and-webhooks.md) | Accepted |
| 0007 | Repo structure and frontend setup (incl. ORM / query layer) | Proposed |
| 0008 | Testing strategy | Proposed |
| 0009 | UI styling approach | Proposed |
| 0010 | Audit log design | Proposed |

Proposed means planned, not yet decided.

Constraints from accepted ADRs on upcoming ones:

- **ADR 0003 (accepted):** server-side sessions, identity-only (from ADR 0002): membership and role are looked up per request, never trusted as claims. It places two constraints on later work:
  - **ADR 0005:** background jobs must support recurring jobs (expired-session cleanup).
  - **ADR 0007:** the frontend and API must be **same-site** in development and production (see Hosting constraints so far).
- **ADR 0005 (accepted):** Postgres-backed jobs (pg-boss), enqueued in the same transaction as the business write, at-least-once with idempotent handlers, ids-only payloads, handlers through the scoped data layer, system jobs in a narrow system context. It places constraints on later work:
  - **Jobs spike (gate):** right after the data and tenancy step, a time-boxed spike proves that a pg-boss job enqueued inside an ORM transaction that rolls back does not exist afterwards. If it passes, the helper becomes the real enqueue module. If it fails, work stops and a superseding ADR with the outbox fallback is proposed.
  - **ADR 0007 (and the scaffold):** the ORM's transaction connection must be usable by pg-boss for enqueue. pg-boss's own schema migration will not appear in the ORM migration history, so ADR 0007 must say who runs it and with what database permissions. The ADR 0001 classification test allowlists the pg-boss schema as infrastructure (a global table with a stated reason).
  - **Hosting:** see Hosting constraints so far.
  - **Auth phase:** whether Redis is needed (for example for rate limiting) is decided there; ADR 0005 does not require it.
  - **Invites and auth steps:** secret-bearing emails (invite, password reset) use the accepted approach: the handler generates the token, stores only its hash, then sends. A retry may send a second link and invalidates the first. Details are decided in those steps.
- **ADR 0006 (accepted):** Stripe is the authority; the app keeps a local mirror refreshed by webhook-triggered jobs that re-fetch the current object; entitlements are read only from the mirror; reconciliation is core; test mode only. It places constraints on later work:
  - **ADR 0007 / 0008:** the webhook route needs the **raw request body** for signature verification; tests need a Stripe API fake or fixtures and CI must never call the real Stripe API; a dependency rule keeps the global customer mapping inside the Stripe module.
  - **ADR 0001 classification test:** `stripe_events` and `stripe_customers` are global with stated reasons; `subscriptions` is tenant-owned.
  - **ADR 0010:** how a change with no human actor (a webhook-driven plan change) is audited.
  - **Money and ship phase:** processing is split into a system job and a tenant job (accepted in ADR 0006; the single-job alternative with an audited context switch was rejected because it widens the system-context loophole). The advisory lock uses a short timeout, and lock type is settled at implementation. The skipped-transition rule (check the mirror before sending an event-driven email) is decided at the billing-email step, and dunning and grace policy in the usage-limits step.
- **README / public descriptions:** must not claim that refresh-token rotation (or JWT auth) is implemented. It is explained in ADR 0003 and not built. They must also say that Stripe runs in **test mode only** and no real payments are processed.
- **ADR 0004 (accepted):** fixed roles (owner, admin, member, viewer) with a permission matrix in code, one authorization function, deny by default, and an `own` / `any` scope for projects. It places constraints on later work:
  - **ADR 0007 / 0008:** the framework must let CI enumerate the route table (every route declares a policy), and a lint rule must ban role-name checks outside the authorization module.
  - **Teams phase:** the authorization foundation ships right after the audit foundation and before orgs and invites. The owner approves the permission matrix at that step. Confirmed defaults to approve there: billing owner-only; admins manage only members and viewers; role changes are audit events. List and bulk endpoints use `:any` permissions only.
  - **Projects schema:** `created_by_user_id` (see Demo domain).
- **ADR 0010 scope:** append-only enforcement, what to record and never record, PII / email snapshot minimization, retention. It must be accepted before the audit foundation step at the start of the Teams phase.

The index is append-only: ADRs created in later phases (for example active-org selection) get a new row, and existing rows are never renumbered.

Not covered by any ADR above yet, and where each will be decided:

- Language, framework, runtime: ADR 0007
- Rate limiting approach and storage: auth phase (its own ADR if the tradeoffs are non-trivial)
- Email provider: jobs-and-email phase
- CI: scaffold phase
- Hosting: final phase (polish and deploy)

Explicit items assigned to phases:

- **Auth phase:** sign-up, login and password-reset responses must not reveal whether an email already has an account (uniform responses, tested). ADR 0002 only covers the invite flow.
- **Auth phase:** decide the CSRF defence mechanism with options presented then (ADR 0003 requires it, `SameSite=Lax` alone is not enough; candidates: a token stored on the session row, `Origin` / `Sec-Fetch-Site` checks, double-submit cookie), test it, and classify any new table (for example password-reset tokens) as tenant-owned or global.
- **Orgs phase:** the concurrency-safe mechanism for the last-owner rule (leave, removal and demotion).

## Assumptions to verify at implementation

Claims below come from general knowledge, not from checking current documentation or running code. Each one is verified in the step shown, before anything is built on it. If one turns out false, the owning ADR is revisited (or superseded) first.

| # | Assumption | Source | Verify in |
|---|---|---|---|
| 1 | pg-boss can enqueue on the caller's database connection and transaction, so a rolled-back ORM transaction leaves no job. **The whole of ADR 0005 depends on this.** | ADR 0005 | Jobs spike (right after data and tenancy) |
| 2 | pg-boss provides retries with exponential backoff, a dead-letter state, recurring (cron) jobs that run once across workers, and de-duplication keys, in its current version. | ADR 0005 | Jobs spike, then the jobs-and-email step |
| 3 | pg-boss manages its own schema and migrations, and needs particular database permissions (for example creating a schema). It will not appear in the ORM migration history. | ADR 0005 | ADR 0007 (who runs it, with what permissions) |
| 4 | BullMQ de-duplicates by `jobId` while a job is retained, and the outbox-and-relay pattern behaves as described. Reference material only, not built. | ADR 0005 | Only if Option B is ever revisited |
| 5 | Stripe delivers events at least once, possibly out of order and with retries on non-2xx responses; re-fetching the current object gives the latest state. | ADR 0006 | Stripe step |
| 6 | The Stripe SDK verifies webhook signatures from the **raw** request body (with a time tolerance), and the chosen framework can expose that raw body on the webhook route. | ADR 0006 | ADR 0007, then the Stripe step |
| 7 | Stripe idempotency keys make concurrent customer creation safe for one organization (semantics and window as assumed). | ADR 0006 | Stripe step |
| 8 | The Stripe API version can be pinned consistently for the SDK and the webhook endpoint. | ADR 0006 | Stripe step |
| 9 | Customer Portal plan changes produce subscription events handled by the same path, and a fetched Checkout Session exposes the customer and subscription ids needed. | ADR 0006 | Stripe step |
| 10 | Stripe's dashboard keeps events long enough to debug without storing raw payloads, and local webhook forwarding (for example the Stripe CLI) is available. | ADR 0006 | Stripe step |
| 11 | `*.vercel.app` and `*.onrender.com` are public-suffix domains, so subdomains of them are separate sites for cookie purposes; `localhost` on different ports counts as same-site; `SameSite=Lax` behaves as assumed. | ADR 0003 | Hosting step, and the auth phase |
| 12 | PostgreSQL advisory locks (transaction-level or session-level) behave as assumed with the chosen connection pooling, and case-insensitive unique email is achievable (for example `citext` or a unique index on `lower(email)`). | ADR 0006, ADR 0002 | ADR 0007, the data and tenancy step |
| 13 | argon2id parameters and the chosen library are acceptable defaults. | ADR 0003 | Auth phase |

Also unverified: none of the Mermaid diagrams has been reviewed visually. They are checked only to parse and render without errors.

## Risks and gaps

- **Stripe comes last.** It is the most interview-visible feature and also the one that depends on everything before it. If time runs short, it is Stripe and hardening that get squeezed. Mitigation: keep each earlier step small, and decide early whether a thin Stripe slice (checkout, one webhook, idempotency) can be pulled forward if the schedule slips.
- **Eight skill areas is still a lot.** Marking OAuth, custom roles and RLS as stretch helps, but the core is substantial. We cut from the end of a phase, not by weakening tests or diagrams.
- **Stripe needs test mode and a way to receive webhooks locally.** This adds tooling (e.g. Stripe CLI) that we have not chosen yet.
- **Production concerns beyond a solo project** (scale, multi-region, compliance) are out of reach. We name them as known limits rather than imply otherwise.
- **No UI before the design foundation step.** `CLAUDE.md` rule 11 references `docs/design-principles.md`, which does not exist until then. Any UI work before it would have nothing to follow, so the order above must hold.

## Process

1. For each step: explain, present options for any architecture choice, wait for the owner's choice, implement one small step, test, diagram, stop for review.
2. Record each decision as an ADR from `docs/adr/0000-template.md`.

## Out of scope for now

Anything not listed under Scope (for example: SSO/SAML, custom domains, data export/GDPR tooling, an admin back-office, multi-region). These can be revisited later and should be named as extensions in interviews, not built.
