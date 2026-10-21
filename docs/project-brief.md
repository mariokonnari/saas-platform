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
- **Audit hash-chain checkpoints** (tamper-evidence against a database owner or hosting provider: periodic hashes over closed ranges and a verification job; core is database-enforced append-only only)
- **Separate security log** (authentication events such as failed logins, which have no organization and so are outside the audit log; IP address and user agent would go here or in the audit side table with a retention rule)
- **Dark mode** (a second value set for the semantic tokens, contrast re-checks for every pair, hairline retuning, shadow and image review, a toggle and persistence if manual, and axe and Playwright runs in both themes)
- **Automated traceability script** (maps each ADR's required-tests list to test names and reports missing ones; core relies on a manual traceability review in the security-hardening phase)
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
- **PostgreSQL.** The database is PostgreSQL, with three roles (see Database roles below). pg-boss's own schema is migrated by a separate pipeline command under the migration role (confirmed in ADR 0007).
- **Same-site deployment approach (ADR 0007, final phase).** Either a shared registrable domain with subdomains (`app.` and `api.`) or one origin behind a reverse proxy. The code works under both.

## Database roles

Three roles, each with its own credentials. The application never holds the migration or the erasure credentials.

| Role | Privileges | Used by |
|---|---|---|
| **Migration** (table owner) | Schema changes (DDL), including creating partitions and dropping expired ones, and the pg-boss schema migration. No row writes through the application. | The deploy pipeline's migration command; the audit partition maintenance command; test setup (ADR 0008). |
| **Runtime** | Data access only (no DDL). On the audit tables `INSERT` and `SELECT` only, and never `UPDATE`, `DELETE` or `TRUNCATE` on `audit_logs` or `UPDATE` on `audit_subjects`. | The API, the worker, and the connections made by tests (ADR 0008). |
| **Erasure** | `SELECT` and `DELETE` on `audit_subjects` only, and no privilege on any other table. | Only the erasure maintenance command run by an operator. Never an API route, never an application job. |

If pg-boss cannot be told not to migrate itself (assumption 17), a fourth role confined to the pg-boss schema is added here and recorded in ADR 0007.

## Exceptions register

Every exception to ADR 0001 (every tenant query is scoped; no raw SQL outside the data layer) and to ADR 0005's system-context rule (a job with no organization can reach only global tables) is listed here. An exception is recorded in an ADR, never by editing an accepted ADR, and is added here **before** it is built. The ADR index marks the amended ADR.

| # | Rule excepted | Exception | ADR | Reason | Guard |
|---|---|---|---|---|---|
| 1 | ADR 0001, rule 5 | The erasure lookup finds which organizations hold a person's `audit_subjects` rows, with a read-only query not scoped to one organization. | ADR 0010 | Erasure of one person needs to find every organization that holds their subject rows. | A maintenance command, never an API route or job; runs under the erasure role, so database privileges limit it to `SELECT` and `DELETE` on `audit_subjects`; reviewed SQL; the deleting statements stay scoped to one organization; tested. |
| 2 | ADR 0001, rule 5 (transparency) | Partition maintenance performs table-level DDL on tenant-owned audit tables, with no row access through the application. | ADR 0010 | Retention works by dropping time partitions, never by `DELETE`. | Runs under the migration role from the pipeline or a scheduler; no application code path; the maintenance command never issues `DELETE`; tested. |

ADR 0005's system-context rule: **no exceptions so far.** Cross-organization maintenance beyond erasure (for example expired-invitation cleanup) will be decided in the orgs-and-invites phase with a new ADR (candidate 0011), and listed here before it is built.

## ADR index

The order is fixed. Options are always presented first and the owner chooses (see `CLAUDE.md`). Update the status here when an ADR is accepted.

| # | Title | Status |
|---|---|---|
| 0001 | [Tenancy model](adr/0001-tenancy-model.md) | Accepted, amended by 0010 (erasure lookup) |
| 0002 | [User, organization and membership data model](adr/0002-user-org-membership-model.md) | Accepted |
| 0003 | [Auth: sessions vs JWT](adr/0003-auth-sessions-vs-jwt.md) | Accepted |
| 0004 | [RBAC model](adr/0004-rbac-model.md) | Accepted |
| 0005 | [Background jobs](adr/0005-background-jobs.md) | Accepted |
| 0006 | [Stripe source of truth and webhook strategy](adr/0006-stripe-source-of-truth-and-webhooks.md) | Accepted |
| 0007 | [Repo structure, stack and data access](adr/0007-repo-structure-and-stack.md) | Accepted |
| 0008 | [Testing strategy](adr/0008-testing-strategy.md) | Accepted |
| 0009 | [UI styling approach](adr/0009-ui-styling-approach.md) | Accepted |
| 0010 | [Audit log design](adr/0010-audit-log-design.md) | Accepted |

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
  - **ADR 0010 (decided):** a change with no human actor (a webhook-driven plan change) is audited with the system actor type and the label `stripe-webhook`.
  - **Money and ship phase:** processing is split into a system job and a tenant job (accepted in ADR 0006; the single-job alternative with an audited context switch was rejected because it widens the system-context loophole). The advisory lock uses a short timeout, and lock type is settled at implementation. The skipped-transition rule (check the mirror before sending an event-driven email) is decided at the billing-email step, and dunning and grace policy in the usage-limits step.
- **README / public descriptions:** must not claim that refresh-token rotation (or JWT auth) is implemented. It is explained in ADR 0003 and not built. They must also say that Stripe runs in **test mode only** and no real payments are processed.
- **ADR 0004 (accepted):** fixed roles (owner, admin, member, viewer) with a permission matrix in code, one authorization function, deny by default, and an `own` / `any` scope for projects. It places constraints on later work:
  - **ADR 0007 / 0008:** the framework must let CI enumerate the route table (every route declares a policy), and a lint rule must ban role-name checks outside the authorization module.
  - **Teams phase:** the authorization foundation ships right after the audit foundation and before orgs and invites. The owner approves the permission matrix at that step. Confirmed defaults to approve there: billing owner-only; admins manage only members and viewers; role changes are audit events. List and bulk endpoints use `:any` permissions only.
  - **Projects schema:** `created_by_user_id` (see Demo domain).
- **ADR 0007 (accepted):** TypeScript on Node with pnpm workspaces (no Turborepo yet); `apps/web` (React + Vite), `apps/api` (Fastify), `apps/worker`, `packages/shared` (Zod schemas and types), `packages/db` (scoped data layer, the only driver and ORM import); Drizzle with reviewed SQL migrations. It places constraints on later work:
  - **Jobs spike (gate for Drizzle):** if pg-boss cannot share the ORM's transaction, work stops and a superseding ADR picks the fallback.
  - **Scaffold phase (CI):** lint boundary rules (only `packages/db` imports the driver; `apps/web` may not import `packages/db`), a raw-SQL ban, a role-name ban, a route-policy enumeration test, the classification test, a from-scratch migration check, and least-privilege roles (a migration role and a runtime role without DDL). Violating fixtures prove each rule fails CI.
  - **pg-boss schema migration (confirmed in ADR 0007):** a separate pipeline command under the migration role, before the new version starts, outside the ORM history. The runtime role has data access only, and pg-boss is configured not to migrate itself (assumption 17, with a fallback).
  - **ADR 0008 (testing):** tests run against a real PostgreSQL.
  - **ADR 0009 (styling):** the frontend baseline is React + Vite + TypeScript (TanStack Query proposed, router chosen in the design-foundation step).
  - **Final phase:** choose between a shared registrable domain (`app.` and `api.`) and one origin behind a reverse proxy. The code must work under both.
  - **Shared server-side logic (rule 10):** when the first step needs domain logic shared by the API and the worker (for example the Stripe mirror upsert), it goes in a new package (name decided then, for example `packages/core`) that may import `packages/db` and `packages/shared`. Apps may import it, `apps/web` may not, and `packages/db` stays persistence-only. The package is not created yet.
- **ADR 0008 (accepted):** integration-first tests (API in-process on a real PostgreSQL), unit tests only for pure logic, a template database per test file built by the real migration command and used through the runtime role, a scriptable in-memory Stripe fake behind a thin interface, and an opt-in Stripe contract check that is never required in CI. It places constraints on later work:
  - **Scaffold phase (CI):** a Postgres service of a pinned major version, the test harness (template build, cleanup, parallelism cap), the always-run suites with a check that fails on skipped or focused tests, and the lint-fixture meta-tests. Setup instructions for Windows (Docker Desktop or a native Postgres) belong here.
  - **Stripe module (ADR 0006):** the Stripe SDK sits behind a thin interface, and the real adapter stays as thin as possible because only the contract check covers it.
  - **Hosting step:** CI pins a current Postgres major version as a placeholder; this step confirms that the provider offers it (otherwise CI is aligned to what it offers).
  - **Rule 17:** test seams are injected dependencies that default to no-ops in production, with no `NODE_ENV === "test"` branches in application code.
  - **Security-hardening phase:** a traceability review maps each ADR's required-tests list to test names.
  - **Development environment:** a local mail catcher for emails.
  - **UI steps:** a small Playwright smoke suite (a few core flows, a separate CI job) once the UI exists.
- **ADR 0009 (accepted):** Tailwind with the default palette and arbitrary values disabled or linted, seven semantic tokens (surface, text, muted, hairline border, control-border, accent, danger) in two layers (primitive, semantic), a 4px base with an 8px default rhythm, weights 400 and 500 (600 for headings only), 1px borders, visible focus rings, WCAG AA contrast for every semantic pair classified as decorative (no minimum), UI component (3:1) or text (4.5:1); React Aria Components only for dialog, menu, select, tabs, tooltip and toast, with our own button, badge, card and table; light only for the core scope. It places constraints on later work:
  - **Design-foundation step:** starts with a short spike before any screens (below), then creates `docs/design-principles.md` (it must turn "Apple-like" into rules a reviewer can check, and write in the permission-gated control rule: hidden when the role can never use a control, disabled with a reason when only temporarily unavailable, for example a plan limit, with an upgrade prompt shown only to a role with the billing permission), the semantic tokens, the base components and the dev-only `/design` page (excluded from the production build). It also chooses the router, the icon set and the font-loading strategy (system stack with SF by name only, self-hosted Inter as fallback).
  - **Lint and CI (scaffold phase):** lint blocks hard-coded colors and Tailwind arbitrary values, and a token contrast unit test runs in CI; each has a violating fixture (ADR 0008 meta-tests).
  - **Font licence:** no SF font file may ship; a build-output check enforces it.
  - **Accessibility checks:** axe checks in component tests and the Playwright smoke suite (tooling to verify).
  - **Polish phase:** a manual screen-reader pass on the core flows, and a check of the Apple look on an Apple device.
  - **Design-foundation spike (assumptions 27 and 28):** before any screens, build a Dialog, a Select and a Menu with React Aria and Tailwind and check keyboard and focus behavior. It verifies React Aria's API, Tailwind integration and maintenance status, and Tailwind's token restriction. Radix is the fallback, after its own maintenance check.
  - **Dark mode:** a listed stretch item.
- **ADR 0010 (accepted):** a database-enforced append-only audit log (the runtime role has INSERT and SELECT only, plus a trigger blocking UPDATE, DELETE and TRUNCATE), written in the caller's transaction with rollback on failure; the log holds ids, event types and roles only; emails and display names live in `audit_subjects` with their own retention and a narrow erasure path; the `entity.action` taxonomy with strict Zod schemas in `packages/shared`; monthly partitions dropped for retention, never DELETE. It places constraints on later work:
  - **Audit foundation step (start of the Teams phase):** the two partitioned tables, the in-transaction writer with a required audit argument on audited mutations, the trigger and grants, the maintenance command (partition creation and drop, with a headroom check), and the tests listed in the ADR.
  - **Database roles:** a third role, the erasure role, with `SELECT` and `DELETE` on `audit_subjects` only (confirmed; see Database roles). A test proves it cannot read or write any other table. The migration role runs partition maintenance.
  - **Exceptions register:** the erasure lookup across organizations is accepted as a narrow exception to ADR 0001, recorded in ADR 0010 and listed in the register (ADR 0001 itself is not edited; the index marks it "amended by 0010"). It is a maintenance command under the erasure role, never an API route or app job.
  - **Partitions:** created several months ahead in deploy migrations, with a headroom check that alerts and a DEFAULT partition as a safety net (rows landing there are an alarm). Verified with assumption 33.
  - **ADR 0004 matrix step:** `audit:read` for admins and owners only is added to the permission matrix at the authorization foundation step; viewers and members cannot read the log.
  - **Hosting step:** a scheduler or pipeline job to run the maintenance command. Retention of 24 months for the log and 12 months for subjects is a configurable demo default, not a legal claim.
  - **Stripe step (ADR 0006):** webhook-driven plan changes are recorded with the system actor type and the label `stripe-webhook`.
  - **Not core:** IP address and user agent, authentication events (a possible separate security log) and hash-chain checkpoints.

The index is append-only: ADRs created in later phases (for example active-org selection) get a new row, and existing rows are never renumbered.

Not covered by any ADR above yet, and where each will be decided:

- Rate limiting approach and storage: auth phase (its own ADR if the tradeoffs are non-trivial)
- Email provider: jobs-and-email phase
- CI: scaffold phase
- Hosting: final phase (polish and deploy)

Explicit items assigned to phases:

- **Auth phase:** sign-up, login and password-reset responses must not reveal whether an email already has an account (uniform responses, tested). ADR 0002 only covers the invite flow.
- **Auth phase:** decide the CSRF defence mechanism with options presented then (ADR 0003 requires it, `SameSite=Lax` alone is not enough; candidates: a token stored on the session row, `Origin` / `Sec-Fetch-Site` checks, double-submit cookie), test it, and classify any new table (for example password-reset tokens) as tenant-owned or global.
- **Orgs phase:** the concurrency-safe mechanism for the last-owner rule (leave, removal and demotion).
- **Orgs and invites phase:** decide how cross-organization maintenance runs (for example expired-invitation cleanup), because ADR 0005's system context cannot read tenant-owned tables and ADR 0001 scopes every tenant query. A new ADR (candidate number 0011) is created when the first such job is needed, and gets its own row in the index.

## Assumptions to verify at implementation

Claims below come from general knowledge, not from checking current documentation or running code. Each one is verified in the step shown in **Verify in**, before anything is built on it, and **Verified at step** is filled in when that happens (all are "Not yet" today). An assumption marked **Blocks ...** stops the named decision if it turns out false: work on that decision stops and the owning ADR is revisited or superseded first. The others only weaken a rule, and their fallback applies.

| # | Assumption | Source | Verify in | Verified at step | If false, fallback |
|---|---|---|---|---|---|
| 1 | **Blocks ADR 0005 and the Drizzle choice in ADR 0007.** pg-boss can enqueue on the caller's database connection and transaction, so a rolled-back ORM transaction leaves no job. | ADR 0005 | Jobs spike (right after data and tenancy) | Not yet | Superseding ADR using the outbox fallback (an outbox table written in the business transaction and relayed into pg-boss), or a different ORM (for example Kysely), or both. |
| 2 | pg-boss provides retries with exponential backoff, a dead-letter state, recurring (cron) jobs that run once across workers, and de-duplication keys, in its current version. | ADR 0005 | Jobs spike, then the jobs-and-email step | Not yet | Build the missing piece ourselves (for example a single scheduler job guarded by an advisory lock, or a unique-key table for de-duplication), or use Graphile Worker, the other Postgres queue considered. |
| 3 | pg-boss manages its own schema and migrations, and needs particular database permissions (for example creating a schema). It will not appear in the ORM migration history. | ADR 0005, ADR 0007 | Scaffold and jobs spike | Not yet | Adjust the migration role's rights; see assumption 17 for the confined-role fallback. |
| 4 | BullMQ de-duplicates by `jobId` while a job is retained, and the outbox-and-relay pattern behaves as described. Reference material only, not built. | ADR 0005 | Only if Option B is ever revisited | Not yet | Correct the ADR text; nothing is built on it. |
| 5 | **Blocks ADR 0006.** Stripe delivers events at least once, possibly out of order and with retries on non-2xx responses; re-fetching the current object gives the latest state. | ADR 0006 | Stripe step | Not yet | Revisit ADR 0006: add ordering guards (the Option B hybrid for affected objects); the reconciliation job already covers lost events. |
| 6 | **Blocks the signature rule (rule 1) of ADR 0006.** The Stripe SDK verifies webhook signatures from the **raw** request body (with a time tolerance), and Fastify can expose that raw body on the webhook route. | ADR 0006 | Scaffold (Fastify raw body), then the Stripe step | Not yet | Isolate the webhook route in its own Fastify plugin scope with a raw-body content-type parser; if still impossible, a minimal separate webhook receiver in the same repo, with the same inbox. |
| 7 | Stripe idempotency keys make concurrent customer creation safe for one organization (semantics and window as assumed). | ADR 0006 | Stripe step | Not yet | Rely on the unique constraint on `stripe_customers.organization_id` plus a per-organization advisory lock around creation; reconcile any duplicate customer. |
| 8 | The Stripe API version can be pinned consistently for the SDK and the webhook endpoint. | ADR 0006 | Stripe step | Not yet | Pin the SDK version, handle version differences defensively, and test with recorded payloads. |
| 9 | Customer Portal plan changes produce subscription events handled by the same path, and a fetched Checkout Session exposes the customer and subscription ids needed. | ADR 0006 | Stripe step | Not yet | Adjust the fetch (expanded fields) or handle the extra event types; the re-fetch design is unchanged. |
| 10 | Stripe's dashboard keeps events long enough to debug without storing raw payloads, and local webhook forwarding (for example the Stripe CLI) is available. | ADR 0006 | Stripe step | Not yet | Revisit the "no raw payload stored" default with a retention limit; use another forwarding tool. |
| 11 | `*.vercel.app` and `*.onrender.com` are public-suffix domains, so subdomains of them are separate sites for cookie purposes; `localhost` on different ports counts as same-site; `SameSite=Lax` behaves as assumed. | ADR 0003 | Hosting step, and the auth phase | Not yet | Re-evaluate which hosting setups are allowed; the one-origin reverse proxy remains available. |
| 12 | PostgreSQL advisory locks (transaction-level or session-level) behave as assumed with the chosen connection pooling, and case-insensitive unique email is achievable (for example `citext` or a unique index on `lower(email)`). | ADR 0006, ADR 0002 | The data and tenancy step | Not yet | Serialize with a row lock (`SELECT ... FOR UPDATE`) or a pg-boss singleton key per subscription; for email, a unique index on `lower(email)`. |
| 13 | argon2id parameters and the chosen library are acceptable defaults. | ADR 0003 | Auth phase | Not yet | Node's built-in scrypt, or bcrypt with a suitable cost. |
| 14 | **Blocks ADR 0004's route-policy rule and the S1 rationale in ADR 0007.** Fastify's route-registration hook and per-route configuration let CI enumerate every route and its declared policy, and a route without one can be rejected. | ADR 0007, ADR 0004 | Scaffold | Not yet | The Express-style mandatory `defineRoute` helper recorded as the alternative in ADR 0007, with a lint ban on direct route registration. |
| 15 | Zod integrates with Fastify (a type provider or equivalent) for request and response validation and typed handlers. | ADR 0007 | Scaffold | Not yet | Validate with Zod inside the mandatory route helper, or generate Fastify JSON schemas from Zod. |
| 16 | **Blocks the Drizzle choice (O1) in ADR 0007.** Drizzle supports composite foreign keys, CHECK constraints, partial indexes, a custom `citext` type, advisory locks via SQL inside the data layer, and hand-editable SQL migrations, and schema and migrations can be checked for drift. | ADR 0007 | The data and tenancy step | Not yet | Write the unsupported parts as hand-written SQL migrations; if the tool cannot support reviewed SQL migrations or drift checks, revisit with Kysely (O3). |
| 17 | pg-boss can start without applying its own migrations and only verify the schema version, and can be migrated by a separate command. | ADR 0007 | Scaffold and jobs spike | Not yet | Give pg-boss its own database role with schema-changing rights confined to the pg-boss schema, separate from the runtime role for tenant tables, and record the change in ADR 0007. |
| 18 | pnpm's strict dependency resolution stops an app from importing a dependency it does not declare (the driver), as a second guard behind lint. | ADR 0007 | Scaffold | Not yet | Rely on the lint rule alone. |
| 19 | **Blocks the enforcement approach in ADR 0001 (rule 7) and ADR 0007 (rule 1).** ESLint (flat config) can express the boundary, raw-SQL and role-name rules, and CI fails on deliberately violating fixtures. | ADR 0007 | Scaffold | Not yet | A dependency-boundary tool (for example dependency-cruiser) or a custom CI script that scans imports, with the same violating fixtures. |
| 20 | A Vite dev proxy makes the API same-origin in development, and the current Node LTS works with the chosen tools. | ADR 0007 | Scaffold | Not yet | A small local reverse proxy; pin a different supported Node version. |
| 21 | **Blocks the always-run-suites rule (rule 5) of ADR 0008.** CI can detect skipped or focused tests inside the protected suites (a lint rule against `.only` and `.skip` plus a CI check on the runner's report) and fail on them. | ADR 0008 | Scaffold | Scaffold step (planned, not yet done) | A custom CI script that scans the protected suites for `.skip` and `.only`, plus the runner's own focus guard. Either way, a fixture with a deliberately skipped test must fail CI. |
| 22 | Fastify can handle requests in-process (without a network port) with a real database and pg-boss alongside, so API tests run fast and deterministically. | ADR 0008 | Scaffold | Not yet | Run the app on an ephemeral port in tests. |
| 23 | The Stripe SDK exposes a signing helper usable to generate valid test signatures for the real verification path. | ADR 0008 | Stripe step | Not yet | Compute test signatures with the documented signing scheme in a small test helper, covered by its own test. |
| 24 | Creating a database from a template works with our migrated template (no active connections on the template) and with the migration and runtime role privileges as assumed, within `max_connections`. | ADR 0008 | Scaffold | Not yet | Migrate each test database directly (slower), or reduce parallelism. |
| 25 | A Postgres is available on the Windows development machine (Docker Desktop with WSL2, or a native install) and a Postgres service of the same major version is available in CI. | ADR 0008 | Scaffold | Not yet | Native Postgres install instead of Docker; align the CI image to the production target. |
| 26 | A local mail catcher suitable for development exists and can be run locally. | ADR 0008 | Jobs-and-email step | Not yet | A simple local SMTP sink script, or log emails to the console in development. |
| 27 | **Blocks the primitives choice in ADR 0009.** React Aria Components, in its current version, provides dialog, menu, select, tabs, tooltip and toast, works with Tailwind (for example through state attributes), and is actively maintained. | ADR 0009 | Design-foundation spike, before any screens | Design-foundation spike (planned, not yet done) | Radix UI, after checking its own maintenance status; for toast alone, a small own implementation with an `aria-live` region. |
| 28 | Tailwind's current configuration can disable the default palette, expose only the semantic tokens as CSS variables, and block or lint arbitrary values. | ADR 0009 | Design-foundation spike, before any screens (lint part also at scaffold) | Design-foundation spike (planned, not yet done) | A custom lint or CI script for class names, or option B of ADR 0009 (CSS Modules with the same CSS-variable tokens). |
| 29 | Lint (ESLint or a CSS linter) can block hard-coded colors in CSS, inline styles and Tailwind arbitrary values, and a violating fixture proves it fails. | ADR 0009 | Scaffold | Not yet | A custom CI script that scans sources for color literals. |
| 30 | Referencing SF by name in the font stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text"`) uses SF only on devices that already have it, without bundling any SF file, and self-hosted Inter (open licence) is an acceptable fallback; loading it causes no unacceptable flash or delay. | ADR 0009 | Design-foundation step | Not yet | The `system-ui` stack with no web font, or a different open-licence font. |
| 31 | Automated axe checks can run in component tests and in the Playwright smoke suite with our setup. | ADR 0009 | Design-foundation step | Not yet | Run axe in the Playwright suite only, plus the manual keyboard and screen-reader pass. |
| 32 | The `/design` route can be excluded from the production build by build configuration (not by a test branch), and a check can prove it is absent. | ADR 0009, ADR 0008 | Design-foundation step | Not yet | A separate entry point or build flag for the design page; a CI check on the build output. |
| 33 | **Blocks the retention mechanism of ADR 0010.** PostgreSQL declarative range partitioning supports monthly partitions on `occurred_at`, a composite foreign key from `audit_subjects` to `audit_logs` that includes the partition key, a BEFORE row trigger that applies to every partition, a DEFAULT partition that catches rows with no matching partition (so the insert never fails), and dropping an old partition without any row-level `DELETE`. | ADR 0010 | First sub-step of the audit foundation, with throwaway SQL against the real test PostgreSQL | Audit foundation, first sub-step (planned, not yet done) | Write the fallback in ADR 0010 before building anything. Candidates: a single table with batched deletes by a maintenance role (this requires amending ADR 0010's "never DELETE" rule), or partitions without the foreign key, replaced by a constraint trigger and a test. |
| 34 | A TRUNCATE guard works on partitions (statement-level triggers are not inherited by partitions) in the chosen PostgreSQL version. | ADR 0010 | Audit foundation step | Not yet | Rely on privileges as the primary guard, and have the maintenance command create the TRUNCATE-blocking trigger on each new partition. |
| 35 | Partition drop and creation work under the migration (owner) role through a maintenance command, and a missing future partition can be detected before it causes failed writes (a headroom check that alerts, and a DEFAULT partition as the safety net; rows landing there are an alarm). | ADR 0010 | Audit foundation step | Not yet | Detach partitions and archive them instead of dropping; create partitions further ahead. |
| 36 | A strict Zod schema (rejecting unknown keys) can express each audit event's metadata, and the required audit-event argument on data-layer mutations works with the ORM's transaction types so that omitting it is a compile error. | ADR 0010 | Audit foundation step | Not yet | Enforce with a lint rule or a runtime check plus the table-driven test over every auditable operation. |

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
