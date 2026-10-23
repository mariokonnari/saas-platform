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
- **Full account deletion and personal-data erasure** (deleting the `users` row with its sessions and memberships, finding invitee-only audit snapshots that have no user id, covering session device information, and a retention policy; core has only the `audit_subjects` erasure path from ADR 0010, which is a design for discussing erasure and not full erasure)
- **Database-level system role** (a distinct database role with grants on global tables only, used by the unscoped context, so the database enforces what code enforces today; core relies on code-level enforcement plus tests, which is weaker than the audit log's database enforcement)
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
- Its API and UI come later, in the **projects and audit query/UI** step (Teams phase).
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

Four phases, each step is one reviewable unit of work. The decisions (ADRs 0001 to 0011) are done. This order resolves the consistency review's findings C-02 and C-03; decisions that must come before a step are named under that step.

1. **Foundation**
   - **(a) Documentation verification pass: done** (2026-10-21). Before anything was built, the current official documentation was read for blocking assumptions 1, 5, 6, 14, 16, 27, 33 and 37 (and 17 and 34 were recorded). The result is in "Documentation verification pass" below.
   - **(b) Scaffold: done.** Built as **six** small sub-steps, each reviewed and committed on its own. The original plan had three; it assumed things that could not be built before the spikes. "The scaffold, as built" below says what exists, and the guardrail landing table says where each item the scaffold could not build now lands.
     - **(b1) Workspace skeleton:** pnpm workspaces, pinned Node and pnpm, a strict TypeScript base.
     - **(b2) Local services and typed environment:** Docker Compose with PostgreSQL and Mailpit, Zod environment loading in each app, the Windows setup guide.
     - **(b3) Lint boundaries, test setup and skipped-test guard:** ESLint import-boundary rules with violating fixtures, Prettier, Vitest in every workspace, the two-layer skipped-test guard.
     - **(b4) Api, worker, ops and web shells:** Fastify `GET /health`, a redacting logger, a generic error handler, graceful shutdown, worker and ops entry points, a React and Vite placeholder behind the dev proxy.
     - **(b5) CI** (pull request #1): GitHub Actions with the `check`, `guard` and `signals` jobs.
     - **(b6) README and setup notes** (this commit): the README, two new working rules, and this rewrite of the brief.
   - **(c) Runnable spike:** Drizzle and pg-boss sharing one transaction on a real PostgreSQL (a rolled-back transaction leaves no job and a committed one leaves exactly one), plus Drizzle capability checks for composite foreign keys, CHECK constraints and advisory locks. This is the gate for ADR 0005 and for the Drizzle choice in ADR 0007. It also takes over from the original scaffold plan the Fastify route-group and raw-body spikes (S8 to S10), the raw-SQL ban, and the `pg-boss` import rule.
   - **(c2) Test harness and roles** (added in b6): the migration and runtime roles, the template database built by the real migration command (with the pg-boss schema step once the spike passes), per-file databases, cleanup, the parallelism cap, and the least-privilege tests of ADR 0008. It is the part of the original scaffold plan (its b3) that needs a real migration command, so it could not be built before the spike.
   - **(d) Design foundation:** starts with the React Aria and Tailwind spike, then creates `docs/design-principles.md`, the semantic tokens, the base components and the dev-only `/design` page. It also takes the hard-coded color and Tailwind arbitrary-value lint bans, which need Tailwind to exist.
2. **Identity**
   - **Data and tenancy:** creates the `users`, `organizations`, `memberships` and `projects` tables, the scoped data layer and the leak suite. Organization selection is already decided (ADR 0011): the organization id is in the URL path and a single pre-handler verifies membership.
   - **Jobs and email:** the email provider decision, the in-memory mailer and a local mail catcher, production use of pg-boss, retries and dead-letter handling, and the recurring session cleanup.
   - **Auth:** sessions, password reset (sent through jobs), verification, and rate limiting, with the rate-limit storage decided in this step. "Verification" is read here as email-address verification, which is new in this order; its design is decided in the auth step.
3. **Teams:** audit foundation (verifying the partitioning behavior first), authorization foundation, orgs and invites (built behind the authorization foundation), projects (API/UI) and audit query endpoint/UI.
4. **Money and ship:** Stripe, usage limits, security hardening, polish and deploy.

```mermaid
flowchart LR
    subgraph P1["1. Foundation"]
        direction TB
        A1["(a) Documentation<br/>verification pass<br/>DONE"] --> A2["(b) Scaffold, DONE<br/>b1 skeleton, b2 services and env,<br/>b3 lint and guard, b4 shells,<br/>b5 CI, b6 README"] --> A3["(c) Runnable spike<br/>Drizzle + pg-boss in one transaction,<br/>composite FK, CHECK, advisory lock,<br/>Fastify route spikes, raw-SQL ban"] --> A3b["(c2) Test harness and roles<br/>migration and runtime roles,<br/>template database, per-file databases,<br/>cleanup, parallelism cap"] --> A4["(d) Design foundation<br/>React Aria spike first"]
    end
    subgraph P2["2. Identity"]
        direction TB
        B1["Data and tenancy<br/>users, organizations, memberships,<br/>projects, scoped layer, leak suite"] --> B2["Jobs and email"] --> B3["Auth<br/>sessions, password reset via jobs,<br/>verification, rate limiting"]
    end
    subgraph P3["3. Teams"]
        direction TB
        C0["Audit foundation<br/>verify partitioning first,<br/>then tables and writer"] --> C1["Authorization foundation<br/>matrix, authorize function,<br/>route registry, CI test"] --> C2["Orgs and invites"] --> C3["Projects and<br/>audit query/UI"]
    end
    subgraph P4["4. Money and ship"]
        direction TB
        D1["Stripe"] --> D2["Usage limits"] --> D3["Security hardening"] --> D4["Polish and deploy"]
    end
    P1 --> P2 --> P3 --> P4
    S[/"Optional stretch items<br/>(see the stretch list)"/]:::stretch -.-> P2
    S -.-> P3
    classDef stretch stroke-dasharray: 5 5
    classDef done fill:#d1fae5,stroke:#047857,color:#1f2937
    class A1,A2 done
```

Source: [docs/diagrams/build-order.mmd](diagrams/build-order.mmd). Keep the two in sync.

### Tables by step

Each application table is created in exactly one step. Every table is classified (tenant-owned or global, with a reason) in the step that creates it, and the classification test knows it.

| Step | Tables created | Notes |
|---|---|---|
| Foundation (b) scaffold | none | Done: no application tables. |
| Foundation (c) runnable spike | none that last | Throwaway scratch tables, and the pg-boss schema, in throwaway databases only. |
| Foundation (c2) test harness and roles | none that last | The template database is built by the real migration command from an empty baseline. The pg-boss schema step is added to the migration command once the runnable spike passes. |
| Foundation (d) design foundation | none | Frontend only. |
| Identity: data and tenancy | `users` (global), `organizations` (tenant root), `memberships` (tenant-owned), `projects` (tenant-owned) | `memberships` includes its `role` column with the four-value database constraint (ADR 0004 rule 7; see the Amendments on ADR 0004). `users` has no credential columns yet. `projects` includes `created_by_user_id`. |
| Identity: jobs and email | none beyond the pg-boss schema (infrastructure) | Any email send-tracking table is decided in this step and classified when created. |
| Identity: auth | `sessions` (global); credential storage for `users` (columns or a table); password-reset and email-verification token tables (global) | Each is classified when created. A rate-limit table exists only if this step chooses Postgres for rate-limit storage. |
| Teams: audit foundation | `audit_logs`, `audit_subjects` (both tenant-owned, partitioned) | |
| Teams: authorization foundation | none | The matrix lives in code. |
| Teams: orgs and invites | `invitations` (tenant-owned) | |
| Teams: projects and audit query/UI | none | The API and UI for tables that already exist. |
| Money and ship: Stripe | `stripe_events` and `stripe_customers` (global), `subscriptions` (tenant-owned) | |
| Money and ship: usage limits | plan-limit counters | Shape decided in this step and classified when created. |
| Security hardening, polish and deploy | none | |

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
- **Dependency policy.** The stack uses exact versions, recorded in the lockfile. Upgrades are deliberate, one package per change, with the test suite as the gate. **Never bypass pnpm's release-age safeguard** (the check that refuses a package version published only hours ago): if a package version is too new, pick an older one or wait. pnpm can add an exclusion to `pnpm-workspace.yaml` on its own during `pnpm add`, so that file is checked after every add (note N37). CI applies the safeguard as configured and never changes it.

### Hosting constraints so far

- **Custom domain (ADR 0003).** The frontend and API must be same-site: a shared registrable domain (for example `app.example.com` and `api.example.com`), or one origin behind a reverse proxy. Two different shared public-suffix hosts, such as a frontend on `*.vercel.app` and an API on `*.onrender.com`, will not work.
- **Long-lived worker (ADR 0005).** A worker process that stays running (or scheduled invocations) is required, so serverless-only hosting does not fit.
- **Public HTTPS webhook endpoint (ADR 0006).** Stripe must be able to reach the deployed API over HTTPS. In development, deliveries are forwarded locally (tool chosen at implementation).
- **PostgreSQL.** The database is PostgreSQL, with three roles (see Database roles below). pg-boss's own schema is migrated by a separate pipeline command under the migration role (confirmed in ADR 0007).
- **Same-site deployment approach (ADR 0007, final phase).** Either a shared registrable domain with subdomains (`app.` and `api.`) or one origin behind a reverse proxy. The code works under both.
- **A production reverse proxy must strip `/api` (note N34).** The browser asks for `/api/...` and the API serves `/...`: the API has no `/api` prefix, because ADR 0011's paths start at `/organizations/`. In development the Vite proxy removes the prefix; the production proxy must do the same, whichever of the two same-site approaches is chosen.

## Database roles

Three roles, each with its own credentials. The application never holds the migration or the erasure credentials.

| Role | Privileges | Used by |
|---|---|---|
| **Migration** (table owner) | Schema changes (DDL), including creating partitions and dropping expired ones, and the pg-boss schema migration. No row writes through the application. | The `apps/ops` migrate and partition-maintenance commands, the deploy pipeline that runs them, and test setup (ADR 0008). |
| **Runtime** | Data access only (no DDL). On the audit tables `INSERT` and `SELECT` only, and never `UPDATE`, `DELETE` or `TRUNCATE` on `audit_logs` or `UPDATE` on `audit_subjects`. | The API, the worker, and the connections made by tests (ADR 0008). |
| **Erasure** | `SELECT` and `DELETE` on `audit_subjects` only, and no privilege on any other table. | Only the erasure command of `apps/ops`, run by an operator. Never an API route, never an application job. |

If pg-boss cannot be told not to migrate itself (assumption 17), a fourth role confined to the pg-boss schema is added here and recorded in ADR 0007.

## Unscoped context

Routes and jobs that act with **no organization** run in the **unscoped context**: an explicit data-layer context, distinct from the organization context (ADR 0011) and distinct from "no context at all", which the scoped layer still rejects (ADR 0001). ADR 0005's "system context" for jobs is this same context. This section is its single definition, and ADR 0011 refers to it.

### What it can reach

1. **Global tables on an allowlist.** Initially `users`, `sessions`, `stripe_events`, `stripe_customers`, the pg-boss infrastructure tables (queue operations only), and the password-reset and email-verification token tables once the auth step creates them. The allowlist equals the set of tables the classification test records as global or infrastructure (ADR 0001 rule 6, ADR 0005 rule 5), and adding a table to it is a deliberate change with a stated reason. Routes using it: login, sign-up, email verification, password reset, logout, the current-user route, the Stripe webhook route, and the system jobs on ADR 0005's allowlist.
2. **A short list of named user-scoped functions, for API routes only and never for jobs:** `listMyOrganizations(userId)`, `createOrganization(userId, ...)` and `acceptInvitation(userId, token)`. ADR 0011 lists those routes as having no organization, yet they touch tenant-owned rows (memberships, organizations, invitations), scoped by the authenticated user or the invitation token instead of an organization. Each is an entry in the exceptions register. **Proposed, not yet confirmed:** this part was added by the resolution pass to make ADR 0011's explicit list workable; confirm it or change it.

### Enforcement for core: in code, plus tests

- The data layer exposes the unscoped context as a **distinct type** whose only members are repositories for the allowlisted tables and the named functions. No repository for any other table is reachable from it, which the type system and a lint rule enforce.
- Handlers of routes marked "no organization" can import only the unscoped context, not the organization-scoped repositories (a boundary lint rule).
- Jobs on the system-jobs allowlist get the global allowlist only, not the named user-scoped functions.

Required tests:
- The unscoped context cannot read or write any tenant-owned table: a fixture that tries fails the type check or lint, and a runtime check rejects the attempt.
- A snapshot test: the allowlist equals the classification test's global and infrastructure tables, so any change is deliberate.
- A handler of a no-organization route that imports an organization-scoped repository fails lint.
- Each named user-scoped function returns or changes only the authenticated user's own rows (user A cannot list, create into or accept for user B).
- Calling the scoped layer with no context at all still fails (ADR 0001).

### Why this is weaker than the audit log, and why it is accepted for now

The audit log's append-only rule is enforced by the database (a role with `INSERT` and `SELECT` only, plus a trigger), so it holds even if the application is compromised. The unscoped context is enforced in application code. Both it and the organization context run as the same runtime database role, which has privileges on every table. A bug that bypasses the data layer, or a SQL injection, could therefore reach tenant tables from a route with no organization, and nothing in the database would stop it.

It is accepted for the core scope because it guards against the realistic failure, a developer's mistake, and because the database-level alternative needs a second connection pool, a role with per-table grants and its own tests, which is a lot for a solo project of this size. A **database-level system role** is a listed stretch item, and Postgres RLS (also a stretch item) would address the same weakness for tenant tables.

### The Stripe tenant stage: a narrow function (required)

The tenant stage of Stripe webhook processing (`process-event`, ADR 0006) updates only its own `stripe_events` row, through **one narrow data-layer function**. It takes the organization context and the event row id, updates the row only where the id matches and its `resolved_organization_id` equals the context organization, and requires exactly one affected row. No other write to `stripe_events` is reachable from the organization context. Tests: marking another organization's event changes nothing and fails; the narrow function is the only exported writer of `stripe_events` from the organization context. See the Amendments on ADR 0006.

## Exceptions register

Every exception to ADR 0001 (every tenant query is scoped; no raw SQL outside the data layer) and to ADR 0005's system-context rule (a job with no organization can reach only global tables) is listed here. `CLAUDE.md` rule 5 reads "No exceptions except those listed in the exceptions register in the brief". An exception is recorded in an ADR, never by editing an accepted ADR's original text, and is added here **before** it is built. The ADR index marks the amended ADR. **Rows 13 to 18 (sub-step F, note N71) are different:** ADR 0007 allows raw SQL inside the data layer, so they do not except an ADR rule. They except the stricter lint rules of note N71, which keep `sql`, `pg` and the raw calls out of `packages/db/src` unless the file is registered here, and they register one known gap in the public surface of `@saas/db` (row 18).

Status values: **Accepted** (decided in an ADR), **Registered** (listed by the resolution pass with its guard defined), **Proposed** (not yet confirmed), **Pending** (the decision is still to be made, and nothing may be built until it is registered), **None** (no such thing exists).

| # | Rule excepted | Exception | ADR | Reason | Guard | Status |
|---|---|---|---|---|---|---|
| 1 | ADR 0001, rule 5 | The erasure lookup finds which organizations hold a person's `audit_subjects` rows, with a read-only query not scoped to one organization. | 0010 | Erasure of one person needs to find every organization that holds their subject rows. | A maintenance command, never an API route or job; runs under the erasure role, so database privileges limit it to `SELECT` and `DELETE` on `audit_subjects`; reviewed SQL; the deleting statements stay scoped to one organization; tested. | Accepted |
| 2 | ADR 0001, rule 5 (transparency) | Partition maintenance performs table-level DDL on tenant-owned audit tables, with no row access through the application. | 0010 | Retention works by dropping time partitions, never by `DELETE`. | Runs under the migration role from `apps/ops`; no application code path; never issues `DELETE`; tested. | Accepted |
| 3 | ADR 0001, rule 5 | **The data-migration role.** The migration role owns every table, can read and write all tenant data, and can disable triggers. | 0007 | Schema changes and migrations must reach every table. | Used only by the `apps/ops` migrate and partition-maintenance commands, the deploy pipeline and test setup; its credentials are never given to `apps/api`, `apps/worker` or `apps/web`; reviewed SQL; a test shows the runtime role cannot run DDL. The append-only trigger on the audit log does not stop the owner (stated limit in ADR 0010; hash-chain checkpoints are a stretch item). | Registered |
| 4 | ADR 0001, rule 5 | **Data migrations and backfills.** A migration's data step may update tenant-owned rows across all organizations without an organization scope. | 0007 | Backfills and corrections apply to the existing data of every tenant. | Reviewed SQL; run only by the migrate command under the migration role, never by an application; each backfill is idempotent and states its scope in the migration; tested on a database with two tenants to show it changes only what it should. | Registered |
| 5 | ADR 0001, rule 6 (classification) | pg-boss tables are classified "infrastructure" (a global table with a stated reason) and allowlisted in the classification test. This amends the classification scheme and is not an exception to scoping. | 0005 | The library's tables hold payloads for every tenant and cannot carry `organization_id`. | An explicit allowlist entry; payloads carry ids only; the index marks ADR 0001 as amended by 0005. | Registered |
| 6 | ADR 0005 (context boundary) | **The Stripe tenant stage writing a global table.** `process-event` marks the event processed in the global `stripe_events` table. | 0006 | The event row is global because events arrive before the organization is known. | One narrow function updates only the row whose resolved organization equals the context organization, requiring exactly one affected row; no other writer of `stripe_events` is reachable from the organization context; tested. | Registered |
| 7 | ADR 0001 (a call with no organization is rejected), ADR 0005 (system context) | **API requests with no organization context.** Routes with no organization (login, password reset, webhooks and the rest of ADR 0011's explicit list) run in the unscoped context. | 0011 | These routes act before or without an organization. | The unscoped context reaches only the global-table allowlist; code-level enforcement plus tests (see "Unscoped context"); a database-level role is a stretch item. | Registered |
| 8 | ADR 0001, rule 5; ADR 0005 | **Cross-organization maintenance beyond erasure**, for example expired-invitation cleanup. | candidate 0012 | Sweeps have no organization, and the system context cannot read tenant-owned tables. | Decided in the orgs-and-invites phase with a new ADR. **Nothing of this kind may be built until it is registered here.** | Pending |
| 9 | ADR 0001, rule 5 | **Operator or support access to tenant data.** | none | None exists and none is planned. | Any such access needs an ADR and a register entry before it is built. | None |
| 10 | ADR 0001, rule 5 | `listMyOrganizations(userId)` reads the user's own memberships and organizations, scoped by user id rather than by organization. | 0011, brief | ADR 0011 lists "list my organizations" as a route with no organization. | A named function in the unscoped context, for API routes only and never jobs; takes the authenticated user id and returns only that user's rows; cross-user test. | Proposed |
| 11 | ADR 0001, rule 5 | `createOrganization(userId, ...)` creates an organization, the creator's owner membership and the audit event in one transaction. | 0011, brief | A new organization has no organization context yet. | A named function in the unscoped context, for API routes only; the creator becomes owner; the audit event is written in the same transaction; tested. Designed in the orgs-and-invites step. | Proposed |
| 12 | ADR 0001, rule 5 | `acceptInvitation(userId, token)` reads and consumes an invitation by its token and creates the membership. | 0011, brief | The invitee has no membership yet, so there is no organization context. | A named function in the unscoped context, for API routes only; the token is stored only as a hash, single use, with expiry; tested. Designed in the orgs-and-invites step. | Proposed |
| 13 | The in-package raw-SQL rules (note N71), refining ADR 0001 rules 5 and 7 and ADR 0007 rule 1 | **`runMigrations` opens its own `pg` pool.** `packages/db/src/migrate.ts` may import `pg`. | 0007, N71 | The function applies the reviewed SQL migrations under the migration role and needs one connection of its own. | Lifts only `boundary:connection`, for this one file (a scoped block in `eslint.config.js`, no glob). `sql` and the raw calls stay banned there. The function takes its connection string from the caller, and the migration role's credentials are never given to an app. `tools/test/lint-db-exceptions.test.ts` shows the real file trips exactly the lifted rule. | Registered |
| 14 | The in-package raw-SQL rules (note N71) | **`installJobsSchema` runs pg-boss's published construction SQL on its own `pg` client.** `packages/db/src/jobs/install.ts` may import `pg` and call `.query()`. | 0005, 0007, N71 | pg-boss's schema is created by SQL text that the library publishes (`getConstructionPlans`), under the migration role, outside the Drizzle migration history. | Lifts `boundary:connection` and `boundary:raw-call`, for this one file. `sql` stays banned there. It checks for an installed schema first, never upgrades one, and the runtime path never calls it. Same meta-test. | Registered |
| 15 | The in-package raw-SQL rules (note N71) | **`enqueue` passes the `sql` tag to pg-boss.** `packages/db/src/jobs/enqueue.ts` may import `sql` from `drizzle-orm`. | 0005, 0007, N71 | `fromDrizzle(tx, sql)` is how pg-boss runs on the caller's Drizzle transaction (ADR 0005 rule 1). | Lifts only `boundary:raw-sql`, for this one file. No query text is written in it, and the helper sets `db`, so a caller cannot enqueue on another connection. Same meta-test. | Registered |
| 16 | The in-package raw-SQL rules (note N71) | **The advisory-lock module** (planned file, its name is not fixed): `sql` for `pg_advisory_xact_lock` (ADR 0006, spike S7). | 0006, N71 | The lock is taken by a SQL function that the query builder cannot express. | The scoped block is added in the same change as the file, because a block for a file that does not exist grants an exception in advance. Lock keys derive from ids, never from request text; the two-transaction test from the spike moves into the real test suite. | Proposed |
| 17 | The in-package raw-SQL rules (note N71) | **The email lookup and upsert** (planned file): `sql` for the `lower(email)` comparison and the upsert (candidate amendment A13). | 0002, N71 | The case-insensitive unique index is on `lower(email)`, and the lookup must use the same expression. | Block added with the file. Email is normalised in this one place; tests for a different case, and a cross-user test. | Proposed |
| 18 | ADR 0007 rule 1 (no raw SQL reachable from an app), note N71 | **A known gap in the public surface: `createJobs` returns a `PgBoss`, and `PgBoss#getDb().executeSql(text, values)` runs raw SQL.** No app code calls `createJobs` today (checked 2026-10-23: no app imports `@saas/db` at all). | 0005, 0007, N71 | The jobs step decides the shape of the jobs API (the shared server package and the logger are decided there). Wrapping it now was out of scope for sub-step F. | Temporary. Banned by name in api, worker and ops (`boundary:db-createjobs`, which also bans `import()` and `require()` of `@saas/db` in those apps, because they cannot be checked by name). The surface test (`tools/test/db-public-surface.test.ts`) lists the export as the one known gap and fails if it disappears or if another appears. **Must be closed, by a narrow jobs facade or an accepted ADR amendment, before any app imports `createJobs`; the test entry, the lint rule and this row are removed in the same change.** | Registered |

ADR 0005's system-context rule: **no exceptions for jobs.** Rows 10 to 12 apply to API routes only, and jobs never get them.

## ADR index

The order is fixed. Options are always presented first and the owner chooses (see `CLAUDE.md`). Update the status here when an ADR is accepted.

| # | Title | Status |
|---|---|---|
| 0001 | [Tenancy model](adr/0001-tenancy-model.md) | Accepted, amended by 0005 (classification) and 0010 (erasure lookup); also 0011 (organization selection timing) and the unscoped context |
| 0002 | [User, organization and membership data model](adr/0002-user-org-membership-model.md) | Accepted, amended 2026-10-21 (non-member gets 404; email snapshot lives in `audit_subjects`) |
| 0003 | [Auth: sessions vs JWT](adr/0003-auth-sessions-vs-jwt.md) | Accepted, amended 2026-10-21 (non-member gets 404) |
| 0004 | [RBAC model](adr/0004-rbac-model.md) | Accepted, amended 2026-10-21 (role column timing; non-member gets 404) |
| 0005 | [Background jobs](adr/0005-background-jobs.md) | Accepted, amended 2026-10-21 (spike timing; the system context is the unscoped context) |
| 0006 | [Stripe source of truth and webhook strategy](adr/0006-stripe-source-of-truth-and-webhooks.md) | Accepted, amended 2026-10-21 (narrow function for `stripe_events`) |
| 0007 | [Repo structure, stack and data access](adr/0007-repo-structure-and-stack.md) | Accepted, amended 2026-10-21 (capability checks move to the runnable spike; `apps/ops` added) |
| 0008 | [Testing strategy](adr/0008-testing-strategy.md) | Accepted |
| 0009 | [UI styling approach](adr/0009-ui-styling-approach.md) | Accepted |
| 0010 | [Audit log design](adr/0010-audit-log-design.md) | Accepted, amended 2026-10-21 (candidate ADR renumbered to 0012; erasure limits stated) |
| 0011 | [Active organization selection](adr/0011-active-organization-selection.md) | Accepted |

Status values: **Accepted**; **Accepted, amended** (the ADR has an Amendments section, and its original text is unchanged); and **Proposed** (a planned ADR that is not yet decided). No ADR is Proposed at the moment.

Constraints from accepted ADRs on upcoming ones. Where a bullet below says "scaffold", "scaffold (b2)" or "scaffold phase", it was written before the scaffold was built: "The scaffold, as built" says what exists, and the guardrail landing table says where each remaining item now lands.

- **ADR 0003 (accepted):** server-side sessions, identity-only (from ADR 0002): membership and role are looked up per request, never trusted as claims. It places two constraints on later work:
  - **ADR 0005:** background jobs must support recurring jobs (expired-session cleanup).
  - **ADR 0007:** the frontend and API must be **same-site** in development and production (see Hosting constraints so far).
- **ADR 0005 (accepted):** Postgres-backed jobs (pg-boss), enqueued in the same transaction as the business write, at-least-once with idempotent handlers, ids-only payloads, handlers through the scoped data layer, system jobs in a narrow system context. It places constraints on later work:
  - **Jobs spike (gate):** the runnable spike in the Foundation phase (step c, after the scaffold and before data and tenancy) proves that a pg-boss job enqueued inside an ORM transaction that rolls back does not exist afterwards. If it passes, the helper becomes the real enqueue module. If it fails, work stops and a superseding ADR with the outbox fallback is proposed. The timing changed from ADR 0005's original text; see the Amendments on ADR 0005.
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
  - **Role column:** `memberships.role` and its four-value constraint are created with the table in the data-and-tenancy step; the authorization foundation adds the matrix, the authorization function, the route registry and the CI test (see the Amendments on ADR 0004).
- **ADR 0007 (accepted):** TypeScript on Node with pnpm workspaces (no Turborepo yet); `apps/web` (React + Vite), `apps/api` (Fastify), `apps/worker`, `apps/ops` (maintenance commands: migrate, partition maintenance, erasure; it may import `packages/db` and `packages/shared` and is imported by nothing, see the Amendments on ADR 0007), `packages/shared` (Zod schemas and types), `packages/db` (scoped data layer, the only driver and ORM import); Drizzle with reviewed SQL migrations. It places constraints on later work:
  - **Runnable spike (gate for Drizzle):** if pg-boss cannot share the ORM's transaction, or Drizzle fails the composite foreign key, CHECK or advisory-lock checks, work stops and a superseding ADR picks the fallback. See the Amendments on ADR 0007.
  - **Scaffold phase (CI):** lint boundary rules (only `packages/db` imports the driver; `apps/web` may not import `packages/db`), a raw-SQL ban, a role-name ban, a route-policy enumeration test, the classification test, a from-scratch migration check, and least-privilege roles (a migration role and a runtime role without DDL). Violating fixtures prove each rule fails CI.
  - **pg-boss schema migration (confirmed in ADR 0007):** a separate pipeline command under the migration role, before the new version starts, outside the ORM history. The runtime role has data access only, and pg-boss is configured not to migrate itself (assumption 17, with a fallback).
  - **ADR 0008 (testing):** tests run against a real PostgreSQL.
  - **ADR 0009 (styling):** the frontend baseline is React + Vite + TypeScript (TanStack Query is a confirmed default in ADR 0007; the router is chosen in the design-foundation step).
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

- **ADR 0011 (accepted):** organization-scoped routes live under `/organizations/:organizationId/...`, one pre-handler verifies membership on every request and sets the organization context, the scoped data layer uses only that context, a non-member gets the same 404 as an unknown organization and a member without permission gets 403, ids are UUIDs only. It places constraints on later work:
  - **Data-and-tenancy step:** the scoped layer accepts only the verified context type (never the raw path parameter), and nested resources are looked up by both ids with composite keys.
  - **Scaffold (b2):** the route registry marks each route as public, authenticated with no organization, or organization-scoped, and CI fails when an organization-scoped route lacks the pre-handler (assumption 37).
  - **Authorization foundation:** a member without a permission gets 403; the route-by-role matrix covers the 404 for non-members.
  - **Frontend (design foundation and later):** routes mirror the path; a remembered last organization is a hint, never authority.
  - **Unscoped context (brief):** routes with no organization (login, password reset, webhooks, "list my organizations") use the unscoped context defined in this brief.

The index is append-only: ADRs created in later phases (for example cross-organization maintenance) get a new row, and existing rows are never renumbered.

Not covered by any ADR above yet, and where each will be decided:

- Rate limiting approach and storage: auth phase (its own ADR if the tradeoffs are non-trivial)
- Email provider: jobs-and-email phase
- CI: decided in the scaffold (b5): GitHub Actions, as a decision note (N39)
- Hosting: final phase (polish and deploy)

Explicit items assigned to phases:

- **Auth phase:** sign-up, login and password-reset responses must not reveal whether an email already has an account (uniform responses, tested). ADR 0002 only covers the invite flow.
- **Auth phase:** decide the CSRF defence mechanism with options presented then (ADR 0003 requires it, `SameSite=Lax` alone is not enough; candidates: a token stored on the session row, `Origin` / `Sec-Fetch-Site` checks, double-submit cookie), test it, and classify any new table (for example password-reset tokens) as tenant-owned or global.
- **Orgs phase:** the concurrency-safe mechanism for the last-owner rule (leave, removal and demotion).
- **Orgs and invites phase:** decide how cross-organization maintenance runs (for example expired-invitation cleanup), because ADR 0005's system context cannot read tenant-owned tables and ADR 0001 scopes every tenant query. A new ADR (candidate number 0012) is created when the first such job is needed, and gets its own row in the index.

## Assumptions to verify at implementation

Claims below come from general knowledge, not from checking current documentation or running code. Each one can be checked in two separate ways, and the two are never mixed: **documented** (the current official documentation says so) and **proven at runtime** (a spike or test in this repository demonstrates it). **Verify in** names the step that proves the claim at runtime, and **Verified at step** is filled in only when it is proven at runtime, never from documentation alone (all are "Not yet" today). Blocking assumptions 1, 5, 6, 14, 16, 27, 33 and 37 also get a documentation pass first, and assumptions 17 and 34 are recorded with them (see below). An assumption marked **Blocks ...** stops the named decision if it turns out false: work on that decision stops and the owning ADR is revisited or superseded first. The others only weaken a rule, and their fallback applies.

| # | Assumption | Source | Verify in | Verified at step | If false, fallback |
|---|---|---|---|---|---|
| 1 | **Blocks ADR 0005 and the Drizzle choice in ADR 0007.** pg-boss can enqueue on the caller's database connection and transaction, so a rolled-back ORM transaction leaves no job. | ADR 0005 | Runnable spike (Foundation step c), before data and tenancy | Not yet | Superseding ADR using the outbox fallback (an outbox table written in the business transaction and relayed into pg-boss), or a different ORM (for example Kysely), or both. |
| 2 | pg-boss provides retries with exponential backoff, a dead-letter state, recurring (cron) jobs that run once across workers, and de-duplication keys, in its current version. | ADR 0005 | Runnable spike (Foundation step c), then the jobs-and-email step | Not yet | Build the missing piece ourselves (for example a single scheduler job guarded by an advisory lock, or a unique-key table for de-duplication), or use Graphile Worker, the other Postgres queue considered. |
| 3 | pg-boss manages its own schema and migrations, and needs particular database permissions (for example creating a schema). It will not appear in the ORM migration history. | ADR 0005, ADR 0007 | Test harness (c2) and the runnable spike (c) | Not yet | Adjust the migration role's rights; see assumption 17 for the confined-role fallback. |
| 4 | BullMQ de-duplicates by `jobId` while a job is retained, and the outbox-and-relay pattern behaves as described. Reference material only, not built. | ADR 0005 | Only if Option B is ever revisited | Not yet | Correct the ADR text; nothing is built on it. |
| 5 | **Blocks ADR 0006.** Stripe delivers events at least once, possibly out of order and with retries on non-2xx responses; re-fetching the current object gives the latest state. | ADR 0006 | Stripe step | Not yet | Revisit ADR 0006: add ordering guards (the Option B hybrid for affected objects); the reconciliation job already covers lost events. |
| 6 | **Blocks the signature rule (rule 1) of ADR 0006.** The Stripe SDK verifies webhook signatures from the **raw** request body (with a time tolerance), and Fastify can expose that raw body on the webhook route. | ADR 0006 | Runnable spike (c) (Fastify raw body, S10), then the Stripe step | Not yet | Isolate the webhook route in its own Fastify plugin scope with a raw-body content-type parser; if still impossible, a minimal separate webhook receiver in the same repo, with the same inbox. |
| 7 | Stripe idempotency keys make concurrent customer creation safe for one organization (semantics and window as assumed). | ADR 0006 | Stripe step | Not yet | Rely on the unique constraint on `stripe_customers.organization_id` plus a per-organization advisory lock around creation; reconcile any duplicate customer. |
| 8 | The Stripe API version can be pinned consistently for the SDK and the webhook endpoint. | ADR 0006 | Stripe step | Not yet | Pin the SDK version, handle version differences defensively, and test with recorded payloads. |
| 9 | Customer Portal plan changes produce subscription events handled by the same path, and a fetched Checkout Session exposes the customer and subscription ids needed. | ADR 0006 | Stripe step | Not yet | Adjust the fetch (expanded fields) or handle the extra event types; the re-fetch design is unchanged. |
| 10 | Stripe's dashboard keeps events long enough to debug without storing raw payloads, and local webhook forwarding (for example the Stripe CLI) is available. | ADR 0006 | Stripe step | Not yet | Revisit the "no raw payload stored" default with a retention limit; use another forwarding tool. |
| 11 | `*.vercel.app` and `*.onrender.com` are public-suffix domains, so subdomains of them are separate sites for cookie purposes; `localhost` on different ports counts as same-site; `SameSite=Lax` behaves as assumed. | ADR 0003 | Hosting step, and the auth phase | Not yet | Re-evaluate which hosting setups are allowed; the one-origin reverse proxy remains available. |
| 12 | PostgreSQL advisory locks (transaction-level or session-level) behave as assumed with the chosen connection pooling, and case-insensitive unique email is achievable (for example `citext` or a unique index on `lower(email)`). | ADR 0006, ADR 0002 | Advisory locks: the runnable spike (Foundation step c). Case-insensitive email: the data and tenancy step | Not yet | Serialize with a row lock (`SELECT ... FOR UPDATE`) or a pg-boss singleton key per subscription; for email, a unique index on `lower(email)`. |
| 13 | argon2id parameters and the chosen library are acceptable defaults. | ADR 0003 | Auth phase | Not yet | Node's built-in scrypt, or bcrypt with a suitable cost. |
| 14 | **Blocks ADR 0004's route-policy rule and the S1 rationale in ADR 0007.** Fastify's route-registration hook and per-route configuration let CI enumerate every route and its declared policy, and a route without one can be rejected. | ADR 0007, ADR 0004 | Documentation pass (Foundation a), then the runnable spike (c) (S8) | Not yet | The Express-style mandatory `defineRoute` helper recorded as the alternative in ADR 0007, with a lint ban on direct route registration. |
| 15 | Zod integrates with Fastify (a type provider or equivalent) for request and response validation and typed handlers. | ADR 0007 | The first step with request validation (no Fastify-Zod type provider was added in the scaffold) | Not yet | Validate with Zod inside the mandatory route helper, or generate Fastify JSON schemas from Zod. |
| 16 | **Blocks the Drizzle choice (O1) in ADR 0007.** Drizzle supports composite foreign keys, CHECK constraints, partial indexes, a custom `citext` type, advisory locks via SQL inside the data layer, and hand-editable SQL migrations, and schema and migrations can be checked for drift. | ADR 0007 | Runnable spike (Foundation step c), before data and tenancy | Not yet | Write the unsupported parts as hand-written SQL migrations; if the tool cannot support reviewed SQL migrations or drift checks, revisit with Kysely (O3). |
| 17 | pg-boss can start without applying its own migrations and only verify the schema version, and can be migrated by a separate command. | ADR 0007 | Runnable spike (Foundation step c) | Not yet | Give pg-boss its own database role with schema-changing rights confined to the pg-boss schema, separate from the runtime role for tenant tables, and record the change in ADR 0007. |
| 18 | pnpm's strict dependency resolution stops an app from importing a dependency it does not declare (the driver), as a second guard behind lint. | ADR 0007 | Runnable spike (c), once the driver is installed (the mechanism was shown with a stand-in in b3) | Not yet. At b3 `apps/web`, which did not declare `zod`, could not resolve it; this has not been shown for the driver. | Rely on the lint rule alone. |
| 19 | **Blocks the enforcement approach in ADR 0001 (rule 7) and ADR 0007 (rule 1).** ESLint (flat config) can express the boundary, raw-SQL and role-name rules, and CI fails on deliberately violating fixtures. | ADR 0007 | Scaffold for the boundary rules; runnable spike (c) for the raw-SQL ban; authorization foundation for the role-name ban | **Boundary rules: b3, proven locally** by the lint-fixture meta-tests (every import form for each rule, and six deliberate breakages caught). **Gap:** a relative import into a workspace the project references is not guarded (note N18); the general rule is built first in the data foundation. **CI half:** the meta-tests run in the `check` job, first run reported green by the maintainer on PR #1 (not read by Claude Code); CI turning red on a violation was not demonstrated. **Raw-SQL ban: built in sub-step F** (notes N71 to N76): `boundary:db-deep`, `boundary:db-createjobs`, `boundary:raw-sql`, `boundary:connection`, `boundary:raw-call`, each proven by fixtures that must fail and by mutations of the real config, plus a type-level test of the public surface; final status in sub-step G. The CI half is as above. Role-name rule: not yet. | A dependency-boundary tool (for example dependency-cruiser) or a custom CI script that scans imports, with the same violating fixtures. |
| 20 | A Vite dev proxy makes the API same-origin in development, and the current Node LTS works with the chosen tools. | ADR 0007 | Scaffold | Partly, b4: a request to `/api/health` through the Vite dev server reached the API (observed with `curl` and the API's own log; no browser, no cookies), and everything runs on Node 24.22.0 (locally and in a Linux container; CI as reported). Cookie behavior through the proxy: not yet. | A small local reverse proxy; pin a different supported Node version. |
| 21 | **Blocks the always-run-suites rule (rule 5) of ADR 0008.** CI can detect skipped or focused tests inside the protected suites (a lint rule against `.only` and `.skip` plus a CI check on the runner's report) and fail on them. | ADR 0008 | Scaffold | **b3, proven locally:** both layers (the lint rule, and the report check against real Vitest reports), with fixtures for a skipped, a todo, a focused and an empty protected suite. **CI half:** the `guard` job, first run reported green by the maintainer on PR #1 (not read by Claude Code). The only protected suite is a stand-in (note N21). | A custom CI script that scans the protected suites for `.skip` and `.only`, plus the runner's own focus guard. Either way, a fixture with a deliberately skipped test must fail CI. |
| 22 | Fastify can handle requests in-process (without a network port) with a real database and pg-boss alongside, so API tests run fast and deterministically. | ADR 0008 | Scaffold | Partly, b4: a request with no listening port (`app.inject`) is proven. With a real database and pg-boss alongside: not yet. | Run the app on an ephemeral port in tests. |
| 23 | The Stripe SDK exposes a signing helper usable to generate valid test signatures for the real verification path. | ADR 0008 | Stripe step | Not yet | Compute test signatures with the documented signing scheme in a small test helper, covered by its own test. |
| 24 | Creating a database from a template works with our migrated template (no active connections on the template) and with the migration and runtime role privileges as assumed, within `max_connections`. | ADR 0008 | Test harness (c2) | Not yet | Migrate each test database directly (slower), or reduce parallelism. |
| 25 | A Postgres is available on the Windows development machine (Docker Desktop with WSL2, or a native install) and a Postgres service of the same major version is available in CI. | ADR 0008 | Scaffold (local half), CI (b5) | **b2, proven locally** (Docker Desktop 4.91.0, PostgreSQL 18.6, Windows 11). **CI:** the `check` job starts the `postgres:18.6-trixie` service and fails unless the server reports 18.x; the first run on PR #1 is reported green by the maintainer (not read by Claude Code), see "First CI run". | Native Postgres install instead of Docker; align the CI image to the production target. |
| 26 | A local mail catcher suitable for development exists and can be run locally. | ADR 0008 | Jobs-and-email step | Not yet | A simple local SMTP sink script, or log emails to the console in development. |
| 27 | **Blocks the primitives choice in ADR 0009.** React Aria Components, in its current version, provides dialog, menu, select, tabs, tooltip and toast, works with Tailwind (for example through state attributes), and is actively maintained. | ADR 0009 | Design-foundation spike, before any screens | Design-foundation spike (planned, not yet done) | Radix UI, after checking its own maintenance status; for toast alone, a small own implementation with an `aria-live` region. |
| 28 | Tailwind's current configuration can disable the default palette, expose only the semantic tokens as CSS variables, and block or lint arbitrary values. | ADR 0009 | Design-foundation spike, before any screens (the lint part moved here: no Tailwind exists yet) | Design-foundation spike (planned, not yet done) | A custom lint or CI script for class names, or option B of ADR 0009 (CSS Modules with the same CSS-variable tokens). |
| 29 | Lint (ESLint or a CSS linter) can block hard-coded colors in CSS, inline styles and Tailwind arbitrary values, and a violating fixture proves it fails. | ADR 0009 | Scaffold | Not yet | A custom CI script that scans sources for color literals. |
| 30 | Referencing SF by name in the font stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text"`) uses SF only on devices that already have it, without bundling any SF file, and self-hosted Inter (open licence) is an acceptable fallback; loading it causes no unacceptable flash or delay. | ADR 0009 | Design-foundation step | Not yet | The `system-ui` stack with no web font, or a different open-licence font. |
| 31 | Automated axe checks can run in component tests and in the Playwright smoke suite with our setup. | ADR 0009 | Design-foundation step | Not yet | Run axe in the Playwright suite only, plus the manual keyboard and screen-reader pass. |
| 32 | The `/design` route can be excluded from the production build by build configuration (not by a test branch), and a check can prove it is absent. | ADR 0009, ADR 0008 | Design-foundation step | Not yet | A separate entry point or build flag for the design page; a CI check on the build output. |
| 33 | **Blocks the retention mechanism of ADR 0010.** PostgreSQL declarative range partitioning supports monthly partitions on `occurred_at`, a composite foreign key from `audit_subjects` to `audit_logs` that includes the partition key, a BEFORE row trigger that applies to every partition, a DEFAULT partition that catches rows with no matching partition (so the insert never fails), and dropping an old partition without any row-level `DELETE`. | ADR 0010 | First sub-step of the audit foundation, with throwaway SQL against the real test PostgreSQL | Audit foundation, first sub-step (planned, not yet done) | Write the fallback in ADR 0010 before building anything. Candidates: a single table with batched deletes by a maintenance role (this requires amending ADR 0010's "never DELETE" rule), or partitions without the foreign key, replaced by a constraint trigger and a test. |
| 34 | A TRUNCATE guard works on partitions (statement-level triggers are not inherited by partitions) in the chosen PostgreSQL version. | ADR 0010 | Audit foundation step | Not yet | Rely on privileges as the primary guard, and have the maintenance command create the TRUNCATE-blocking trigger on each new partition. |
| 35 | Partition drop and creation work under the migration (owner) role through a maintenance command, and a missing future partition can be detected before it causes failed writes (a headroom check that alerts, and a DEFAULT partition as the safety net; rows landing there are an alarm). | ADR 0010 | Audit foundation step | Not yet | Detach partitions and archive them instead of dropping; create partitions further ahead. |
| 36 | A strict Zod schema (rejecting unknown keys) can express each audit event's metadata, and the required audit-event argument on data-layer mutations works with the ORM's transaction types so that omitting it is a compile error. | ADR 0010 | Audit foundation step | Not yet | Enforce with a lint rule or a runtime check plus the table-driven test over every auditable operation. |
| 37 | **Blocks the structural CI check of ADR 0011 (rules 1 to 5), with a fallback.** Fastify can apply one pre-handler to every route in a group under `/organizations/:organizationId`, and the route registry can record whether each route is organization-scoped, so CI can fail when an organization-scoped route lacks the pre-handler. | ADR 0011, ADR 0007 | Documentation pass (Foundation a), then a route-group spike in the runnable spike (c) (S9) | Not yet | The mandatory `defineRoute` helper from ADR 0007, which registers the pre-handler for organization-scoped routes, with a lint ban on direct route registration. |

### First CI run (pull request #1)

**Reported green by the maintainer on PR #1 and confirmed in the Actions page; not read by Claude Code.** As reported, the run showed: pnpm installed from the `packageManager` field, Node installed from `.node-version`, the PostgreSQL service container found by the version step, and the server reporting 18.x. Claude Code did not read the run, its logs or the Actions page, so none of this is independently confirmed by Claude Code.

What this does and does not settle:

- It is the evidence for the CI half of assumptions 19, 21 and 25, recorded in the table above as **reported**, not as proven by Claude Code.
- It does **not** show that CI turns red on a violation. No deliberately violating change was pushed, so that half of assumptions 19 and 21 is not demonstrated. The meta-tests prove locally that each rule and the guard fail when they should.
- It says nothing about assumptions 6, 14, 15, 16, 18 (for the driver), 22 (with a database) or any other that is still open.

### Documentation verification pass (Foundation step a)

This pass happens before the scaffold, writes no code, and covers the blocking assumptions 1, 5, 6, 14, 16, 27, 33 and 37 (the ones that stop a decision if they are false). Assumptions 17 and 34, which the same documents answer, are recorded too but are not blocking. For each one:

1. Read the **current official documentation**: the project's or vendor's own documentation, release notes and repository, not blog posts and not memory.
2. **Cite the URL and the version** the page covers (or the page's date if it has no version), and **record the date it was read** in the log below.
3. Record the finding, per sub-claim where a row has several, as one of three documentation states:
   - **Documented, not yet proven:** the documentation supports the claim, and nothing has been run.
   - **Contradicted:** the documentation says otherwise. The owning ADR is revisited, and its fallback considered, before the scaffold continues.
   - **Unclear:** the documentation is silent or ambiguous. The runtime spike must settle it, and the test that would settle it is written down.
4. A separate **runtime status** column says **Not proven** or **Proven at runtime**, naming the step that proved it. **Documentation never changes the runtime status.** A blocking assumption is closed only when it is proven at runtime.
5. If the pass finds a different version or API than an ADR assumed, the finding is recorded in the log, and the ADR changes only through an Amendments entry.

**Result of the pass, checked 2026-10-21:** of 42 sub-claims, 35 are *documented, not yet proven*, 7 are *unclear*, and **none is contradicted**. Several documented claims carry limitations or known issues, listed in the last column of the findings table. The unclear ones are 14d, 16d, 16g, 17c, 27h, 33c and 33g.

| # | Claim in short | Blocking | Documentation status (2026-10-21) | Date read | Main sources | Runtime status | Runtime proof planned in |
|---|---|---|---|---|---|---|---|
| 1 | pg-boss can enqueue on the caller's database transaction | Yes | Documented, not yet proven (with caveats) | 2026-10-21 | pgboss.io docs v12.38.0 | Not proven | Runnable spike (Foundation step c) |
| 5 | Stripe delivery: duplicates, no ordering, retries, re-fetch gives the latest state | Yes | Documented, not yet proven | 2026-10-21 | docs.stripe.com/webhooks | Not proven | Stripe step |
| 6 | Stripe signature verification needs the raw body, and Fastify can expose it on one route | Yes | Documented, not yet proven | 2026-10-21 | docs.stripe.com/webhooks, stripe-node README, Fastify docs v5.12.7 | Not proven | Runnable spike (c), then the Stripe step |
| 14 | Fastify route enumeration through a route hook and per-route config, and rejecting a route without a policy | Yes | Mostly documented; rejecting a route is unclear (14d) | 2026-10-21 | Fastify docs v5.12.7 | Not proven | Route-group spike in the runnable spike (c) |
| 16 | Drizzle: composite FKs, CHECK, partial indexes, citext type, advisory locks via SQL, editable SQL migrations, drift check | Yes | Mixed: 5 documented, 2 unclear (16d citext, 16g drift check) | 2026-10-21 | orm.drizzle.team docs, drizzle-orm repository | Not proven | Runnable spike (Foundation step c) |
| 17 | pg-boss can start without migrating itself and be migrated by a separate command | No, recorded | Documented; queue creation privileges unclear (17c) | 2026-10-21 | pgboss.io docs v12.38.0 | Not proven | Runnable spike (Foundation step c) |
| 27 | React Aria Components provides the needed components, works with Tailwind and is maintained | Yes | Mixed: components and Tailwind documented (Toast is `UNSTABLE_`), maintenance unclear (27h) | 2026-10-21 | react-aria.adobe.com | Not proven | Design-foundation spike |
| 33 | PostgreSQL partitioning: monthly partitions, composite FK with the partition key, row triggers on every partition, DEFAULT partition, drop without row `DELETE` | Yes | Mostly documented; FK between two partitioned tables and dropping a referenced partition unclear (33c, 33g) | 2026-10-21 | PostgreSQL 18.6 manual | Not proven | Audit foundation, first sub-step |
| 34 | A statement-level TRUNCATE guard on the parent does not cover partitions | No, recorded | Documented (statement-level triggers are not inherited) | 2026-10-21 | PostgreSQL 18.6 manual | Not proven | Audit foundation, first sub-step |
| 37 | Fastify can apply one pre-handler to a route group under `/organizations/:organizationId` and the registry can record organization-scoped routes | Yes | Mostly documented; parametric prefix is stated but shown only with static examples | 2026-10-21 | Fastify docs v5.12.7 | Not proven | Route-group spike in the runnable spike (c) |

#### Which decisions rest on which assumption

Source: [docs/diagrams/assumptions-dependency.mmd](diagrams/assumptions-dependency.mmd). Amber marks what is still unclear after the documentation pass (five assumptions with seven unclear sub-claims); grey marks assumptions the documentation supports; blue marks the ADR decisions that rest on them. No assumption is contradicted, and nothing is proven at runtime yet. A dotted arrow means the decision is affected but not stopped (recorded, non-blocking, or a documented limit).

```mermaid
flowchart LR
    %% Left: sub-claims still unclear. Middle: assumptions. Right: decisions that rest on them.
    %% Amber = unclear (a spike must settle it). Grey = documented, not yet proven. Blue = ADR decision.
    %% No assumption is contradicted by the documentation (checked 2026-10-21). Nothing is proven at runtime yet.

    a1["1 pg-boss enqueues on the caller's transaction<br/>BLOCKING · documented"]
    a1 --> d5["ADR 0005 Atomic enqueue with pg-boss"]
    a1 --> d7o

    u16d["16d citext custom type"] -.-> a16
    u16g["16g Drift check"] -.-> a16
    a16["16 Drizzle capabilities<br/>BLOCKING · 2 sub-claims unclear"]
    a16 --> d7o["ADR 0007 Drizzle choice (O1)"]
    a16 -.->|"hand-written SQL"| d10p["ADR 0010 Partitioned tables outside generated migrations"]

    u17c["17c Queue creation without DDL rights"] -.-> a17
    a17["17 pg-boss starts without migrating<br/>recorded, not blocking · 1 sub-claim unclear"]
    a17 -.-> d5m["ADR 0005 and 0007 Separate pg-boss migration command"]

    a5["5 Stripe delivery: duplicates, no order, retries, re-fetch<br/>BLOCKING · documented"]
    a5 --> d6a["ADR 0006 Webhook inbox and re-fetch design"]

    a6["6 Raw body for Stripe signatures<br/>BLOCKING · documented"]
    a6 --> d6s["ADR 0006 Signature rule (rule 1)"]

    u14d["14d Reject a route that has no policy"] -.-> a14
    a14["14 Fastify route enumeration and policy check<br/>BLOCKING · 1 sub-claim unclear"]
    a14 --> d4["ADR 0004 Route policy rule"]
    a14 --> d7s["ADR 0007 Fastify rationale (S1)"]

    a37["37 One pre-handler per organization route group<br/>BLOCKING · documented"]
    a37 --> d11["ADR 0011 Structural CI check (rules 1 to 5)"]

    u27h["27h Active maintenance"] -.-> a27
    a27["27 React Aria Components<br/>BLOCKING · 1 sub-claim unclear"]
    a27 --> d9["ADR 0009 Primitives choice (React Aria)"]

    u33c["33c FK between two partitioned tables"] -.-> a33
    u33g["33g Drop a referenced partition"] -.-> a33
    a33["33 PostgreSQL partitioning for the audit log<br/>BLOCKING · 2 sub-claims unclear"]
    a33 --> d10["ADR 0010 Retention by dropping partitions"]

    a34["34 TRUNCATE guard on partitions<br/>recorded, not blocking · documented"]
    a34 -.-> d10t["ADR 0010 TRUNCATE guard"]

    classDef unclear fill:#fde68a,stroke:#b45309,stroke-width:2px,color:#1f2937
    classDef documented fill:#e5e7eb,stroke:#4b5563,color:#1f2937
    classDef decision fill:#dbeafe,stroke:#1d4ed8,color:#1f2937

    class a14,a16,a27,a33,a17,u14d,u16d,u16g,u17c,u27h,u33c,u33g unclear
    class a1,a5,a6,a37,a34 documented
    class d5,d5m,d7o,d7s,d6a,d6s,d4,d9,d10,d10p,d10t,d11 decision
```

#### Documentation findings, per sub-claim

Every row was checked on 2026-10-21 against the page shown. Versions are those shown by the page or its navigation (pg-boss docs 12.38.0; Fastify docs latest 5.12.7; PostgreSQL manual 18.6); pages that show no version say so. **Documented, not yet proven** means only that the documentation supports the claim.

| ID | Sub-claim | Verdict | Source (URL, version) | What the documentation says (paraphrase) | Limitations, disconfirming evidence, or what would settle it |
|---|---|---|---|---|---|
| 1a | A job can be sent on the caller's transaction | Documented, not yet proven | https://pgboss.io/api/adapters and https://pgboss.io/api/jobs (v12.38.0); README https://github.com/timgit/pg-boss (Node 22.12 or higher, PostgreSQL 13 or higher) | The `db` option on `send()` and other operations takes an adapter wrapping the ORM transaction (an object with `executeSql`). For Drizzle it is `fromDrizzle(tx, sql)`; supported drivers are node-postgres, postgres-js and bun-sql. | Connection sharing, pool handling and isolation level are not stated. Adapters do not cover transactional workers. Adapter bugs were reported and closed: #830 (array parameters malformed with `fromDrizzle`), #852 (postgres-js crash), #880 (bun-sql). Settled by the runnable spike with the chosen driver. |
| 1b | A rolled-back ORM transaction leaves no job | Documented, not yet proven | https://pgboss.io/api/adapters (v12.38.0) | When the ORM transaction rolls back, explicitly or by throwing, all pg-boss operations executed through the adapter roll back too. This atomicity is the stated reason for the adapters. | pg-boss #945 (closed 2026-10-05): `schedule()` ignored the `db` option, so a schedule created in a rolled-back transaction persisted (recurring jobs are not on the atomic path). Drizzle #6241 reports a pooled client leak when `BEGIN` fails. Settled by the spike: rollback leaves no job, commit leaves exactly one, including a failing commit. |
| 5a | Stripe may deliver the same event more than once | Documented, not yet proven | https://docs.stripe.com/webhooks (no version; example API version 2026-09-30.preview) | Endpoints might occasionally receive the same event more than once. Guard by logging processed event ids. | The page does not use the phrase "at least once". In some cases two separate Event objects are generated for the same thing, identified by the object id plus the event type, so the event id alone does not catch those. Idempotent re-fetch and upsert (ADR 0006) makes them harmless. |
| 5b | Events can arrive out of order | Documented, not yet proven | https://docs.stripe.com/webhooks | Stripe does not guarantee delivery in generation order. Do not use `created` to order events or detect processed ones; track event ids, and retrieve missing objects through the API. | None found. |
| 5c | Failed deliveries are retried | Documented, not yet proven | https://docs.stripe.com/webhooks | Live mode: retries for up to three days with exponential backoff. Sandbox: three retries over a few hours. Non-2xx responses, redirects and timeouts count as failures. Manual resend works for 15 days (Dashboard) or 30 days (CLI). | The project uses **test mode only**, so only about three retries over a few hours: an outage longer than that loses events. The reconciliation job (ADR 0006 rule 10) is the repair. |
| 5d | Re-fetching the current object gives the latest state | Documented, not yet proven | https://docs.stripe.com/webhooks and https://docs.stripe.com/api/v2/core/events/event-types | A snapshot handler can retrieve the API resource for its latest definition. For thin events, the payload is unversioned and the handler must fetch the resource's current state. | No statement about read-after-write consistency of the API. Related finding: Stripe now recommends **thin** event destinations for new integrations, the thin catalog includes `v1.customer.subscription.*`, `v1.invoice.*` and `v1.checkout.session.*`, and one subscription event note says to check the current subscription status before sending a reminder (matching ADR 0006's skipped-transition rule). ADR 0006 does not choose between thin and snapshot payloads. |
| 6a | The Stripe SDK verifies signatures from the raw body | Documented, not yet proven | https://github.com/stripe/stripe-node (README; package version not stated, Node 20+ LTS; npm `stripe` latest is 23.0.0, published 2026-10-01) and https://docs.stripe.com/webhooks | `constructEvent(payload, signatureHeader, secret)` must receive the raw request body exactly as received; any manipulation by a framework breaks verification. | The README gives no Express-specific note and the SDK examples cover Express, Koa, Next.js, NestJS and Deno, not Fastify. Settled by signing a test payload with the SDK and verifying it through the real route. |
| 6b | A time tolerance applies | Documented, not yet proven | https://docs.stripe.com/webhooks | Stripe's libraries default to a 5-minute tolerance between the timestamp and the current time; a tolerance of 0 disables the recency check. | The stripe-node README does not state the default. |
| 6c | Fastify can expose the raw body on one route | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/ContentTypeParser/ (v5.12.7); https://github.com/Eomm/fastify-raw-body | `addContentTypeParser` with `parseAs` of `'string'` or `'buffer'` (default `'buffer'`) collects the body; a parser declared in a plugin is available only in that scope and its children; the page's example parses JSON from a string itself. | The Fastify docs mention no `rawBody` feature. The widely used `fastify-raw-body` plugin is community maintained (a personal account, not the Fastify organization), enables per-route through `config`, must be awaited and registered before the routes, and roughly doubles memory for those routes. Settled by the scaffold route spike. |
| 14a | A route-registration hook receives every route's options | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/Hooks/ (v5.12.7) | `onRoute` receives a `routeOptions` object (method, schema, url, path, routePath, bodyLimit, logLevel, logSerializers, prefix), can modify it, is synchronous and is encapsulated. | The field list on this page does not include `config` or `handler`. Routes registered before the hook, or in a scope the hook does not cover, are not seen (the V4 migration guide recommends wrapping routes in their own plugin). |
| 14b | Per-route custom configuration is available | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/Routes/ and https://fastify.dev/docs/latest/Guides/Plugins-Guide/ (v5.12.7) | `config` is "an object used to store custom configuration". The Plugins Guide shows an `onRoute` hook reading `routeOptions.config` for a flag and adding to `routeOptions.preHandler` for that route. | The Routes page reads it in a handler through `reply.routeOptions.config`. Routes without a `config` object must be guarded. |
| 14c | CI can enumerate every route | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/Server/ and https://fastify.dev/docs/latest/Guides/Migration-Guide-V4/ (v5.12.7) | `printRoutes()` prints a text tree (options `method`, `commonPrefix`, `includeMeta`, `includeHooks`); `hasRoute` and `findRoute` look up one route by url and method. | No "list all routes" API is documented, and the page says not to use the merged `printRoutes()` tree for debugging. Enumeration therefore means collecting routes in an `onRoute` hook registered at the root before the routes. An older discussion (fastify #2443, Fastify 3) reports an `onRoute` hook not firing across scopes. |
| 14d | A route without a declared policy can be rejected | Unclear | https://fastify.dev/docs/latest/Reference/Hooks/ (v5.12.7) | The docs do not state that throwing inside `onRoute` aborts startup. | Settled by the scaffold spike: throw in `onRoute` for a route lacking a policy and confirm `ready()` rejects, plus a CI test over the collected route list. |
| 16a | Composite foreign keys | Documented, not yet proven | https://orm.drizzle.team/docs/indexes-constraints (no version on the page; banner links to v1.0.0-beta.2) | Declared with the table-level `foreignKey({ columns, foreignColumns })`; the PostgreSQL example maps two columns to a two-column key. | Known issues, all about `push` or `pull` rather than `generate` and `migrate`: #4638 (the FK created before the unique index it needs; closed), #3993 (closed) and #6256 (introspection loses the column pairing, so `push` re-diffs; **still open on 2026-10-21**, states checked through the GitHub API), #6100 (state not checked). Settled by generating and applying a composite FK on `(organization_id, id)` and showing a cross-tenant insert fails. |
| 16b | CHECK constraints | Documented, not yet proven | https://orm.drizzle.team/docs/indexes-constraints | ``check("name", sql`...`)`` in the table callback generates a `CONSTRAINT ... CHECK`. | #6093: `drizzle-kit pull` produces cast-form CHECKs that are not generate-clean. |
| 16c | Partial indexes | Documented, not yet proven | https://orm.drizzle.team/docs/indexes-constraints and https://github.com/drizzle-team/drizzle-orm/blob/main/drizzle-orm/src/pg-core/indexes.ts | The docs list `.where(sql)` on the index builder without an example; the repository source shows the same builder serves `index()` and `uniqueIndex()` and `where()` takes an `SQL` condition. | #461 (filed in the `drizzle-kit-mirror` repository, not the main one) and #4790: using `eq()` inside `.where()` generates a parameter placeholder (invalid SQL); write the predicate with the `sql` template. The docs page gives no unique-index example. |
| 16d | A custom `citext` type | Unclear | https://orm.drizzle.team/docs/custom-types (no version) | `customType` with a `dataType()` returning the SQL type name is documented, and the name is "used for migrations". | The page has no `citext` example and does not mention extensions. `drizzle-kit` does not create extensions (feature request #2124 is open), so `CREATE EXTENSION citext` needs a hand-written migration. Bug #4806 (closed): changing varchar to a citext custom type generated `"undefined"."citext"`. Settled by a spike table with a citext column plus a custom migration; the fallback is the unique `lower(email)` index that ADR 0002 already allows. |
| 16e | Advisory locks via SQL | Documented, not yet proven | https://orm.drizzle.team/docs/sql and https://orm.drizzle.team/docs/rls | `db.execute(sql...)` runs raw SQL; the RLS page shows `tx.execute(sql...)` inside a `transaction` callback. | No page mentions `pg_advisory_xact_lock`, and the transactions page never mentions `tx.execute`. Transaction-level locks are tied to the transaction; session-level locks and pooled connections need care. Settled by the spike. |
| 16f | Hand-editable SQL migrations | Documented, not yet proven | https://orm.drizzle.team/docs/kit-custom-migrations and https://orm.drizzle.team/docs/drizzle-kit-generate | `drizzle-kit generate --custom` creates an empty SQL file for DDL that Drizzle Kit does not support; `drizzle-kit migrate` applies it. | Snapshots and the journal are not described. **`drizzle-kit` cannot express `PARTITION BY`** (open requests #2854 and #6235; #6093: `pull` drops partitioned parents), so ADR 0010's partitioned tables must be hand-written SQL kept out of `generate`'s diff. Custom TypeScript migrations are "planned". |
| 16g | Schema and migrations can be checked for drift | Unclear | https://orm.drizzle.team/docs/drizzle-kit-check and https://orm.drizzle.team/docs/drizzle-kit-generate | `generate` compares the current schema snapshot with the most recent one. `check` verifies the consistency of the migration history (collisions between branches). | No documented command compares migration files against a live database, and the pages do not say `generate` reports "no changes" when they match. Introspection round trips have known bugs (#6093, #6256). Settled by CI: run `generate` and assert it creates nothing, apply migrations to an empty database and compare the catalog. |
| 17a | pg-boss can start without migrating itself | Documented, not yet proven | https://pgboss.io/api/constructor (v12.38.0) | `migrate: false` makes `start()` skip migrations and throw if any are pending; `createSchema: false` skips `CREATE SCHEMA`. Both are meant for roles without schema-changing privileges. | The page does not say whether table creation is still attempted under these settings, and required privileges are not stated. |
| 17b | pg-boss is migrated by a separate command | Documented, not yet proven | https://pgboss.io/cli (v12.38.0) | The CLI has `migrate`, `create`, `version`, `rollback`, `doctor`, `reindex` and `plans` (prints SQL); it suggests separate admin credentials for migrations. | Startup without migrations is stated only on the constructor page. |
| 17c | A runtime role without DDL can run pg-boss | Unclear | https://pgboss.io/api/queues (v12.38.0) | Sending to a queue that was never created fails with "does not exist"; partitioned queues get their own table. | Whether `createQueue` needs schema-changing privileges, and whether queues can be created at deploy time, is not stated. Settled by the spike: run `createQueue` and `send` as a role without `CREATE`. If DDL is needed, queue creation moves to the `apps/ops` migrate command. |
| 27a | Dialog | Documented, not yet proven | https://react-aria.adobe.com/Modal (no version shown; the `/Dialog` URL returns 404) | `DialogTrigger`, `Modal`/`ModalOverlay` and `Dialog` are documented; Escape closes by default. | Focus trapping and restoring are not stated on the page. |
| 27b | Menu | Documented, not yet proven | https://react-aria.adobe.com/Menu | `Menu` with `MenuTrigger` is documented. | Interactive elements inside menu items are not allowed. |
| 27c | Select | Documented, not yet proven | https://react-aria.adobe.com/Select | `Select` with `Popover` and `ListBox`; native form integration through `name`. | Keyboard and typeahead behavior are not stated on the page. |
| 27d | Tabs | Documented, not yet proven | https://react-aria.adobe.com/Tabs | `Tabs`, `TabList`, `Tab`, `TabPanel`; `keyboardActivation` option; inactive panels are inert. | None found. |
| 27e | Tooltip | Documented, not yet proven | https://react-aria.adobe.com/Tooltip | `TooltipTrigger` and `Tooltip`; focus shows it instantly, hover has a warmup delay, no tooltip on touch. | Escape behavior is not stated. |
| 27f | Toast | Documented, not yet proven | https://react-aria.adobe.com/Toast (no version shown) | A toast queue and region are documented: landmark regions, F6 navigation, auto-dismiss timers pause on focus or hover. | **The exports are prefixed `UNSTABLE_`** (`UNSTABLE_ToastRegion`, `UNSTABLE_ToastQueue`), the only stability signal; confirmed in the published `react-aria-components` 1.22.1 package (npm, 2026-10-09), which still exports `UNSTABLE_Toast`, `UNSTABLE_ToastRegion`, `UNSTABLE_ToastQueue`, `UNSTABLE_ToastList`, `UNSTABLE_ToastContent` and `UNSTABLE_ToastStateContext`. A live region is not described. A screen-reader fix exists upstream (adobe/react-spectrum PR #7859). The ADR 0009 fallback for toast alone (own implementation with `aria-live`) stays relevant. |
| 27g | Works with Tailwind | Documented, not yet proven | https://react-aria.adobe.com/styling | States are data attributes, styled with `data-[selected]:` variants or the official `tailwindcss-react-aria-components` plugin (`@plugin` on Tailwind v4; plugin version 1.x on Tailwind v3). | Minimum Tailwind v4 minor version is not stated. The npm registry confirms the pairing: `tailwindcss-react-aria-components` 2.x declares the peer dependency `tailwindcss ^4.0.0` (latest 2.2.0, 2026-06-18) and 1.x declares `>=3.0.0` or `*` (latest 1.2.0). `react-aria-components` 1.22.1 declares React 16.8 to 19 as peers. |
| 27h | Actively maintained | Unclear | https://react-aria.adobe.com/releases/ | The release index page rendered no entries. | The docs page gives no maintenance information. The npm registry and GitHub facts are in "Maintenance signals" below (facts only); the docs-page gap is why this row stays unclear. |
| 33a | Monthly range partitions on a timestamp column | Documented, not yet proven | https://www.postgresql.org/docs/current/ddl-partitioning.html (PostgreSQL 18.6) | `PARTITION BY RANGE` with monthly `PARTITION OF ... FOR VALUES FROM ... TO ...`; the lower bound is inclusive, the upper exclusive. | The page's example uses a `date` column, not a timestamp. |
| 33b | A foreign key can reference a partitioned table, which needs the partition key in the referenced key | Documented, not yet proven | https://www.postgresql.org/docs/release/12.0/ and https://www.postgresql.org/docs/current/sql-createtable.html (18.6) | The 12.0 release notes: "Allow foreign keys to reference partitioned tables". Unique and primary keys on a partitioned table must include all partition key columns. | The 18.6 pages do not describe referencing a partitioned table explicitly; the partition-key rule for the referenced key is derived from the unique-key rule. |
| 33c | A foreign key between two partitioned tables (`audit_subjects` to `audit_logs`) | Unclear | https://www.postgresql.org/docs/current/sql-altertable.html (18.6) | Detaching a partition takes a `SHARE` lock on tables referencing the partitioned table. `ATTACH PARTITION` does not consider foreign keys. | The pages do not describe a partitioned table referencing another. Settled by throwaway SQL in the first audit-foundation sub-step. |
| 33d | A BEFORE row trigger applies to every partition | Documented, not yet proven | https://www.postgresql.org/docs/current/sql-createtrigger.html (18.6) | Creating a row-level trigger on a partitioned table creates a clone on each existing partition, and later created or attached partitions get one; detaching a partition removes its clone. | A BEFORE ROW trigger on INSERT cannot change the destination partition (irrelevant to a blocking trigger). Triggers on partitioned tables cannot be `INSTEAD OF`. |
| 33e | A DEFAULT partition catches rows with no matching partition | Documented, not yet proven | https://www.postgresql.org/docs/current/sql-createtable.html and https://www.postgresql.org/docs/current/ddl-partitioning.html (18.6) | A key value that fits no other partition goes to the default partition; without one, the insert errors. | Adding a partition scans the default partition for rows that belong in it (`ATTACH` takes `ACCESS EXCLUSIVE` on the default partition). `DETACH ... CONCURRENTLY` is not allowed when a default partition exists. The exact error when the default holds such rows is not stated. After a plain detach of the default partition, inserts with no matching partition would fail until another is attached (an inference). |
| 33f | A partition can be dropped without a row-level `DELETE` | Documented, not yet proven | https://www.postgresql.org/docs/current/ddl-partitioning.html (18.6) | `DROP TABLE` on a partition "can very quickly delete millions of records because it doesn't have to individually delete every record"; `DETACH PARTITION` keeps it as a standalone table. | `DROP TABLE` of a partition requires an `ACCESS EXCLUSIVE` lock on the parent, which briefly blocks every audit insert; schedule it and set a lock timeout. The `DROP TABLE` page says nothing about partitions or row triggers. |
| 33g | A partition whose rows are referenced by foreign keys can be dropped | Unclear | https://www.postgresql.org/docs/current/sql-droptable.html (18.6) | A table referenced by another table's foreign key cannot be dropped without `CASCADE`. | The page says nothing about partitions. Settled by throwaway SQL: drop an `audit_logs` partition with and without `audit_subjects` rows referencing it. The shorter retention for subjects (12 months against 24) means subjects partitions go first. |
| 34a | A statement-level TRUNCATE trigger on the parent does not guard partitions | Documented, not yet proven | https://www.postgresql.org/docs/current/sql-createtrigger.html and https://www.postgresql.org/docs/current/sql-truncate.html (18.6) | Statement-level triggers fire only for the explicitly named table, not for its partitions, and are not cloned. `TRUNCATE` on the parent also truncates partitions; `TRUNCATE` on a partition leaves siblings untouched; `ONLY` on a partitioned table errors. | Whether privileges on partitions are checked separately when truncating the parent is not stated. So privileges are the primary guard and a statement trigger is needed on each partition (the table's fallback). |
| 37a | One pre-handler can cover every route in a group | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/Hooks/ and https://fastify.dev/docs/latest/Reference/Encapsulation/ (v5.12.7) | All hooks except `onClose` are encapsulated; a hook added in a registered plugin applies within that plugin's context; children inherit from parents and parents do not see children. | The Routes page does not say whether routes inherit hooks added in a prefixed plugin; no page shows `addHook` inside a prefixed plugin end to end. Settled by the route-group spike. |
| 37b | A prefix can contain a route parameter such as `/organizations/:organizationId` | Documented, not yet proven | https://fastify.dev/docs/latest/Reference/Routes/ (v5.12.7) | The route-prefixing section says "Route parameters are also supported" and that prefixes can nest. | The examples use static prefixes only; an old issue (fastify #1333, 2018) reports a crash with duplicated DELETE routes when a parametric segment is in `prefix`; it went stale and was closed on 2019-01-17 with no documented resolution, so it is neither confirmed nor ruled out for Fastify 5. Wrapping routes with `fastify-plugin` disables the prefix, so the group must be a plain plugin. |
| 37c | The registry can record organization-scoped routes | Documented, not yet proven | https://fastify.dev/docs/latest/Guides/Plugins-Guide/ (v5.12.7) | The same `onRoute` plus `config` pattern as 14b lets a hook read a per-route flag. | Same caveats as 14a to 14c. |

#### Maintenance signals (step 3)

Facts only, read on 2026-10-21 from primary sources: the npm registry (`registry.npmjs.org`, version list, publish timestamps and dist-tags) and the GitHub REST API (repository `archived` flag, `pushed_at`, open issue count, latest release). "Stable releases" counts plain `x.y.z` versions; pre-releases, nightlies and hash-suffixed builds are excluded. The counts are my arithmetic over the registry timestamps, windows ending 2026-10-21. No recommendation is made and no ADR is changed.

| Package (npm) | Current stable (`latest` tag) | Published | Stable releases: last 90 days / previous 90 days / last 12 months / 12 months before | Other facts | Repository (GitHub) |
|---|---|---|---|---|---|
| `pg-boss` | 12.38.0 | 2026-10-13 | 25 / 21 / 78 / 17 | Previous major kept in a `maint-v10` tag (10.4.2). | `timgit/pg-boss`, not archived, last push 2026-10-20, 11 open issues |
| `drizzle-orm` | 0.45.4 | 2026-10-08 | 2 / 0 / 6 / 29 | The `latest` tag is still 0.x. A 1.0 line exists on separate tags: `beta` is 1.0.0-beta.22, `rc` is 1.0.0-rc.4 (published 2026-06-27, no beta or rc tag in the last 90 days); 1.0.0-beta.1 was published 2025-11-03. 0.45.2 was published 2026-03-27 and 0.45.3 on 2026-09-21 (a gap of about six months between stable releases). Pre-release builds (including hash-suffixed ones) were published continuously: 265 in the last 12 months, 4 in the last 90 days. | `drizzle-team/drizzle-orm`, not archived, last push 2026-10-20, 2,177 open issues (includes pull requests) |
| `drizzle-kit` | 0.31.11 | 2026-09-21 | 1 / 0 / 6 / 20 | Same two-line pattern as `drizzle-orm`: `beta` 1.0.0-beta.22, `rc` 1.0.0-rc.4. Stable 0.31.10 was published 2026-03-17, then 0.31.11 on 2026-09-21. | same repository |
| `fastify` | 5.12.7 | 2026-10-13 | 12 / 2 / 26 / 14 | Other tags: `next` is 6.0.0-alpha.5; `four` is 4.29.1; `three` is 3.29.5. | `fastify/fastify`, not archived, last push 2026-10-21, 175 open issues |
| `fastify-raw-body` (community plugin) | 6.0.3 | 2026-10-18 | 4 / 0 / 4 / 0 | Maintained under a personal account, not the Fastify organization. | `Eomm/fastify-raw-body`, not archived, last push 2026-10-19, 4 open issues |
| `react-aria-components` | 1.22.1 | 2026-10-09 | 5 / 2 / 12 / 13 | A `nightly` tag exists (version 3.0.0-nightly, build suffix 261008). GitHub's latest release entry is `react-aria-components@1.22.0` (2026-10-09), one patch behind npm. Toast exports still carry the `UNSTABLE_` prefix in 1.22.1. | `adobe/react-spectrum` (monorepo), not archived, last push 2026-10-21, 642 open issues |
| `tailwindcss-react-aria-components` (official plugin) | 2.2.0 | 2026-06-18 | 0 / 2 / 3 / 3 | Needs `tailwindcss ^4.0.0` from 2.0.0 on. | published from the same monorepo |
| `tailwindcss` | 4.3.3 | 2026-07-16 | 0 / 4 / 13 / 38 | No stable release in the last 90 days (the last three are 4.3.1 on 2026-06-12, 4.3.2 on 2026-06-29 and 4.3.3 on 2026-07-16). `v3-lts` tag is 3.4.19. The repository kept receiving commits (last push 2026-10-19). | `tailwindlabs/tailwindcss`, not archived, last push 2026-10-19, 92 open issues |
| `radix-ui` (umbrella package) | 1.8.1 | 2026-10-12 | 5 / 7 / 12 / 14 | `@radix-ui/react-dialog` latest is 1.3.1 (2026-10-12): 5 / 6 / 11 / 13. A `next` tag with release-candidate builds exists on both. | `radix-ui/primitives`, not archived, last push 2026-10-14, 240 open issues; the GitHub releases endpoint returned "Not Found" |

**Figures that rest on a single source:**

- Every version, publish date and release count above comes from one source, the npm registry. For Radix this is the only source, because the GitHub releases endpoint returned "Not Found". For the others the GitHub latest release agrees with npm where it exists (pg-boss, drizzle-orm, fastify, tailwindcss, fastify-raw-body); React Aria's GitHub list is one patch behind npm.
- Repository facts (archived flag, last push, open issue count) come from one GitHub API response each, a snapshot at the time of the call. Open issue counts include pull requests.
- **No figure in this table rests on a secondary source.** Two secondary-source claims from the earlier research were removed or replaced by primary checks: the third-party reports that Toast was still `UNSTABLE_` in 1.20.0 and 1.21.1 (replaced by inspecting the published 1.22.1 package), and the search-summary claim that issue #6256 is fixed in the Drizzle beta line (the issue is open). The Tailwind plugin pairing first came from the React Aria styling page and is now confirmed from the plugin's declared peer dependencies.
- Not looked at: download counts, commit counts, number of maintainers, funding, and the contents of the release notes. The cadence counts say how often versions were published, not how large they were.

### Spike checklist

Each item names a test that settles a claim marked *unclear*, or a caveat on a *documented* claim. Nothing here has been run. Items marked **blocking** belong to a blocking assumption; the rest are recorded so they are not forgotten.

| # | Test to run | Settles | Assumption | Step | Pass looks like |
|---|---|---|---|---|---|
| S1 | With the chosen driver, send a job through `fromDrizzle(tx, sql)` and (a) roll back, (b) commit, (c) make the commit itself fail. Also send through the same pool concurrently. | 1a, 1b | 1 (blocking) | Runnable spike (c) | Rollback leaves no job, commit leaves exactly one, a failed commit leaves none, no leaked connection. |
| S2 | Create a role without `CREATE`, start pg-boss with `migrate: false` and `createSchema: false`, then `createQueue` and `send`. | 17a, 17c | 17, 3 | Runnable spike (c) | Either everything works, or `createQueue` is shown to need DDL and moves to the `apps/ops` migrate command. |
| S3 | Create a recurring schedule inside a transaction that rolls back. | 1b caveat (#945) | 1, 2 | Runnable spike (c) | Recorded either way: whether schedules are on the atomic path in the installed version. |
| S4 | Generate and apply a composite FK on `(organization_id, id)`, then insert a cross-tenant child. | 16a | 16 (blocking) | Runnable spike (c) | The insert fails at the database; `generate` produces the FK and the supporting unique index in a usable order. |
| S5 | A table with a `citext` column through `customType` plus a hand-written `CREATE EXTENSION` migration; and a partial unique index written with `sql`. | 16c, 16d | 16, 12 | Runnable spike (c) | Migration applies on an empty database; case-insensitive uniqueness enforced. If not, the `lower(email)` index applies. |
| S6 | Run `drizzle-kit generate` in CI and assert it creates nothing; apply migrations to an empty database and compare the catalog with an expected snapshot; include one hand-written partitioned table and show `generate` does not try to change it. | 16f, 16g | 16 (blocking) | Runnable spike (c) | Drift is detected by a command that fails CI; partitioned tables survive a `generate`. |
| S7 | Take an advisory lock through `tx.execute(sql...)` with the real pool, two concurrent transactions. | 16e | 16, 12 | Runnable spike (c) | The second transaction waits; the lock is released on commit and on rollback; no lock survives on a pooled connection. |
| S8 | Collect routes in a root `onRoute` hook registered before all routes; throw for a route without a policy and assert `ready()` rejects; add a CI test over the collected list; register a route outside the hook's scope and see whether it is missed. | 14a to 14d | 14 (blocking) | Runnable spike (c) | Startup fails for a policy-less route; the list matches the real route table; a missed scope is detected. |
| S9 | Register a plain (not `fastify-plugin`) plugin with prefix `/organizations/:organizationId`, add the pre-handler with `addHook`, and register routes where the **same path** is registered for several methods (for example GET and DELETE on `/projects/:projectId`), which is the situation of fastify #1333, plus POST and PATCH; mark one route unscoped. | 37a, 37b, 37c | 37 (blocking) | Runnable spike (c) | The pre-handler runs for every scoped route and no other; no duplicate-route error; CI fails when a scoped route lacks the pre-handler. |
| S10 | Webhook route in its own plugin scope with a content-type parser that keeps the raw body; sign a payload with the Stripe SDK helper and verify it through the real route; confirm other routes still get parsed JSON. | 6a, 6c | 6 (blocking) | Runnable spike (c), then Stripe step | Valid signature accepted, altered body rejected, other routes unaffected. Decide here whether `fastify-raw-body` is needed. |
| S11 | Throwaway SQL on the real PostgreSQL: monthly partitions with a DEFAULT partition; FK from a partitioned `audit_subjects` to a partitioned `audit_logs` including the partition key; BEFORE row trigger present on every partition (also a newly created one); `ATTACH` and `DROP` with `lock_timeout`; drop a referenced `audit_logs` partition with and without `audit_subjects` rows; `TRUNCATE` on parent and on a partition as the runtime role. | 33a to 33g, 34a | 33 (blocking), 34 | Audit foundation, first sub-step | Each result is written next to the SQL. A failure of the FK or the drop triggers the fallback already written in assumption 33. |
| S12 | Design-foundation spike: dialog, menu, select, tabs, tooltip and toast styled with Tailwind data attributes. For toast, check what the `UNSTABLE_` API announces to a screen reader (live region) and pin the exact `react-aria-components` version. Dialog focus trap and restore, select keyboard and typeahead. | 27a to 27g | 27 (blocking) | Design-foundation spike | All six work with keyboard and screen reader checks; the toast result decides between the library toast and the own `aria-live` fallback. |
| S13 | Stripe test mode: replay a duplicate event, send events out of order, stop the receiver for longer than the test-mode retry window, then run reconciliation. Decide thin versus snapshot payloads here. | 5a to 5d | 5 (blocking) | Stripe step | Duplicates and reordering are harmless; the missed events are repaired by reconciliation. |
| S14 | **Optional, timeboxed.** Run S1, S4, S5 and S6 again against the Drizzle 1.0 release candidate (`rc` tag), only to estimate how large a later migration would be. | 16 | none (estimate only) | Runnable spike (c), after S1 to S7 | A short written note on what differed. It never changes the choice of version in use, and a failure here is not a failure of assumption 16. |

### Candidate amendments

Possible changes to accepted ADRs, **none applied** and none decided. Each is raised only if the named spike gives the stated result (or, for the last three, because a documentation fact differs from what the ADR assumed). An applied change would be an appended, dated Amendments section, never a rewrite.

| # | ADR | Candidate change | Raised by | Applies if |
|---|---|---|---|---|
| A1 | 0007 and 0010 | State that `drizzle-kit` cannot express `PARTITION BY`, so the audit tables are hand-written SQL migrations excluded from the generated diff, and say how the drift check treats them. | 16f (open requests #2854, #6235) | S6 shows `generate` cannot leave a hand-written partitioned table alone, or already now as a documented limit. |
| A2 | 0007 | Record how the Drizzle version is pinned (the `latest` tag is 0.45.x while a 1.0 line is on `beta` and `rc` tags) and how drift is checked, since `check` only validates migration history. | 16g, maintenance table | S6 fails, or the version question is raised before the scaffold. |
| A3 | 0005 | Move queue creation to the `apps/ops` migrate command, or add the confined pg-boss role already named in assumption 17. | 17c | S2 shows `createQueue` needs DDL. **Not raised (sub-step D, notes N62 and N63):** S2 showed that `createQueue` for a standard queue needs no DDL, only `SELECT, INSERT, UPDATE, DELETE` on the pg-boss tables. A **partitioned** queue does need `CREATE` on the schema, so this amendment would apply only if partitioned queues were wanted. |
| A4 | 0005 | Note that recurring schedules may not take part in the atomic enqueue. | 1b caveat (#945) | S3 shows a schedule persists after rollback. **Not raised (sub-step D, note N62):** on pg-boss 12.38.0 `schedule()` and `unschedule()` both take part in the transaction, and the transaction's connection is not stored in the schedule's options, so issue #945 is fixed in the pinned version. |
| A5 | 0009 | Record that the toast primitive is `UNSTABLE_`, pin the version, and keep the own-implementation fallback as the likely path for toast. | 27f | S12 shows the unstable toast is unsuitable, or the team will not accept an unstable export. |
| A6 | 0006 | Choose between thin and snapshot event payloads (Stripe now recommends thin for new integrations), and write the test-mode retry limit (about three retries over a few hours) into the reconciliation rule. | 5c, 5d | Decided in the Stripe step; the retry limit is already a documented fact. |
| A7 | 0010 | Add lock handling to the retention rule: dropping or detaching a partition takes `ACCESS EXCLUSIVE` on the parent, needs a lock timeout, and `DETACH ... CONCURRENTLY` is unavailable while a DEFAULT partition exists. Add a TRUNCATE guard trigger per partition. | 33e, 33f, 34a | Documented facts, regardless of the spike. |
| A8 | 0010 | Revisit the foreign key from `audit_subjects` to `audit_logs`, or the retention order (subjects expire first), if the FK between partitioned tables or the drop of a referenced partition fails. | 33c, 33g | S11 fails. |
| A9 | 0004 and 0011 | Replace "CI can reject a route without a policy" by the mechanism the spike proves (throw in `onRoute`, or the `defineRoute` helper). | 14d, 37 | S8 or S9 fails. **Not raised (sub-step E, notes N67 and N68):** the `onRoute` mechanism works (a throw refuses the route, the registry lists every route, the group's hook covers its routes); its caveats are recorded in N67. |
| A10 | 0003 | Note that Stripe's documentation says to exempt the webhook route from CSRF checks, which interacts with the CSRF mechanism decided in the auth phase. | 6a, Stripe webhooks page | Always, once the CSRF mechanism is chosen. |
| A11 | 0007 | Pin Drizzle to the stable 0.45.x line, with exact versions in the lockfile. Record that the stable line's cadence has slowed (6 stable releases in the last 12 months against 29 in the 12 months before, with a six-month gap in 2026) while a 1.0 line sits in release candidates, and that `packages/db` is the containment boundary for a later upgrade. | Maintenance signals; S14 for the size of an upgrade | Only after S1 to S7 prove assumptions 1 and 16 on the pinned version. |
| A12 | 0009 | Correct the rationale for choosing React Aria. ADR 0009 says Radix's maintenance is unverified ("unverified talk of slowed maintenance"). The release data does not show Radix as unmaintained (5 stable `radix-ui` releases in the last 90 days, repository active). The choice rests on React Aria's accessibility record and its unstyled fit with Tailwind, not on a maintenance concern. | Maintenance signals; ADR 0009 rules 14 and 15 | Only after S12 confirms the React Aria choice. |
| A13 | 0002 and 0007 | Record which way case-insensitive email uniqueness is built: a unique index on `lower(email)` rather than the `citext` extension, and how the email is normalised in queries. ADR 0002 allows either; the choice is the point of the amendment. | 16d, S5 (the sub-step C comparison of both) | The comparison in sub-step C shows `lower(email)` is the simpler of the two (no extension, no custom column type, no hand-written `CREATE EXTENSION` migration). If `citext` is simpler, the amendment records `citext` instead. The result is decision note N58: `lower(email)` is recommended and is simpler by these three criteria, `citext` is simpler to use; the owner decides. **Accepted by the owner on 2026-10-22 (note N66): `lower(email)`; to be applied to ADR 0002 after the spike with the other proven amendments, not before.** |
| A14 | 0011 (rules 2 and 5) and 0007 | The membership check of the organization group is a Fastify **`onRequest`** hook, not a `preHandler`. ADR 0011 calls it "a single pre-handler", which reads as the `preHandler` stage; there the body is parsed and validated before the check, so a non-member sending malformed JSON gets a 400 instead of the 404. | S9 (note N68) | Applies: the spike showed it on Fastify 5.12.7 (a stranger gets 404 at `onRequest` and 400 at `preHandler`). To be applied with the other proven amendments after the spike. |
| A15 | 0006 (rule 1) | The webhook route catches the SDK's signature error and logs a fixed message, never the error: `StripeSignatureVerificationError` carries the signature header and the whole raw body (`header`, `payload`), which the global error handler would log. Also record that the SDK's tolerance (300 s) rejects only **old** timestamps: a timestamp in the future is accepted. | S10 (note N69) | Applies: shown on stripe 23.0.0 and Fastify 5.12.7 (the log held the `v1=` signature and the body). To be applied with the other proven amendments after the spike. |
| A16 | 0007 (rule 1) | State that raw SQL is allowed only in registered modules of `packages/db/src`, not anywhere in the data layer: the rule reads "Only `packages/db` may ... write raw SQL", and the lint rules of note N71 are stricter. Name the exceptions register as the list of those modules. | Sub-step F (note N71); the owner's decision of 2026-10-23 | Applies: built and proven by fixtures in sub-step F. To be applied with the other proven amendments after the spike, as an appended, dated Amendments section. |

Also unverified: none of the Mermaid diagrams has been reviewed visually. They are checked only to parse and render without errors.

## The scaffold, as built (Foundation step b)

Done on 2026-10-21 in six commits. This section says what exists. The decision notes below record why, and the guardrail landing table says where everything the scaffold did not build will land. There are no application tables, no authentication, no jobs and no product feature yet.

### Repository structure

```
saas-platform/
├─ apps/
│  ├─ web/       React 19 and Vite 8 placeholder page; the dev proxy sends /api to the API with the prefix removed
│  ├─ api/       Fastify, GET /health only; redacting logger, generic error handler, graceful shutdown
│  ├─ worker/    starts, waits and stops cleanly; no queue yet (pg-boss comes with the runnable spike)
│  └─ ops/       maintenance command line (migrate, partitions, erasure); each command is "not implemented yet"
├─ packages/
│  ├─ shared/    Zod schemas and fragments, port defaults, the health schema; no Node types, no process.env
│  └─ db/        the scoped data layer; empty, no source yet
├─ tools/        (@saas/tools) lint meta-tests and fixtures, the skipped-test guard, the signals check,
│                the CI workflow test; no product code, imported by nothing
├─ docs/         the brief, the ADRs, the diagrams, the setup guide
├─ .github/workflows/ci.yml        the CI pipeline
├─ compose.yaml, .env.example      PostgreSQL 18.6 and Mailpit; fake development values
├─ eslint.config.js, vitest.base.ts, .prettierrc.json, tsconfig.base.json, tsconfig.json
├─ pnpm-workspace.yaml, package.json, .node-version     Node 24.22.0, pnpm 12.14.0, TypeScript 6.0.3
└─ README.md, CLAUDE.md
```

Dependency rules, enforced by lint (and for `tools/` and `apps/ops` by the fixtures too): `web` depends on `shared` only; `db` on `shared`; `api`, `worker` and `ops` on `shared` and `db`; **nothing imports `apps/ops` or `tools/`**; only `packages/db` may import the database driver or the ORM. The diagram is embedded in the b1 notes below (source: [docs/diagrams/scaffold-workspace.mmd](diagrams/scaffold-workspace.mmd)).

### What each sub-step built

| Sub-step | Commit | Built | Recorded in |
|---|---|---|---|
| b1 | the b1 commit | Workspace skeleton, pins, strict TypeScript base | N1 to N7 |
| b2 | the b2 commit | Compose services, typed environment per app, Windows setup guide | N8 to N15 |
| b3 | the b3 commit | Boundary rules and fixtures, Prettier, Vitest base, skipped-test guard, `tools/` | N16 to N27 |
| b4 | the b4 commit | The four shells, redaction, error handler, shutdown, the dev proxy and dev workflow | N28 to N38 |
| b5 | the b5 commit | CI workflow, signals check, workflow tests, PostgreSQL service | N39 to N46 |
| b6 | this commit | README, working rules 12 and 13, this rewrite | N47 to N50 |

### The original plan against what was built

| Original sub-step | What happened |
|---|---|
| b1 monorepo and tooling (workspaces, pins, TypeScript and ESLint base, Fastify and Vite skeletons) | Built across b1, b3 and b4 |
| b2 CI and guardrails (CI platform, PostgreSQL service, boundary rules and bans, route-policy and classification tests, skipped-test detection, route-group spike) | CI platform, PostgreSQL service, the driver-import boundary rules and skipped-test detection were built (b3, b5). The rest landed later: raw-SQL ban and route-group spike in step (c), role-name ban and route-policy test in the authorization foundation, classification test in the data foundation, color and Tailwind bans in step (d) |
| b3 test harness and roles (roles, template database, per-file databases, cleanup, parallelism cap, Windows setup) | The Windows setup instructions were built (b2). Everything else is the new step (c2) |

### What the scaffold does not prove

- **No test uses the database**, and the three database roles do not exist: all three URLs in `.env.example` point at one development user.
- Each guard is proven by fixtures and by deliberate breakages that the tests caught, but **"CI turns red on a violation" was not demonstrated**: no violating change was pushed.
- The first CI run is recorded as reported by the maintainer and not read by Claude Code (see "First CI run").
- Known gaps, each with a note: a relative import into a workspace the project references is not guarded (N18); the worker's logger does not redact (N32); the shutdown code is duplicated (N31); the only protected suite is a stand-in (N21).

## Scaffold decision notes

Small, reversible choices made while building the scaffold are recorded here as dated **decision notes**, not as ADRs. ADRs are for architecture decisions. They are the record of the scaffold: "The scaffold, as built" above says what exists, and these notes say why. A note that a later note or the assumption table replaced is marked **Superseded** and kept.

### b1: workspace skeleton (2026-10-21)

Source: [docs/diagrams/scaffold-workspace.mmd](diagrams/scaffold-workspace.mmd). Keep the two in sync.

```mermaid
flowchart LR
    %% Solid arrows: a package.json dependency and a tsc project reference (build order for tsc -b).
    %% Dotted red arrows: forbidden. b1 enforces them by leaving the dependency out (pnpm strict
    %% resolution, assumption 18); b3 adds the lint rules and the violating fixtures. Nothing imports
    %% tools (also forbidden from db, ops and shared, not drawn); it imports nothing from the others.
    web["apps/web<br/>React + Vite"]
    api["apps/api<br/>Fastify"]
    worker["apps/worker<br/>pg-boss handlers"]
    ops["apps/ops<br/>migrate, partitions, erasure"]
    shared["packages/shared<br/>Zod schemas and types"]
    db["packages/db<br/>scoped data layer, the only driver import"]
    tools["tools<br/>lint meta-tests, skipped-test guard<br/>(no product code)"]

    web --> shared
    api --> shared
    api --> db
    worker --> shared
    worker --> db
    ops --> shared
    ops --> db
    db --> shared

    web -.->|"forbidden"| db
    web -.->|"forbidden"| ops
    api -.->|"forbidden"| ops
    worker -.->|"forbidden"| ops
    web -.->|"forbidden"| tools
    api -.->|"forbidden"| tools
    worker -.->|"forbidden"| tools

    linkStyle 8,9,10,11,12,13,14 stroke:#d33,stroke-width:2px
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N1 | Node **24.22.0** (the "Krypton" LTS line) and pnpm **12.14.0**, pinned in `.node-version`, `packageManager` and `engines`. `engineStrict` makes pnpm refuse an older Node. | Read from `nodejs.org/dist/index.json` and the npm registry on 2026-10-21. Node 26 is "Current", not LTS yet. pg-boss needs Node 22.12 or higher. | Node 26 becomes LTS and the hosting step picks a runtime. |
| N2 | TypeScript **6.0.3**, not the registry's `latest` 7.0.2. | typescript-eslint 8.72.0 declares `typescript >=4.8.4 <6.1.0`, so 7.x would break the lint step planned for b3. 6.0.3 is the newest stable 6.x. | typescript-eslint declares support for 7.x. One package per change, with the test suite as the gate (dependency policy). |
| N3 | *Dev workflow part superseded by N35.* Internal packages are **compiled** (`tsc -b` with project references; `shared` and `db` export `dist/`). Dev: `tsc -b --watch` in the packages and `node --watch` on the compiled output for api and worker. Test and CI: `tsc -b` first. No TypeScript runner dependency. | Adds no unnamed dependency and runs on plain Node. Cost: a stale `dist/` gives confusing type errors if the watcher is not running. | Dev friction becomes a real cost (then consider Turborepo or source exports with a bundler). |
| N4 | Strict base config: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`, `isolatedModules`. | The owner's choice. | **`exactOptionalPropertyTypes` may be relaxed only if a library's types make it unworkable, and only with a reason written here.** |
| N5 | pnpm settings (`saveExact`, `engineStrict`) live in `pnpm-workspace.yaml`, with no `.npmrc`. | Checked on pnpm 12.14.0: the `.npmrc` spelling (`save-exact`, `engine-strict`) was silently ignored, and the camelCase keys in `pnpm-workspace.yaml` took effect. | pnpm changes its settings model again. |
| N6 | *Superseded by the current state: only `packages/db` still has `"files": []`.* Each workspace `tsconfig.json` has `"files": []` until it has source. In b2, `shared`, `api`, `worker` and `ops` switched to `"include": ["src"]`; `db` and `web` still have `"files": []`. | `tsc -b` fails with TS18003 on a project with no inputs. The first sub-step that adds source to a workspace replaces it with `"include": ["src"]`. | `db` (the data-layer step) and `web` (b4). |
| N7 | Root `lint`, `test` and `build` run `pnpm -r --if-present`. **Superseded in b3 by N24** for `lint` and `test`. | They passed trivially at b1 because no workspace defined those scripts yet. | Done in b3. |

### b2: local services and typed environment (2026-10-21)

Setup and troubleshooting: [docs/local-development.md](local-development.md). Diagram: [docs/diagrams/local-services.mmd](diagrams/local-services.mmd) (embedded in that document).

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N8 | **Environment loading is per app.** Each of `api`, `worker` and `ops` has its own `src/env.ts` that composes Zod fragments and is the only file in that app touching `process.env`. `packages/shared` exports only pure schema fragments (`databaseUrlSchema`, `logLevelSchema`) and has no Node typings, so a `process.env` access there would not compile. No new package. | ADR 0007: `shared` is the one package `apps/web` may import and has no server dependencies. Cost: a few lines of error handling are repeated in each `env.ts`. | The duplication grows. A server-only `packages/config` would need an ADR 0007 amendment first. |
| N9 | **Least privilege in the variable names.** `api` and `worker` read only `RUNTIME_DATABASE_URL`. `ops` has two separate loaders, `loadMigrationEnv` (`MIGRATION_DATABASE_URL`) and `loadErasureEnv` (`ERASURE_DATABASE_URL`), so a command never needs the other command's credential (ADR 0007 amendment). No code reads a generic `DATABASE_URL`. | The three roles do not exist yet (step c2), so in `.env.example` all three URLs point at the same dev user. **The variables are separated; the privileges are not**, and nothing here proves least privilege. | Step c2 creates the roles and changes the example URLs. |
| N10 | **Images are pinned to exact tags**: `postgres:18.6-trixie` and `axllent/mailpit:v1.31.6`, read from Docker Hub on 2026-10-21. PostgreSQL 18 is a placeholder: **no PostgreSQL-18-only features** (for example the built-in `uuidv7()`), so a drop to 17 stays possible. **CI (b5) must use the same PostgreSQL tag.** | Dependency policy (exact versions). The hosting step confirms the provider offers 18 and otherwise aligns to 17. | The hosting step; any image update (procedure in the setup guide). |
| N11 | **The PostgreSQL volume is mounted at `/var/lib/postgresql`**, not `.../data`. | The 18 image keeps data under `/var/lib/postgresql/18/docker` and declares the volume at the parent. Checked in the image documentation and at runtime: a database created before `docker compose down` was still there after `up`, and the container has one named volume and no anonymous volume. | A later PostgreSQL major changes the layout again. |
| N12 | **Compose:** the file is `compose.yaml`, run with `docker compose`. Ports bind to `127.0.0.1` only. PostgreSQL uses host port 54320 so it does not clash with a local install. A named volume, a PostgreSQL healthcheck (`pg_isready`) and a Mailpit healthcheck (`/mailpit readyz`) are in place. Required variables use `${VAR:?...}`, so a missing `.env` fails with a clear message. No Redis. | Local-only exposure, no port clash, and failures that name their cause. URLs use `127.0.0.1` because `localhost` can resolve to `::1` on Windows while the port is IPv4 only. | The auth phase decides Redis. |
| N13 | *Config part superseded by N20 (one base config).* **Vitest 5.0.5 is introduced in b2**, in the three apps that have environment tests, with a minimal `vitest.config.ts` each that includes only `src/` and `test/`. | ADR 0008 names Vitest. The `.env.example` test needed a runner before b3. Without the config, Vitest 5 also discovers the compiled copies in `dist/` and runs every test twice (observed). b3 does the full per-workspace setup. | b3. |
| N14 | **Dependency pins added:** `zod` 4.6.7, `vitest` 5.0.5, `@types/node` 24.19.2. The Node types follow the runtime major (24), not the registry's `latest` (26.6.5). | Types for APIs that do not exist on the runtime hide errors. | The Node pin moves to a new LTS major. |
| N15 | *Superseded by the assumption table (row 25), updated in b6.* **Assumption 25** (a PostgreSQL on the Windows dev machine and one of the same major in CI): the local half was observed on 2026-10-21 (Docker Desktop 4.91.0, PostgreSQL 18.6, Windows 11). Its status stays "Not yet" until CI runs the same major in b5. | A runtime claim is closed only when both halves are proven. | b5. |

### b3: lint boundaries, test setup and skipped-test guard (2026-10-21)

Diagrams: [docs/diagrams/lint-boundaries.mmd](diagrams/lint-boundaries.mmd) and [docs/diagrams/skipped-test-guard-sequence.mmd](diagrams/skipped-test-guard-sequence.mmd). The workspace diagram above now includes `tools/`.

What each import form hits, and what is not guarded:

```mermaid
flowchart LR
    %% What catches each way of reaching a forbidden module (b3). Green = caught by lint and proven by a
    %% fixture. Amber = caught only by a second guard. Red = not guarded yet.
    start(["An import of the driver, @saas/db from web,<br/>apps/ops or tools/"])

    start --> A["static import, import type,<br/>import { type X }, export ... from,<br/>import x = require()"]
    start --> B["import(), import(`...`), require(),<br/>import('x').Type"]
    start --> C["relative path in a typical shape<br/>../../packages/db/..., .../node_modules/pg/..."]
    start --> D["relative path in a sibling shape<br/>../ops/src/..."]
    start --> E["computed specifier, createRequire,<br/>an alias of require, vi.importActual,<br/>path aliases"]
    start --> F["relative path into a workspace<br/>the project references<br/>(api to packages/shared or db source)"]
    start --> G["an eslint-disable comment"]

    A --> R1["no-restricted-imports"]
    B --> R2["no-restricted-syntax selectors"]
    C --> R3["regex patterns in both rules"]
    D --> T["tsc -b: TS6059 and TS6307<br/>when the workspace is not referenced"]
    E --> P["pnpm strict resolution:<br/>the driver is not a dependency of apps<br/>(proven in the spike, step c)"]
    F --> X["no guard yet<br/>a general ban is built first in the data foundation,<br/>before any data-layer code"]
    G --> N["noInlineConfig: the comment is inert<br/>and ESLint warns, --max-warnings 0 fails"]

    R1 --> M["tools/test/lint-boundaries.test.ts<br/>lints fixtures through the ESLint Node API<br/>and expects the rule IDs and tags"]
    R2 --> M
    R3 --> M
    N --> M

    classDef caught fill:#d1fae5,stroke:#047857,color:#1f2937
    classDef second fill:#fde68a,stroke:#b45309,color:#1f2937
    classDef gap fill:#fecaca,stroke:#b91c1c,color:#1f2937
    class R1,R2,R3,N,M caught
    class T,P second
    class X gap
```

How the skipped-test guard works:

```mermaid
sequenceDiagram
    autonumber
    participant Dev as pnpm test and pnpm guard
    participant Lint as ESLint (layer a)
    participant V as Vitest in each workspace
    participant Rep as reports/vitest/name.json
    participant G as Skipped-test guard (layer b)
    participant M as tools/protected-suites.json

    Dev->>Lint: pnpm lint
    Lint-->>Dev: fails on .only .skip .todo .skipIf .runIf and x-prefixed forms in test files
    Dev->>Rep: delete old reports (no stale report can pass)
    Dev->>V: run every workspace (allowOnly false, retry 0)
    V->>Rep: write one JSON report per workspace
    Dev->>G: pnpm guard
    G->>M: read the protected suites (workspace, files, minimum tests)
    loop each protected suite
        G->>G: every listed file exists on disk
        G->>Rep: read the report of that workspace
        G->>G: every file is in the report and ran at least one test
        G->>G: every test passed (skipped, todo, pending, disabled, failed all fail)
        G->>G: the suite ran at least minTests tests
    end
    G-->>Dev: exit 0, or 1 with each violation, or 2 if the manifest is unreadable or empty
    Note over Dev,G: Today the only protected suite is a stand-in. Real suites join the manifest later.
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N16 | **`tools/` is a workspace, `@saas/tools`** (listed in `pnpm-workspace.yaml`, referenced by the root `tsconfig.json`). It holds the lint meta-tests, the lint fixtures, the skipped-test guard, its manifest and its fixtures. It holds no product code, and **nothing may import it** (boundary rule `boundary:tools`, proven by a fixture). The fixtures are excluded from the normal lint run, from Prettier and from the tools tsconfig. The structure listing is updated in the b6 rewrite. | The owner's choice. The meta-tests and the guard are typechecked, linted and run by the same pipeline as everything else. It adds a seventh top-level folder that ADR 0007's structure does not list, which is why it is a decision note and not an ADR: no product code, imported by nothing. | A tool needs to be shared with the apps. |
| N17 | **Boundary rules use only core ESLint rules, no plugin** (ESLint 10.13.0, `@eslint/js` 10.0.1, `typescript-eslint` 8.72.0, exact pins). `no-restricted-imports` sees static imports, both type-only forms, `export ... from` and `import x = require()`. `no-restricted-syntax` selectors cover `import()`, `require()` and `import('x').Type`. The rules: only `packages/db` may import `pg`, `postgres`, `drizzle-orm` (and subpaths) or `drizzle-kit`; `apps/web` may not import `@saas/db`; nothing imports `@saas/ops` or `@saas/tools`; `apps/ops` may import db and shared (a control fixture) but never the driver itself. Each message starts with a `[tag]` that the meta-tests assert, together with the rule ID. **Assumption 19 holds for the boundary rules** (not yet for the raw-SQL and role-name rules, which land in step (c) and the authorization foundation). | No dependency to add or maintain, and the same ESLint API runs the meta-tests. **The syntax selectors cannot contain a slash**, so the separator in the patterns is a character class that also does not match `-`: `pg-boss` and `drizzle-orm-foo` are not mistaken for `pg` and `drizzle-orm`. | The rules need path resolution a regex cannot give. |
| N18 | **Bypass hardening.** `linterOptions.noInlineConfig: true` makes `eslint-disable` comments inert, ESLint warns about each one, and `--max-warnings 0` turns the warning into a failure. Known gaps, each with its second guard: a computed specifier, `createRequire`, an alias of `require`, `vi.importActual`, path aliases (second guard: pnpm strict resolution, mechanism shown with `zod` as a stand-in because the driver is not installed yet, proven for the driver itself in the spike); a relative path into a workspace the project does **not** reference (second guard: `tsc -b`, TS6059 and TS6307, shown for api to ops and worker to tools in both path shapes). **Open gap, found while testing: a relative path into a workspace the project does reference** (for example api to `packages/shared` or, later, `packages/db` source) is accepted by `tsc -b` and by lint, and bypasses the package's `exports`. **Decided, not built yet:** a general rule banning relative imports across workspaces is a prerequisite, built with fixtures in the first sub-step of the data foundation, before any data-layer code (see the landing table). | A guardrail that a comment can switch off is not a guardrail. I first wrote that `tsc -b` covers all relative reaches; testing showed it does not, and the comment in `eslint.config.js` was corrected. | The data-and-tenancy step. |
| N19 | **Prettier 3.9.10**, `printWidth` 100, in its own scripts (`format`, `format:check`) and no ESLint plugin. `docs/`, `*.md`, fixtures, reports and the lockfile are ignored. | The ESLint rules in use are not stylistic, so there is nothing to conflict with. Prettier would rewrite the tables in the accepted ADRs, whose original text must stay unchanged. | Prose formatting is wanted. |
| N20 | **One Vitest base config** at the root (`vitest.base.ts`); every workspace's `vitest.config.ts` is one line calling it. It sets: tests only under `src/` and `test/`; the node environment (no jsdom for `web`); `allowOnly: false` everywhere; `retry: 0`; and the JSON reporter writing `reports/vitest/<workspace>.json` (git-ignored). `passWithNoTests` is on because `db`, `web` and `shared` have no tests yet. | No duplication, and one place to change. The flag lets empty workspaces pass; the guard, not the flag, protects the suites that must exist. | Each of those workspaces has a test: turn `passWithNoTests` off. |
| N21 | **The skipped-test guard has two layers** (assumption 21, ADR 0008 rule 5). **(a)** The lint rule `tests:no-skip` flags `.only`, `.skip`, `.todo`, `.skipIf`, `.runIf`, computed forms such as `it["skip"]`, `ctx.skip()` and `xit`, `xtest`, `xdescribe`, `fit`, `fdescribe` in test files (`*.test.ts` and anything under `test/`). **(b)** `pnpm guard` reads Vitest's JSON reports against a manifest of protected suites (`tools/protected-suites.json`) and fails if a listed file is missing, was not run, ran zero tests, or has any test that is not `passed`, or if the suite ran fewer than `minTests`. A missing or unreadable report fails closed, and `pnpm test` deletes old reports first so a stale one cannot pass. Layer (b) exists because **Vitest alone exits 0 with a skipped test** (shown), and because layer (a) can be defeated by aliasing or by narrowing the runner's include list. **The only protected suite today is a stand-in** (`tools/test/protected/standin.test.ts`, `"standIn": true`, with a note printed on every run); it asserts nothing about the product and is replaced when the first real always-run suite exists. The guard runs as its own CI job in b5. | Proven by fixtures: a skipped test fails the guard, removing the skip passes, an empty suite fails, and the same checks run against real Vitest reports. | The real always-run suites exist. |
| N22 | **`pg-boss` is not in the import boundary rules.** ADR 0005 and ADR 0007 do not say where it may be imported (ADR 0007 only says the worker has "pg-boss handlers", and enqueue must join the ORM's transaction). A control fixture shows that importing `pg-boss` is allowed everywhere. | A rule must come from a decision, not a guess. | The runnable spike (step c) decides, and adds the rule with fixtures. |
| N23 | *Config-file part superseded by N34: `vite.config.ts` is now type-checked.* **Type-aware lint rules are not enabled** (`recommended`, not `recommendedTypeChecked`). The boundary rules are pure syntax. Config files (`eslint.config.js`, `vitest.config.ts`) are linted but not type-checked by `tsc`. | Type-aware linting needs a project service and would not see the virtual fixture paths. Rules such as `no-floating-promises` are worth having once there is Fastify and pg-boss code. | b4 or the spike. |
| N24 | **Root scripts.** `lint` runs `eslint . --max-warnings 0` and then `format:check`. `test` builds, deletes old reports and runs `pnpm -r run test` (no `--if-present`); `tools/test/workspaces.test.ts` fails if any workspace lacks a `test` script or a Vitest config, because `pnpm -r run` silently skips a workspace without the script. `guard` builds and runs the guard. `build` still uses `--if-present` because only `web` has a build script (`vite build`, added in b4). | The owner asked that lint and test no longer pass vacuously. | b4 adds the web build. |
| N25 | *Superseded by the assumption table, updated in b6.* **Assumption status after b3** (the table cells are updated in the b6 rewrite). **19:** the boundary half is proven locally by the meta-tests; the raw-SQL and role-name rules are not built yet; "CI fails" needs b5. **21:** both layers are proven locally; CI wiring is b5. **18:** the mechanism is shown with a stand-in; the driver itself is the spike. Six deliberate breakages of the rules and the guard each made the meta-tests fail (2 to 10 failures each), and the originals were restored byte for byte. | A runtime claim is closed only when proven where it matters. | b5, the spike. |
| N26 | **`noInlineConfig` stays on, so `eslint-disable` comments are inert.** An exception to a lint rule is never an inline comment. It goes through the **exceptions register** when it excepts a rule an ADR states (recorded in an ADR and added to the register before it is built), and then through a **config-level override**: a block in `eslint.config.js` whose `files` pattern names the exact files, with the rule turned off or narrowed, a comment giving the reason, and the register row. A purely technical exception with no ADR rule behind it still needs the scoped block, the reason, and a decision note. Fixtures prove the comments are inert (`inline-disable-next-line.ts`, `inline-disable-block.ts`). | An inline comment hides an exception from review and from search; a scoped config block puts every exception in one reviewed place that points at its register row. The cost is deliberate: a one-off exception is harder to make than a comment. | Overrides start to appear with broad patterns such as `files: ["**"]` (review for that), or the friction becomes a reason people avoid the rules. |
| N27 | **`noEmitOnError: true` in `tsconfig.base.json`.** A failed `tsc -b` emits no code. Proven with a throwaway probe outside the repository, against a control without the setting: for a plain type error and for an import of a file outside the project's `rootDir`, the control emitted `dist/*.js` and, in the second case, `outside.js` **next to its source**; with the setting nothing but `tsconfig.tsbuildinfo` (git-ignored incremental bookkeeping) was written. A second build of the failed project still failed, and fixing the error emitted normally. | The b3 probes of the `tsc -b` second guard left 12 emitted files inside `src/` folders, which then failed lint. A build that fails must not leave output behind. | TypeScript changes how `--build` handles errors. |

### Guardrail landing table (completed in b6)

Each guardrail the scaffold cannot build yet, because what it checks does not exist yet, and where it becomes buildable. Nothing here is a promise to skip a test: each row says what must exist when the item lands. Step (c2), the test-harness step, is now in the build order and in `build-order.mmd`. A row marked **Built** is done; every other row is planned.

| Item | Why it cannot be built at scaffold | Lands in | What must exist when it lands |
|---|---|---|---|
| Route-group and route-registry spikes S8, S9, S10 (Fastify): route enumeration, one pre-handler on a `/organizations/:organizationId` group, raw body on one route | b4 builds only `/health`, no route-registration architecture | Step (c), the runnable spike | Assumptions 14, 37 and 6 proven at runtime, with the violating fixtures from the spike checklist. **Built in sub-step E (notes N67 to N70); their final status is set in sub-step G** |
| Drizzle and pg-boss spikes (S1 to S7) | Neither is installed | Step (c) | The transaction, composite foreign key, `citext`, drift check and advisory-lock results written next to the code |
| **Raw-SQL ban** (ADR 0001, ADR 0007 rule 1) | Drizzle does not exist yet, so there is no SQL API to ban outside `packages/db` | Step (c) | The rule and a violating fixture for each form, in the style of the boundary fixtures. **Built in sub-step F (notes N71 to N76); its final status is set in sub-step G** |
| `pg-boss` import rule (note N22) | ADR 0005 and ADR 0007 do not say where it may be imported | Step (c) | The spike's decision, then the rule with fixtures |
| Test harness: migration and runtime roles, template database built by the real migration command, per-file databases, cleanup, parallelism cap | No migration command or roles exist | **New step (c2)** | A real PostgreSQL, the migration command, and the least-privilege tests from ADR 0008 |
| Table-classification test (ADR 0001 rule 6) and the from-scratch migration check | There are no tables or migrations | Data foundation (Identity: data and tenancy) | The first tables, each classified, and a migration run from an empty database |
| **General "no relative imports across workspaces" rule** (note N18; sub-step F built a `packages/db`-only slice, `boundary:db-deep`, which this rule replaces) | Found while testing in b3. It is a **prerequisite**, not an option: without it a workspace the project references (api to `packages/shared` or `packages/db`) can reach internals and bypass the package's `exports` | **First sub-step of the data foundation, before any data-layer code** | The rule, with fixtures for each import form and for a sibling-folder shape, proven to fail, before `packages/db` gets its first source file |
| **Frozen allowlist of export names for `@saas/db`** (note N73) | The public API is not real yet: today it is nine spike exports, and a frozen list would only be churn | **Data foundation**, when the first real data-layer functions exist | A test that fails if the public entry exports any name not on a reviewed list, next to the type-level surface test of sub-step F, which stays. Closes what the type check cannot see: a parameter type, `any`, and a leak deeper than four levels |
| **Close exceptions-register row #18** (`createJobs` returns a `PgBoss`) | The jobs API is decided at the jobs step | **The jobs step, and in any case before any app imports `createJobs`** | A narrow jobs facade (or an accepted amendment), the by-name ban `boundary:db-createjobs` and the known-gap entry in `tools/test/db-public-surface.test.ts` removed in the same change |
| **Tests in `packages/db/test` and raw SQL** (note N71) | Sub-step F scopes the in-package rules to `packages/db/src` only, so the tests may use `sql` and `pg` freely | **Data foundation**, revisit then | Tests that exercise application code paths use the data-layer functions. Raw SQL in `packages/db/test` is limited to support helpers (seeding, catalog queries, fault injection). Decide whether a rule enforces it |
| Role-name lint ban (ADR 0004) and the route-policy test | There is no authorization module and no route table | Authorization foundation (Teams) | The authorization module, the route registry, and a violating fixture for each |
| Hard-coded color ban and Tailwind arbitrary-value ban (ADR 0009) | There is no CSS and no Tailwind | Design foundation (d) | Tailwind configured and the semantic tokens, with a violating fixture for each |
| **Replace the stand-in protected suite** (note N21) | The real always-run suites do not exist | Data foundation: the **first real always-run suite, the cross-tenant leak suite** | The leak suite in `tools/protected-suites.json` with its real files and `minTests`, and the stand-in entry and file deleted in the same change. The route-policy test and the classification test join the manifest as they arrive |
| **A real-signal shutdown test** (SIGTERM to the compiled api and worker) | Windows cannot deliver SIGTERM to Node's handlers (note N31), so it cannot run on the development machine | **Built in b5**, as the `signals` job and the script `pnpm signals`, on Linux CI as its own script, **not behind a platform condition**: on any other platform it fails with a message that it needs Linux (note N41) | Proven in a pinned Linux container on a copy of the repository, and on the CI runner at the first run |
| **The shared server package** (logging and shutdown are duplicated between `api` and `worker`, notes N31 and N32) | A package for server-side code shared by the API and the worker needs an ADR 0007 amendment (rule 10), and the logging library is undecided | **Decided at the jobs step**, together with the `pino` decision | The ADR 0007 amendment, one redacting logger and one shutdown helper, and the duplicated copies and their tests deleted in the same change |
| **Redaction patterns are extended** (note N29: redaction is by key name) | Sessions, CSRF tokens and Stripe do not exist yet | **When sessions, CSRF and Stripe arrive** (the auth step, then the Stripe step) | Session, csrf, signature and API-key names, and the `stripe-signature` header, each with a test through the real logger that fails if the pattern is removed |
| **Playwright `e2e` job** (note N43) | There is no UI flow to test, and a placeholder job with a skip condition would look like a pass | Design foundation and the auth step, once the UI has real flows | A fourth job, its own job as ADR 0008 says, with no skip condition |
| **Required status checks** (`check`, `guard`, `signals`) | A repository setting, which this repository does not change | The owner, in the GitHub settings, at any time | "CI must pass before the merge" (CLAUDE.md rule 13) enforced by GitHub and not by habit |
| **`passWithNoTests` turned off** (note N20) | `packages/db` and `packages/shared` have no tests yet | When each of them has a test | Every workspace fails when it has no tests, so no workspace passes vacuously |
| **Embedded diagram copies checked by a test** (note N48) | Proposed, not decided: copies in the brief, the README and the guide are compared with their `.mmd` by hand today | Proposed for the next code step; the owner decides | A test in `tools/` that every embedded `mermaid` block equals its source, and which would make a docs-only change no longer safe to push straight to `main` (note N47) |
| **`pnpm audit --prod` as a CI gate** (note N52) | CI runs no audit step today. Adding one is a workflow change with its own policy: it calls the registry's advisory service, and a failure rule and an exception route must be decided. The audit is run by hand after installs for now (the last run: 1 moderate, development only, accepted in N52; `--prod` clean) | Security hardening (Money and ship) | A step in the `check` job that runs `pnpm audit --prod` and fails on any advisory; a negative control that shows the step failing on a lockfile fixture with a known advisory; and a rule that an accepted exception is a decision note naming the advisory and its revisit condition. Development-only advisories stay outside `--prod` by design and are recorded as accepted risks, as in N52 |
| **One transaction entry point in the data layer** (the workaround for Drizzle issue #6241, note N64). **A proposal, decided at the data foundation with options, not now** | The data layer does not exist yet, and Drizzle's own `transaction()` leaks a pooled client when `BEGIN` fails (reproduced on 0.45.4) | Data foundation (Identity: data and tenancy) | One function through which every transaction runs, on a client the caller checks out and releases in a `finally`; a test that makes `BEGIN` fail and shows no client is left (the spike's fault-injecting pool test becomes the regression test, and it fails once Drizzle fixes the bug, which is the signal to revisit); `enqueue` works through it; a lint or test rule that no other code calls `db.transaction` |
| **Inputs to the c2 role grants, from the pg-boss restricted-role findings** (note N63) | No real roles exist yet | Step (c2), test harness and roles | The runtime role gets `USAGE` on schema `pgboss` and `SELECT, INSERT, UPDATE, DELETE` on its tables, and **no `CREATE` anywhere**; a plan for tables created later (a pg-boss upgrade or a queue created by the admin needs `ALTER DEFAULT PRIVILEGES` or a fresh grant, not tested in the spike); **no partitioned queues** (a partitioned queue needs `CREATE` on the schema, refused with 42501); **queues are created by the `apps/ops` step** under the migration role. **A limit, stated here so it is not assumed away:** grants cannot enforce that last point, because the runtime role needs `INSERT` on `pgboss.queue` anyway and the spike showed it can create a standard queue, so it is a convention plus a test that no runtime code calls `createQueue`. Tests: the runtime role cannot create a partitioned queue or run DDL, `createJobs` keeps `migrate: false` and `createSchema: false`, and the refusal texts of N63 are asserted |
| **Data-layer rules from the spike** (notes N57 to N59 and N66). The owner's list has five rules; three of them need a guard in the data layer | Nothing in the repository enforces them yet: only the fifth has a guard | Data foundation, with the data layer's lint and tests | (1) Partial-index predicates are written with `sql` literals, **never `eq()`** (issue #4790 reproduces on 0.45.4): a test over the schema that fails on `eq(` inside an index `.where(`, and the drift prongs of N55 already fail on the placeholder when the migration is generated. (2) `citext` would need a hand-written `CREATE EXTENSION` migration ahead of the table: nothing to build unless `citext` is chosen (the owner chose `lower(email)`, N66). (3) **`SET LOCAL` for `lock_timeout`, never a plain `SET`**, and (4) **no session-level advisory lock with a pool** (`pg_advisory_lock`, `pg_advisory_unlock`): one lint or test rule over the SQL in `packages/db` that bans both, with a violating fixture for each. (5) `drizzle-kit push` stays forbidden: **already enforced** by `tools/test/no-drizzle-push.test.ts` (note N56), with a second piece of evidence in N57 |
| **The real route registry and the organization group, from the Fastify spike** (notes N67 and N68, candidate amendment A14) | There is no authorization module and no route table yet, and `buildApp` registers `/health` itself | Authorization foundation (Teams) | The registry hook is installed **before any route is registered** (so `buildApp` is restructured); route-registering plugins are `async` functions, with a test or lint rule (a callback-style plugin turns a throw into an uncaught exception); every route declares one policy (`public`, `authenticated` or `organization` with a permission), and a missing or malformed one is refused at registration **and** by a CI test over the list; the registry expands method arrays and HEAD, and decides what to do with OPTIONS and `all()` (flagged until deliberately allowed); the organization group is one plain `async` plugin with an **`onRequest`** membership hook (not `preHandler`), one lookup, one 404 for a non-member and an unknown organization; the three-way registry check (under the prefix, organization-scoped, through the group) and the leak suite generated from the registry; the lint rule against casting to the verified-context type |
| **Stripe SDK to `dependencies`, and the webhook route's error handling** (notes N69, candidate amendment A15) | `stripe` is a dev dependency of `apps/api` (added for the spike); the webhook route is spike code | Stripe step (Money and ship) | `stripe` moves from `devDependencies` to `dependencies` of the package that owns the Stripe module (and a boundary rule keeps the SDK import inside it, ADR 0006); the real route keeps the raw-body parser scoped to its own plugin, catches the SDK's signature error and logs a fixed message only; the redaction extension of the earlier row gets a test that a `StripeSignatureVerificationError` reaching the global handler does not put the signature or the payload in the log (the spike's leaking control is the pattern); the 300-second tolerance and the future-timestamp limit are recorded |

### b4: api, worker, ops and web shells (2026-10-21)

Setup and the commands: [docs/local-development.md](local-development.md). Diagram of the dev request path (source: [docs/diagrams/dev-request-path.mmd](diagrams/dev-request-path.mmd), and the "what runs where" diagram there is updated):

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant V as Vite dev server<br/>127.0.0.1:5180
    participant A as API<br/>127.0.0.1:3100
    participant S as @saas/shared<br/>healthResponseSchema

    B->>V: GET / (the placeholder page, one origin)
    B->>V: GET /api/health (relative URL, same origin, so cookies stay same-site)
    V->>V: proxy rule for /api: remove the prefix, changeOrigin off
    V->>A: GET /health (Host 127.0.0.1:5180 is kept)
    A->>A: log the request without its query string
    A->>S: build the body with the schema
    A-->>V: 200 {"status":"ok"}, cache-control no-store
    V-->>B: 200 {"status":"ok"}
    B->>S: fetchHealth parses the body with the same schema
    B->>B: the page shows "API status: ok"

    alt the API is down or answers non-2xx
        V-->>B: an error status
        B->>B: fetchHealth rejects, the page shows "API status: unreachable"
    end

    Note over V,A: Production must do the same: a reverse proxy removes /api, because the API has no /api prefix (ADR 0011 paths start at /organizations/...).
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N28 | **API shell.** Fastify 5.12.7 with `GET /health` only: liveness, no database, no body validation. `buildApp()` builds the app without listening, so tests call it in-process with `app.inject`; the log stream is an injected seam. There is **no route-registration architecture, no Fastify-Zod type provider, no CORS plugin and no helmet**. It listens on `127.0.0.1` unless told otherwise, and `trustProxy` is off. | The route registry is decided in the runnable spike (assumptions 14, 37 and 15). Listening on every interface and trusting a proxy are deployment choices, made in the final phase with the same-site decision. | The spike; the hosting step. |
| N29 | **Logging and redaction.** Fastify's built-in pino logger, structured. Redaction has **two layers, each proven against the real log output**: a deep walk (pino `formatters.log`) that redacts any key containing `password`, `token` or `secret` and the headers `authorization`, `cookie` and `set-cookie`, at any depth, including properties on an Error; and pino's `redact` paths for `req.headers` and `res.headers`, a guard for any serializer that later logs headers (Fastify's default one logs none). **Found while running it: Fastify logs the full request URL, query string included**, so a reset or invite token in a link would reach the log and key-based redaction cannot see it. A request serializer now logs `/path?[query omitted]`. Five deliberate breakages of these protections each made 1 to 4 API tests fail, and the originals were restored byte for byte. Reading the real log output also showed that a first version logged every error's type as "Object" (the copy of an Error was a plain object); the copy now keeps the error's prototype, and a test covers a TypeError and a custom class. **Limits:** redaction is by key name, so a secret inside a message string or under an innocent key is not caught; the walk leaves class instances to pino's serializers. | A log is where a secret most often leaks, and both of those paths (headers, URLs) are ones the default configuration does not protect. | Auth step: tokens exist; re-check every logged field. |
| N30 | **Error handler.** One global handler. A 4xx keeps its status and gets a **static** message from a table (an error's own message is never sent); every other status becomes a generic 500. The body is `{ error: { code, message }, requestId }`. The full error, with its stack, goes to the server log (redacted), and `requestId` ties the response to that line. Unknown routes get the same body. Tested by throwing on purpose: the response holds no stack, message, path or secret, and the log holds the full error with its secret property redacted. | A client must learn nothing about the server's internals, and an operator must learn everything. | Validation errors need a body the client can act on (the Zod step). |
| N31 | **Graceful shutdown.** `createShutdown` closes once, bounded by `SHUTDOWN_TIMEOUT_MS`, and exits 0 on a clean close and 1 on a failure or timeout; a second signal is ignored. Exit codes: 0 done, 1 failure, **78 invalid configuration** (api and worker), **64 wrong command line** (ops). It is tested directly with a fake clock and an injected `exit`, never with real signals. **It is duplicated in `api` and `worker`** (identical code and tests) because `packages/shared` may not hold server code and a shared server package needs an ADR 0007 amendment (note N8's rule). **Windows cannot show the real-signal path:** `taskkill` and `process.kill("SIGTERM")` end a Node process without running handlers; Ctrl+C reaches them. | Deterministic tests (ADR 0008 rule 3). | A Linux CI job can send real signals (b5), or the duplication grows. |
| N32 | **Worker shell.** No pg-boss. It validates its environment, logs its startup, waits on a placeholder keep-alive timer, and stops cleanly. **Its logger is a small structured one (about 70 lines) without redaction**, because no ADR names a logging library for the worker and `pino` is not a declared dependency (the API gets pino through Fastify): it logs fixed messages only and serializes an error as type, message and stack, never its other properties. **Known gap: the worker has no redaction.** | Adding `pino` needs the owner's approval (the dependency rule). | The jobs-and-email step: one shared, redacting logger, and the `pino` question asked then. |
| N33 | **Ops shell.** `ops help` prints the usage (exit 0); no command or an unknown one prints it to standard error (exit 64). `migrate`, `partitions` and `erasure` are listed with the one credential each will need; **each exits 1 with "not implemented yet"**, so a pipeline that calls one before it exists stops. The CLI never reads the environment, so no command can hold a credential it does not use. | Least privilege (ADR 0007 amendment), and failing loudly. | The migrate command (step c2); erasure and partitions in the Teams phase. |
| N34 | **Web shell.** React 19.3.1 and Vite 8.3.4 with `@vitejs/plugin-react` 6.1.2, a placeholder page with **no styling and no design decisions** (rule 11: `docs/design-principles.md` does not exist yet) that calls `/api/health` and parses the answer with the shared schema. **The dev proxy sends `/api` to the API with the prefix removed**, so the browser sees one origin (ADR 0003); `changeOrigin` is off so the API sees the browser's own Host and Origin, which the CSRF defence will compare; the server binds `127.0.0.1` with `strictPort`. **A production reverse proxy must remove `/api` the same way**, because the API has no prefix (ADR 0011 paths start at `/organizations/`). The browser URL is relative, never absolute (ADR 0007). Two tsconfig projects: the app has the DOM and **no Node types** (a `process.env` access does not compile, shown), and a node project holds `vite.config.ts`, `vite.env.ts` and the tests, which run in the node environment with no jsdom. `vite.config.ts` is now type-checked; other config files still are not (note N23). | ADR 0003, ADR 0007. Importing `vitest` in a file of the app project would have pulled Node types into browser code. | The design foundation; the hosting step. |
| N35 | **Dev workflow and build state.** `pnpm dev` runs `tsc -b`, then in parallel: one `tsc -b --watch` for the whole solution (hosted in `tools/`, because several per-package watchers would write the same `dist/`), `node --watch --env-file-if-exists=../../.env` on the compiled output of api and worker, and `vite`. **`noEmitOnError` works live:** a type error emitted nothing and the running API kept the old code until the fix. **Found: `tsc -b` skips a project whose `tsbuildinfo` is newer than its inputs without checking that the output files exist**, so deleting only `dist/` broke the next build with "cannot find module". Each project now keeps its build state inside its output folder (`dist/.tsbuildinfo`, `build/tsc/.tsbuildinfo`), so deleting `dist/` is a full reset (shown by hand: delete only the `dist` folders, rebuild, and everything is back; there is no automated test for it). App tsconfigs now use `rootDir: "."` and include `test/`, so tests are type-checked and output is at `dist/src/main.js`. | Option A of note N3 (compiled packages) makes a stale or missing `dist/` the main failure mode; this removes it. | The dev friction becomes a real cost (Turborepo or source exports). |
| N36 | **Ports and environment.** API `127.0.0.1:3100`, web `127.0.0.1:5180`, defined once in `packages/shared` and used by the API and by the web dev proxy. They avoid 3000 and 8080. `packages/shared` also exports the port, host and shutdown-timeout fragments and the health schema. A `.env` made before these variables still works. The web dev server reads three variables and never a database URL (tested). | Non-conflicting defaults that cannot drift apart. | A port clashes on a real machine. |
| N37 | **pnpm's release-age safeguard.** `pnpm add vite@8.3.5` **silently edited `pnpm-workspace.yaml`**, adding `vite@8.3.5` to `minimumReleaseAgeExclude`, because that version was five hours old. I reverted the file and pinned 8.3.4, which is 13 days old. Every other new dependency is older than a week. | A new release is the riskiest to install. A tool that exempts one on its own should be noticed, and `pnpm-workspace.yaml` is checked after every `pnpm add`. | A newer version is needed. |
| N38 | *Superseded by the assumption table, updated in b6.* **Assumption status after b4** (the table cells are updated in the b6 rewrite). **20** (a Vite dev proxy makes the API same-origin; the Node LTS works with the chosen tools): observed locally with `curl` through the dev server and the API's own log, **not with a browser, and cookies are untested** (no cookies exist yet). **22** (Fastify in-process): the first half is proven, a request with no listening port; "with a real database and pg-boss alongside" is not. **15** (Zod with Fastify): not tested, no type provider was added. **6** (raw body for Stripe): not tested, it belongs to the spike. | Honest scope: what was run, and what was not. | b5 (CI), the spike. |


### b5: continuous integration (2026-10-21)

Workflow: [.github/workflows/ci.yml](../.github/workflows/ci.yml). Diagram (source: [docs/diagrams/ci-pipeline.mmd](diagrams/ci-pipeline.mmd)):

```mermaid
flowchart LR
    %% The pipeline of .github/workflows/ci.yml (b5, and sub-step D of the runnable spike: PostgreSQL for the tests). Dashed = not built yet or not configured yet.
    trigger(["push to main, or a pull request<br/>read-only contents, no secrets<br/>a newer run cancels the older one"])

    subgraph check["job: check (ubuntu-24.04, 15 min)"]
        direction TB
        pg["postgres:18.6-trixie service<br/>health check, must report 18.x<br/>published on 5432, fake credentials"] --> c1["pnpm install --frozen-lockfile"] --> c2["pnpm lint<br/>ESLint + Prettier check"] --> c3["pnpm typecheck"] --> c4["pnpm build"] --> c5["pnpm test<br/>includes the lint-fixture meta-tests and the database tests<br/>MIGRATION_DATABASE_URL in this step only"]
    end

    subgraph guard["job: guard (its own job)"]
        direction TB
        gpg["the same postgres service as check"] --> g1["pnpm install --frozen-lockfile"] --> g2["pnpm test<br/>writes the JSON reports<br/>MIGRATION_DATABASE_URL in this step only"] --> g3["pnpm guard<br/>no protected test skipped"]
    end

    subgraph signals["job: signals (Linux only, no skip)"]
        direction TB
        s1["pnpm install --frozen-lockfile"] --> s2["pnpm signals<br/>real SIGTERM and SIGINT to the compiled<br/>api and worker: exit 0; bad config: exit 78"]
    end

    trigger --> check
    trigger --> guard
    trigger --> signals

    gate{"all jobs green?"}
    check --> gate
    guard --> gate
    signals --> gate
    gate -->|"yes"| ok["checks pass"]
    gate -->|"no"| stop["checks fail"]

    required["required status checks<br/>NOT configured: repository settings<br/>are the owner's, nothing here changes them"]:::todo
    ok -.-> required
    e2e["e2e job (Playwright)<br/>not implemented, and no placeholder job:<br/>a skipped job looks like a pass"]:::todo
    e2e -.-> gate

    classDef todo stroke-dasharray: 5 5
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N39 | **GitHub Actions is the CI platform.** A decision note, not an ADR: it is reversible and has no architecture impact (the owner's rule: decision notes for small reversible choices, ADRs for architecture). The coupling is one workflow file; the same commands (`pnpm lint`, `typecheck`, `build`, `test`, `guard`, `signals`) run anywhere. | The repository is on GitHub. **Strongest argument against:** a third-party action is code that runs with the job's permissions, and the workflow syntax is vendor-specific. Both are limited below: first-party actions only, pinned by commit, read-only contents, no secrets. | The code moves off GitHub, or CI time becomes a cost. |
| N40 | **Workflow policy.** Triggers: push to `main` and pull requests (never `pull_request_target`). Read-only contents at the top level, no secrets, no token use, no `continue-on-error`, **no `if:` on any job** (a skipped job looks like a pass). A concurrency group cancels a superseded run. Every job has `timeout-minutes` and a pinned runner image (`ubuntu-24.04`, not `latest`). Checkout uses `persist-credentials: false`. Node comes from `.node-version` and pnpm from the `packageManager` field. Installs use `--frozen-lockfile`. **No dependency cache** (`setup-node` caching is off explicitly): it adds a poisoning surface for a saving that is not needed yet. pnpm's release-age safeguard is untouched. | The owner's decisions for b5. | CI time hurts (then add a cache deliberately). |
| N41 | **The `signals` job and script.** `pnpm signals` (`tools/src/signals`) starts the **compiled** api and worker as real processes, waits until each is up (the API also answers `/health`), sends a real **SIGTERM** and then a real **SIGINT**, and expects each to exit by itself with code 0 within 10 s after logging that it shut down through its handler. It then starts each with an invalid `RUNTIME_DATABASE_URL` and expects **exit 78**, the variable named and the value never printed. **It needs Linux:** on any other platform it exits 2 with a clear message and is not behind a skip condition (a unit-tested function decides, so it can never look like a pass). Run on this Windows machine it exits 2 (shown). | Only a real signal proves the compiled processes exit through the shutdown function that the unit tests cover (note N31). | A Linux-only constraint becomes a problem for the owner's setup. |
| N42 | **PostgreSQL service in the `check` job.** The exact tag of `compose.yaml` (`postgres:18.6-trixie`), a health check and fake credentials. The log shows the version without a new dependency, with the runner's own `docker`: `docker exec` runs `SELECT version()` and `SHOW server_version_num` in the service container, and the step **fails unless the server reports 18.x**. No test uses the database yet. A test compares every `postgres:` tag in the workflow with `compose.yaml`. `guard` and `signals` have no service; `guard` gets one when tests start using the database, because it runs the same tests. **Done in sub-step D of the runnable spike (note N65): `guard` has the same service.** | Assumption 25 needs the same major in CI as on the development machine, and a pinned tag is not proof that the server is that version. | The tests start using the database (step c2), or the hosting step changes the major. |
| N43 | **Playwright is a comment, not a job.** The workflow describes where an `e2e` job will go (a fourth job, after `signals`, its own job as ADR 0008 says). No placeholder job exists, and a test fails if one appears: a job with a skip condition looks like a pass. | ADR 0008: a small Playwright suite in a separate job, required for merge, once the UI has real flows. | The design foundation and the auth step. |
| N44 | **The workflow has its own tests.** `tools/test/ci-workflow.test.ts` (22 tests) reads the file as text and fails if a policy above is weakened: pinned first-party actions at one SHA each, permissions, no secrets, no skip conditions, `persist-credentials`, frozen installs, no release-age bypass, the Postgres tag against `compose.yaml`, the job commands in order, no Playwright job. **Twenty deliberate weakenings** of the workflow were each caught (1 to 7 failing tests), and the file was restored byte for byte. | A CI file that nobody tests is a guardrail that can be removed in a pull request without anything failing. Text matching is weaker than a YAML parser, which would be a new dependency. | A YAML parser becomes acceptable. |
| N45 | **What was proven before the first push, and what was not.** *Proven:* in a pinned Linux container (`node:24.22.0-trixie-slim`, digest `sha256:a6155384446670e9719bdc4fd0ebe4d4b29fb32a8d6aa523da3547a6cfbcf22c`, `CI=true`), on a **copy** of the repository (the repository mounted read-only, `node_modules`, `dist`, `.git` and `.env` excluded), the whole flow passes: frozen install, `lint`, `typecheck`, `build`, `test` (106 tools tests, 69 api, 19 worker, 18 web, 14 ops), the same totals as on the Windows machine, `guard` and `signals` (SIGTERM and SIGINT exit 0 in 4 to 14 ms across two runs; exit 78 on bad configuration). The host's `node_modules` was fingerprinted before the container runs: it was identical right after the first run, and after the second the only differences are pnpm's task-run state and the vitest cache written by host-side runs, with nothing modified under `node_modules/.pnpm` (the packages) and no Linux binary in it. The PostgreSQL step's script was extracted from the workflow and run against local containers: it prints `PostgreSQL 18.6` and fails for two containers, none, or a non-18 number. *Not proven:* that GitHub runs the workflow. The first run will show whether `pnpm/action-setup` installs pnpm 12.14.0 from `packageManager`, `setup-node` reads `.node-version`, and the service container is found. **No workflow linter was run** (it would download a tool): options are listed in the b5 summary. **Repository settings are the owner's and unchanged: required status checks are not configured, so a red job does not block a merge, and no Dependabot exists, so the action pins are updated by hand** (procedure below). | Honest scope: what was run, and what only GitHub can show. | The first CI run. |
| N46 | *Superseded by the assumption table and the First CI run record, updated in b6.* **Assumption status after b5** (the table cells are updated in the b6 rewrite). **19** (a violating fixture fails CI): the `check` job runs lint and the meta-tests, and the CI half is proven by the first run. **21** (skipped-test detection in CI): the `guard` job exists; same. **25** (a PostgreSQL of the same major on the development machine and in CI): the CI half is the service container and its version step; proven by the first run. **18, 20, 22:** unchanged (note N38). | A runtime claim is closed only when proven where it matters. | The first CI run. |

**The pinned actions.** Each SHA is the **commit** of the release tag, read from the official repository with `git ls-remote https://github.com/<repo>.git refs/tags/<tag> refs/tags/<tag>^{}` and confirmed with `https://api.github.com/repos/<repo>/commits/<tag>`. Each action's `action.yml` was read at that commit (`https://raw.githubusercontent.com/<repo>/<sha>/action.yml`). All three run on Node 24, and none is younger than a week.

| Action | Version | Released | Commit SHA | Note |
|---|---|---|---|---|
| `actions/checkout` | v7.0.1 | 2026-07-20 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | `persist-credentials` defaults to `true`, so the workflow sets `false` |
| `actions/setup-node` | v7.1.0 | 2026-10-08 | `949feb2413d6458794dcd2491c4babbbce0c15c1` | automatic caching applies only when `packageManager` is npm; switched off explicitly anyway |
| `pnpm/action-setup` | v6.1.0 | 2026-09-05 | `ea17c68df8912ef543352723c149a84f56e3d413` | **an annotated tag**: the tag object is `d9184bf…`, the commit is `ea17c68…`; the commit is what must be pinned. Its commit message: "support pnpm v12" |

**To update a pin:** read the new release on the official repository, resolve its tag to a **commit** (dereference an annotated tag with `^{}`), check the `action.yml` at that commit, change the SHA and the version comment in **every job** (`ci-workflow.test.ts` fails if the three jobs disagree), and run `pnpm test`.

### b6: README and setup notes (2026-10-21)

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N47 | **Code, config and CI go on a branch and a pull request, and CI must pass before the merge. Docs-only changes may go straight to `main`** (CLAUDE.md rule 13). If a change is not clearly docs-only, it goes through a pull request. A decision note, not an ADR: it is a working rule, reversible, with no architecture impact. | From b5 the flow exists and is proven once: pull request #1, a squash merge (the b5 commit), CI as the check. A documentation change cannot break the build, because no test reads the documentation. **Strongest argument against:** for a one-person project a pull request is ceremony, and "CI must pass before the merge" is only a habit unless the owner makes `check`, `guard` and `signals` required status checks in the GitHub settings, which this repository does not change. | A test starts reading documentation (for example a diagram-sync test), so docs-only stops being safe; or the checks are made required. |
| N48 | **The README is the public description of the project**, kept short (about 100 lines) and honest. Its status table is updated in the same commit that changes what is built (CLAUDE.md rule 12). It makes no claim for anything unbuilt, and it states what the brief requires: JWT access tokens with refresh-token rotation are **not built** (sessions, ADR 0003), Stripe will run in **test mode only**, and no deployment exists. One CI status badge, nothing else. It embeds a copy of the workspace diagram, which must stay identical to `docs/diagrams/scaffold-workspace.mmd` (checked by hand so far, no automated test). | The brief's README constraint (ADR 0003 and ADR 0006) and the owner's wish for no marketing language. **Strongest argument against rule 12:** it is one more file to keep in step, with the same drift risk as the diagrams. | An automated check of embedded diagram copies exists (listed as proposed in the landing table). |
| N49 | **The brief was rewritten to describe what was built.** The build order now marks (a) and (b) done, lists the six sub-steps and adds step (c2). "The scaffold, as built" holds the structure listing (including `tools/`) and the original plan against what happened. No decision note was deleted; those that a later note replaced are marked **Superseded**: N3 (its dev workflow, by N35), N6 (by the current state), N13 (its config, by N20), N15, N25, N38 and N46 (by the assumption table), N23 (its config-file part, by N34). Stale step names were updated in the verification tables: the "Verify in" cells of assumptions 3, 6, 14, 15, 24, 28 and 37, the runtime-proof cells of the documentation pass for 6, 14 and 37, and the steps of S8 to S10. The ADR constraint bullets were **not** rewritten (they mirror the ADRs); a pointer above them says how to read the word "scaffold". | The brief is the single place a reader looks for the plan. | A later step changes what the scaffold means. |
| N50 | **First CI run on PR #1: reported green by the maintainer, not read by Claude Code.** It is recorded under the assumption table as reported, with exactly the four things the maintainer named (pnpm from `packageManager`, Node from `.node-version`, the service container found, Postgres 18.x). It supports the CI half of assumptions 19, 21 and 25 as reported, and it does not show that CI turns red on a violation. | Nothing is marked proven that Claude Code did not prove or read. | The first deliberately failing pull request, or when Claude Code reads a run. |
| N51 | **One-time history rewrite on 2026-10-22: the commit messages on `main` lose their AI attribution trailers, and commits carry no AI attribution from now on** (CLAUDE.md rule 14). 23 commits were rewritten and only the messages changed: 12 of them had a `Co-Authored-By: Claude` line (11 in that spelling, 1 lowercase on the squash-merge commit of pull request #1), and those 12 now consist of the subject and nothing else. The other 11 messages, every tree, and every author, committer and date are unchanged. The README line "Built with Claude Code" (its note at the top) is the credit, and it appears exactly once. The rewritten history replaces `main` on the remote with one `git push --force-with-lease origin main`, approved by the owner as the single exception to the rule against force-pushing. The exception ends with that push. A local-only branch, `backup/pre-trailer-cleanup`, holds the old history and is never pushed. **Consequences, stated plainly:** (1) every commit SHA from the first commit onward changed, so the brief now cites steps by name and not by SHA; (2) the squash-merge commit of pull request #1 was signed by GitHub and showed "Verified", and its rewritten counterpart is unsigned, so the badge is lost; (3) the old commits stay reachable on GitHub by SHA through the refs of pull request #1 and through the remote branch `origin/ci/pipeline`, which the owner deletes by hand in GitHub, and **no purge was requested** from GitHub Support. **Strongest argument against:** rewriting published history is a habit to avoid, it breaks every existing clone, and here it is mostly cosmetic, because the trailers stay reachable on GitHub and the README already credits the tool. | The owner wanted the commit log to show only their own messages, with the credit in one honest, visible place instead of in trailers. The rewrite is safe to do once because the repository is a one-person project, and it was proven message-only by seven checks (empty diff against the backup, zero attribution lines, equal count and subjects, equal tree hashes, 11 messages byte-identical, 12 messages equal to the old subject plus one newline, equal author and committer names, emails and dates). | Another person clones or forks the repository (no further rewrite then), or the old commits must be purged from GitHub (a separate request to GitHub Support). |

## Runnable spike decision notes (step c)

Small, reversible choices made while running the spike are recorded here as dated **decision notes**, in the same way as the scaffold notes above. The decision notes record what each sub-step did and found; the assumptions table and the spike checklist are updated with the final status of each assumption in sub-step G of this step.

### Sub-step B: Drizzle, migrations and the dependency policy (2026-10-22)

Source of the diagram: [docs/diagrams/spike-migration-drift.mmd](diagrams/spike-migration-drift.mmd). Keep the two in sync. Rendered with mermaid-cli 11.4.2 (run offline from npm's cache) and viewed on 2026-10-22; the embedded copy was compared with the file.

```mermaid
sequenceDiagram
    %% Runnable spike, sub-step B: how the migration drift check and the PARTITION BY exclusion work.
    %% Source of the diagram embedded in docs/project-brief.md (decision note N55). Keep the two in sync.
    autonumber
    participant T as Test (Vitest)
    participant K as drizzle-kit
    participant F as Committed schema.ts and migrations
    participant P as Throwaway PostgreSQL 18 database

    Note over T,P: Prong 1, generate never connects: schema.ts against the migration snapshots
    T->>F: copy the migrations folder to a scratch folder
    T->>K: generate, with the scratch folder as its output
    K->>F: read schema.ts and the latest snapshot
    alt they agree
        K-->>T: "No schema changes", no new file
    else schema.ts changed and no migration was written
        K-->>T: a new migration appears in the copy, the check fails
    end

    Note over T,P: Prong 2, the SQL really applied, against an expected catalog
    T->>P: CREATE DATABASE spike_random
    T->>P: runMigrations (reviewed SQL, in journal order)
    T->>P: read tables, columns, constraints and indexes from the catalog
    alt the dump equals spike/expected-catalog.txt
        Note over T,P: pass
    else a migration was edited by hand
        Note over T,P: fail, and generate could not have seen it
    end

    Note over T,P: The hand-written PARTITION BY table (not in schema.ts)
    T->>K: push with tablesFilter "!spike_audit_like*"
    K->>P: read the tables, ignoring the filtered ones
    K-->>T: "No changes detected", the table and its row stay
    T->>K: negative control, push without the filter
    K->>P: DROP TABLE of each partition
    K-->>T: partitions and their rows are gone
    T->>P: DROP DATABASE spike_random WITH (FORCE)
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N52 | **No dependency may run an install-time build script.** `pnpm-workspace.yaml` has `allowBuilds: { esbuild: false }`, written by `pnpm approve-builds '!esbuild'`, covering the three esbuild versions that `drizzle-kit` pulls in (0.18.20 through the deprecated `@esbuild-kit` loader, 0.25.12 directly, 0.28.2 through `tsx`). The owner chose to deny. A policy test, `tools/test/pnpm-policy.test.ts`, fails if any entry is not exactly `false`, or if `dangerouslyAllowAllBuilds`, `strictDepBuilds: false`, `onlyBuiltDependencies` or a `permissions` block appears. **Any future allowance needs a decision note here and a visible change to that test.** | **Evidence.** The lockfile at the start of the step had no esbuild. Adding `drizzle-kit` made `pnpm add` and a plain `pnpm install --frozen-lockfile` fail with `ERR_PNPM_IGNORED_BUILDS`, so CI would have gone red until a decision was recorded. The script is `node install.js` and only prepares the platform binary, which arrives anyway through the `@esbuild/win32-x64` optional package: esbuild 0.25.12 transformed TypeScript without the script, `drizzle-kit --version` ran, and a real `drizzle-kit generate` passed both on Windows and in the pinned Linux container (Node 24.22.0, frozen install exit 0, `pnpm-workspace.yaml` unchanged by the install). The policy test has 18 checks with negative controls, and two mutations of the real files (esbuild set to `true`; a second `pg` in the lockfile) each turned the matching test red and were restored byte for byte. `pnpm audit` after the installs: 1 moderate advisory (GHSA-67mh-4wv8-2f99, esbuild at most 0.24.2, a development-server issue) in esbuild 0.18.20 via `drizzle-kit > @esbuild-kit/esm-loader`; `pnpm audit --prod` finds nothing. **Accepted risk (owner's decision, 2026-10-22), not fixed:** the advisory is accepted because (1) it is development only, (2) it is reached only through `drizzle-kit`'s deprecated `@esbuild-kit/esm-loader`, (3) `pnpm audit --prod` is clean, and (4) it concerns esbuild's development server, which is never run: no script in the repository starts it, and a search of `@esbuild-kit/core-utils`, `@esbuild-kit/esm-loader`, `tsx` and the bundled `drizzle-kit` found no call to esbuild's `serve`. **Revisit when `drizzle-kit` drops the deprecated loader**, which removes esbuild 0.18.20 from the tree; until then every `pnpm audit` run re-reads it, and a `pnpm audit --prod` gate in CI is in the guardrail landing table for the hardening step. **Strongest argument against:** a skipped install script can leave a package half set up in a way that only shows at runtime; the proof covers the esbuild paths `drizzle-kit generate` and `push` use on two platforms, not every possible use of esbuild. | `drizzle-kit` drops the deprecated loader (the 1.0 line may), or a dependency that needs a build script is wanted. |
| N53 | **Driver: node-postgres (`pg` 8.23.1), exact.** Chosen by the owner over postgres.js. A test, `tools/test/pnpm-policy.test.ts`, asserts that `pnpm-lock.yaml` contains exactly one version of `pg`, with a negative control (a lockfile copy with a second version is rejected) and a mutation of the real lockfile that turned the test red. | `pg-boss` depends on `pg ^8.23.1`, so one driver serves both, and the pg-boss Drizzle adapter was written for the `{ rows }` result shape that node-postgres returns (pg-boss issue #852, a crash with postgres.js, came from a flat array result). **Strongest argument against:** because we pin `pg` exactly and pg-boss uses a range, a later pg-boss release that raises its minimum above our pin would silently install a second copy of `pg`, so Drizzle and pg-boss would run on different driver versions. The lockfile test is the guard. Drizzle issue #6241 (a pooled client leaks when `BEGIN` fails on node-postgres) was closed on 2026-10-21 and no stable release has followed; sub-step D tests for a leaked connection. | A pg-boss upgrade; the Drizzle release that carries the #6241 fix. |
| N54 | **Layout of the spike inside `packages/db`.** Throwaway code lives in `packages/db/spike/` (the two-table schema, the kit configuration, the migrations in `spike/drizzle/`, `expected-catalog.txt`) and is exported by nothing. `src/` holds only `runMigrations` (the real function that `apps/ops` will call in step c2). `src/` never reads an environment variable; the test helpers in `test/support/` do (`MIGRATION_DATABASE_URL`, loaded from `.env` when not set). Tests that need PostgreSQL create a throwaway database named `spike_<random>`, drop it afterwards, and **fail with a message that names the fix when the database is unreachable; they never skip** (shown by stopping the container: 9 failures, each with the message). `assertSpikeDatabaseName` makes the migrate and drop helpers refuse any other name, so `saas_dev` cannot be touched (shown: exit 64). `packages/db/tsconfig.json` now has `rootDir: "."` like the apps, so tests are type-checked, and the package export points at `dist/src/index.js`. **`@types/node` 24.19.2 was added to `packages/db`:** the same pin as the other workspaces, needed by the test helpers, and **not on the approved list, so the owner is asked to confirm it.** `drizzle-orm` records applied migrations in the `drizzle.__drizzle_migrations` table of a `drizzle` schema, created by the migrating role: the classification test must treat it as infrastructure when the real tables arrive. | Throwaway code must be easy to delete: the data-and-tenancy step starts from an empty migration baseline and removes `spike/`. | Step c2 (real roles, template database) and the data foundation. |
| N55 | **The migration drift check has two prongs, and `tablesFilter` protects `push`, not `generate`.** *Finding 1:* `drizzle-kit generate` compares `schema.ts` with the migration snapshots and **never connects to the database**, so "migrate a fresh database, then run `generate`" alone cannot see a migration whose SQL was edited by hand. Prong 1 runs `generate` on a copy of the migrations folder and fails if a file appears (negative control: a column added to a copy of the schema without a migration). Prong 2 dumps tables, columns, constraints and indexes of the migrated database from the catalog and compares them with `spike/expected-catalog.txt` (negative control: a migration copy with `varchar(10)` instead of `text` gives a different dump, and prong 1 stays green, which is why both are needed). The dump leaves out `NOT NULL` constraint rows, which PostgreSQL 18 lists and 17 does not, so the file should also hold on 17 (note N10; not tested on 17). *Finding 2:* a hand-written `PARTITION BY` table, added with `drizzle-kit generate --custom`, is invisible to `generate` (a second `generate` afterwards says "No schema changes"). But **`drizzle-kit push` without a `tablesFilter` dropped the partitions of that table and the row in them** (it reads each partition as an ordinary table missing from the schema; it did not see the partitioned parent); with `tablesFilter: ["!spike_audit_like*"]` it reports "No changes detected" and the row stays. So the filter is needed for `push`, `pull` and `studio`, never for `generate`, and the pattern must cover the partitions as well as the parent. *Mutations of the real files, each caught and restored byte for byte:* a column added to `schema.ts` (5 tests red), a hand-edited migration (3 red), the filter removed (2 red). This is the evidence for candidate amendments A1 and A2. *Windows:* drizzle-kit globs the schema path, so a generated configuration uses forward slashes; `out` is resolved against the working directory. | `generate` is not a database check, and a destructive tool run against a database should be unable to see tables it cannot express. | The audit foundation writes the real partitioned tables; the data foundation adds a from-scratch migration check in CI; the Drizzle 1.0 line (S14). |
| N56 | **Never use `drizzle-kit push`.** It dropped the partitioned stand-in table in the spike (N55): without a `tablesFilter` it removed both partitions and the rows in them. Schema changes go only through reviewed SQL migrations and `runMigrations`; the only kit commands in scripts, workflows and documentation are `generate` and `generate --custom`. A policy test, `tools/test/no-drizzle-push.test.ts`, fails if a `package.json` script (the root and every workspace), a workflow file or a command in Markdown (code blocks, and prose that does not itself forbid it) runs `drizzle-kit push`, in every spelling it matches (`npx`, `pnpm exec`, options before the subcommand, `push:pg`, a direct call of `bin.cjs`). Negative controls: the real `packages/db/package.json` with a `db:push` script, the real workflow with a push step, the README with a fenced command, an instruction in prose, and a push hidden after `&&`; and three mutations of the real files (a `db:push` script in `packages/db/package.json`, a push step in the workflow, a fenced command in the README), each of which turned the matching test red and was restored byte for byte. | A command that diffs a live database against a schema file is unsafe wherever the schema file cannot express every table, and ours cannot (ADR 0010's partitioned tables). The `tablesFilter` reduces the risk, but it is a filter someone has to remember. **Known limits:** (1) the spike's own test runs `push` on purpose, against a throwaway `spike_*` database only, as the negative control that proves the filter is needed; (2) a text check cannot see a command built at run time; (3) in Markdown, a line that mentions the command and also contains a word such as "never" or "dropped" is read as a prohibition, so a careless sentence could slip through. **Strongest argument against a ban:** `push` is convenient for throwaway local databases. The answer is that `migrate` on a throwaway database is just as quick here (a few hundred milliseconds in the spike's tests) and keeps the reviewed SQL as the only way the schema changes. | The Drizzle 1.0 line changes how `push` treats tables it cannot express (S14), or a real need for `push` appears. |

### Sub-step C: constraints, case-insensitive email and advisory locks (2026-10-22)

Source of the diagram: [docs/diagrams/spike-advisory-lock.mmd](diagrams/spike-advisory-lock.mmd). Keep the two in sync. Rendered with mermaid-cli 11.4.2 (offline) and viewed on 2026-10-22; the first render caught a semicolon in a message label, which Mermaid reads as a statement separator.

```mermaid
sequenceDiagram
    %% Runnable spike, sub-step C: how the advisory-lock tests coordinate two connections without sleeping.
    %% Source of the diagram embedded in docs/project-brief.md (decision note N59). Keep the two in sync.
    autonumber
    participant T1 as Transaction 1 (connection A)
    participant PG as PostgreSQL
    participant T2 as Transaction 2 (connection B)
    participant P as Probe (connection C)

    T1->>PG: BEGIN, select pg_advisory_xact_lock(key)
    PG-->>T1: granted
    Note over T1: barrier "t1 holds the lock" is resolved
    T2->>PG: BEGIN, select pg_backend_pid()
    T2->>PG: select pg_advisory_xact_lock(key)
    Note over T2,PG: T2 waits inside PostgreSQL, not in the test
    loop until the server says so (a bounded count, no timer)
        P->>PG: is a backend waiting for an advisory lock it was not granted? (pg_locks)
    end
    PG-->>P: yes, T2's pid
    P->>PG: BEGIN, pg_try_advisory_xact_lock(key), ROLLBACK
    PG-->>P: false, the key is held by another connection
    Note over T1: barrier "t1 may end" is resolved
    alt T1 commits, rolls back, or fails with an error
        T1->>PG: COMMIT or ROLLBACK
        PG-->>T2: granted, the lock went with T1's transaction
    end
    T2->>PG: COMMIT
    P->>PG: pg_try_advisory_xact_lock(key)
    PG-->>P: true, nothing is held

    Note over T1,P: A separate scenario with lock_timeout, T1 holds the key again
    T2->>PG: set local lock_timeout = '150ms', then pg_advisory_xact_lock(key) while T1 holds it
    PG-->>T2: error 55P03, lock timeout, and T1 is untouched
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N57 | **Result: the constraints ADR 0001 and ADR 0007 rely on work through Drizzle, with three limits.** Every capability has a positive case, a negative case and a control (a weaker variant built only inside the throwaway database that must let the bad row through). *Composite foreign key* `(organization_id, id)`: a task and a note in the same organization are accepted; a task or a note pointing at another organization's parent is refused by the database (23503, `spike_tasks_project_fk`, `spike_task_notes_task_fk`), on `INSERT` and on `UPDATE`; a plain single-column foreign key (control) lets the same row in. `generate` wrote the parent's UNIQUE before the child's foreign key, including when both were created in one migration. *CHECK:* an invalid value is refused on `INSERT` and `UPDATE` (23514); without the constraint (control) it is accepted. *Per-organization unique:* the same name is allowed in two organizations and refused inside one (23505); a global unique (control) refuses the second organization too. *Partial unique index:* an open title is unique within a project, a finished one may repeat; a plain unique index (control) would refuse the finished duplicate. **Limits:** (1) the partial index predicate must be written with the `sql` template: written with `eq()`, `generate` emits `WHERE "spike_tasks"."status" = $1`, and PostgreSQL refuses to apply it (42P02), so issue #4790 reproduces on 0.45.4; (2) `drizzle-kit` never creates an extension, so `CREATE EXTENSION` is a hand-written migration whose place in the journal `generate` cannot check (emptying it makes the next migration fail with 42704 and `generate` stays silent); (3) **`drizzle-kit push` misreads composite foreign keys** (issue #6256 reproduces on 0.31.11): on a database that exactly matches the schema it proposes to drop and re-create `spike_tasks_project_fk`, `spike_task_notes_task_fk` and the unique constraints they depend on. In the run PostgreSQL refused the first statement (2BP01) so nothing changed, which is luck of statement order. That is a second reason for N56, and it means an introspection-based drift check (`pull` or `push`) cannot be trusted for composite keys: the two prongs of N55 stand. *Drift:* both prongs pass for every object above, and each has a negative control (a changed index predicate without a migration is seen by prong 1; an edited migration that dropped the `WHERE` is seen by prong 2 and not by prong 1). **Mutations of the real migration, each caught by the intended tests and restored byte for byte:** the composite foreign key removed (3 cross-organization tests and prong 2 red), the CHECK removed (1 and prong 2), the per-organization unique made global (1 and prong 2). | These are the guarantees the leak suite will rely on, so each had to be shown to fail without the constraint, not only to pass with it. | The data-and-tenancy step writes the real tables; the Drizzle 1.0 line (S14) for #4790 and #6256. |
| N58 | **Result: case-insensitive email, both ways, compared (for candidate amendment A13). Recommended: a unique index on `lower(email)`. Not decided: this is the owner's choice and needs an amendment to ADR 0002.** Both reject `ann@example.COM` after `Ann@Example.com` (23505), keep the case that was stored, accept a different address, and pass both drift prongs (the catalog dump gained an `extension citext` line for the second). **`lower(email)`:** the column is plain `text`; Drizzle writes the index as ``uniqueIndex(...).on(sql`lower(${t.email})`)`` and `generate` emits `USING btree (lower("email"))`; nothing is hand-written and nothing needs installing. Costs: (a) a plain equality lookup is case-sensitive and silently finds nothing (shown), so every lookup must be written `lower(email) = lower(input)`; (b) **insert-or-update by email cannot be written with Drizzle's `onConflictDoUpdate`**: an expression target throws a `TypeError` inside Drizzle, the plain column target fails in PostgreSQL with 42P10 (no matching unique constraint), `onConflictDoNothing()` with no target works, and the real upsert needs raw `sql` with `on conflict (lower(email))` (shown, it updates the existing row and keeps its stored case). **`citext`:** the column type is a five-line `customType`; `generate` writes it as `"citext"`; the extension needs its own hand-written migration before the table's; and every environment must allow it (`citext` is a trusted extension since PostgreSQL 13, so a database owner can create it, but this is **not tested with the real roles**, which arrive in step c2). Benefits: plain equality is already case-insensitive (shown) and `onConflictDoUpdate({ target: users.email })` works as written (shown, same row id, stored case kept). **Which is simpler:** `lower(email)` is simpler to install and migrate (no extension, no custom type, nothing hand-written, nothing to ask a hosting provider for), `citext` is simpler to use (ordinary queries and ordinary upserts). By the three criteria written in A13, `lower(email)` is simpler, so A13 applies as drafted. **Strongest argument against `lower(email)`:** the discipline moves into every query, and forgetting `lower()` fails silently as "user not found" instead of loudly; and the upsert needs raw SQL, which sits next to the raw-SQL ban of sub-step F. The mitigation is one data-layer function that owns the email lookup and the upsert, tested with a mixed-case input, and a raw-SQL allowlist entry for it inside `packages/db`. Not compared, because not run: index-only scans, `LIKE` and sorting behaviour, and non-ASCII case folding (`citext` uses the database locale, `lower()` the database's too, so the two may differ on some characters). | ADR 0002 allows either, and the choice changes the schema, every email query and the raw-SQL allowlist, so it is the owner's. | The data-and-tenancy step creates `users`; the owner decides A13. |
| N59 | **Result: a transaction-level advisory lock taken with plain SQL inside a Drizzle transaction works as ADR 0006 assumes, and `lock_timeout` aborts a waiting advisory lock.** Two real connections, barriers instead of sleeps, and a third connection that only observes. The test does not infer "blocked" from silence: it asks PostgreSQL, through `pg_locks`, whether the second backend is waiting for an advisory lock it was not granted, repeating that query until the answer is yes (a bounded count, no timer). Shown: (1) the second transaction waits on the same key until the first ends by `COMMIT`, by `tx.rollback()` or by a thrown error, then proceeds, and nothing is held afterwards; (2) a different key does not wait; (3) a read-modify-write under the lock ends at 2, and **without the lock (control) the same two transactions lose an update and end at 1**; (4) on a pool with one connection, a transaction-level lock is gone after commit; **a session-level `pg_advisory_lock` taken inside a transaction survives the commit and stays on the idle pooled connection (control)**, so it must never be used with a pool; (5) **`SET LOCAL lock_timeout` makes a waiting `pg_advisory_xact_lock` fail with 55P03 ("canceling statement due to lock timeout")**, the holder keeps the lock, and a plain session-level `SET lock_timeout` leaks to the next user of the pooled connection (control), so only `SET LOCAL` may be used. For ADR 0006 this means the short timeout it asks for is available, with the cost already named there: the waiting transaction holds a pool connection while it waits. **Mutations, each caught:** a lock helper that takes no lock (7 tests red, each at the 5 s test timeout), and one that takes a session-level lock (8 red). **Limit of that proof:** one failing test leaves a blocked transaction in the shared database, so later tests in the file also fail; those follow-on failures are not independent catches. Candidate guards for later: a lint rule or review check that bans `pg_advisory_lock` (session level) and plain `SET` in application SQL. | The advisory lock serialises per-subscription processing (ADR 0006 rule 4) and the last-owner rule (assumption 12), so the failure modes had to be demonstrated, not assumed. | The Stripe step (the real lock held across a network call); the orgs step (last-owner rule). |
| N60 | **No leaked connections, and stale throwaway databases are swept.** Every database test file ends by asking the server whether any connection to its throwaway databases is still open, and fails if one is, before it drops them (dropping with `FORCE` would hide the leak). Shown: a pool that ran failing, rolled-back and erroring transactions has no checked-out client afterwards; after `pool.end()` the server shows exactly the pool's connections gone; **a deliberately leaked client (control) is reported, and the finishing helper fails**. Found while running the mutations: a hung run leaves its throwaway database behind (two were left). The creation time is now part of the name, and the first database a test process creates drops any `spike_*` database that is older than an hour and has no session (a test shows it drops a stale one and leaves a fresh one and one in use). This does **not** cover Drizzle issue #6241 (a pooled client leaks when `BEGIN` fails): that is tested in sub-step D with the pg-boss transaction. | A leak is invisible until a pool runs dry, and a leftover database is invisible until the disk is. | Sub-step D (#6241); step c2 (per-file databases and cleanup in the real harness). |

### Sub-step D: pg-boss in one Drizzle transaction, a restricted role, and PostgreSQL in CI (2026-10-22)

Source of the diagram: [docs/diagrams/spike-enqueue-transaction.mmd](diagrams/spike-enqueue-transaction.mmd). Keep the two in sync. Rendered with mermaid-cli 11.4.2 (offline) and viewed on 2026-10-22. The CI diagram of the scaffold's b5 notes ([docs/diagrams/ci-pipeline.mmd](diagrams/ci-pipeline.mmd)) was updated in the same step as the workflow and its embedded copy replaced.

```mermaid
sequenceDiagram
    %% Runnable spike, sub-step D: a job enqueued in the same transaction as the business write (ADR 0005 rule 1).
    %% Source of the diagram embedded in docs/project-brief.md (decision note N61). Keep the two in sync.
    autonumber
    participant API as API handler
    participant Tx as Drizzle transaction (connection A)
    participant PG as PostgreSQL
    participant Boss as pg-boss (its own pool, connection B)
    participant W as Worker (connection C)

    API->>Tx: db.transaction(callback)
    Tx->>PG: BEGIN
    API->>Tx: insert the business row
    Tx->>PG: INSERT INTO business
    API->>Boss: enqueue(boss, tx, queue, payload)
    Note over Boss,Tx: boss.send(..., db: fromDrizzle(tx, sql)) runs its SQL through tx.execute, so it uses connection A
    Boss->>Tx: executeSql for the job insert
    Tx->>PG: INSERT INTO pgboss.job
    W->>PG: fetch(queue) on connection C
    PG-->>W: nothing, the job is not committed yet

    alt the callback returns and COMMIT succeeds
        Tx->>PG: COMMIT
        W->>PG: fetch(queue)
        PG-->>W: the job, exactly once
        W->>PG: complete(queue, id)
        PG-->>W: affected 1, state completed
    else the callback throws, tx.rollback() is called, a statement fails, or COMMIT itself fails
        Tx->>PG: ROLLBACK
        W->>PG: fetch(queue)
        PG-->>W: nothing, there is no job and no business row
    end

    Note over Boss,PG: Control: boss.send WITHOUT the db option uses connection B and commits at once, so the job survives a rollback and is visible before the commit
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N61 | **Result (assumption 1, checklist S1): a job enqueued through Drizzle's transaction is atomic with the business write, on pg-boss 12.38.0, drizzle-orm 0.45.4, pg 8.23.1 and PostgreSQL 18.6.** The helper is `enqueue(boss, tx, name, data, options)` in `packages/db/src/jobs/enqueue.ts`: it calls `boss.send(name, data, { ...options, db: fromDrizzle(tx, sql) })`, and its options type has no `db`, so a caller cannot enqueue on another connection (a compile-time assertion; changing the type to accept `db` made `tsc` fail). The permanent regression test is `packages/db/test/enqueue-transaction.test.ts` (10 checks); it reads the job table through a **third connection**, never through the transaction under test. **(a)** No job and no business row when the transaction ends by a thrown error, by `tx.rollback()`, or by a failing statement after the enqueue, **and when the COMMIT itself fails** (a deferred foreign key is checked at commit: error 23503, and nothing was visible before it). **(b)** A committed job exists exactly once, with its payload and state `created`, and is invisible to other connections until the commit. **(c)** Ten transactions are open at once (a barrier lets them all enqueue before any ends): the five that commit have one job each, and the ids equal what each transaction returned; the five that roll back have none. **Negative controls (the separate-connection control you asked for):** a job sent with `boss.send` and no `db` option commits on pg-boss's own pool, so it **survives the rollback and is visible before the commit**; the same check that finds no job in (a) finds that one. **Mutation of the real helper** (the `db` option not passed, so it enqueues on a separate connection): 6 of the 10 checks turn red, every rollback, failed-commit, visibility and concurrency check (`AssertionError: expected [ { …(3) } ] to deeply equal []`, with the surviving job in state `created`), the controls stay green, and the file was restored byte for byte. No connection is left open: pg-boss's own pool is closed with `stop({ close: true })`, and the finishing check finds none. **Limits:** the helper does not validate payloads yet (ids only, ADR 0005 rule 3, arrives with the first real job); `send` returns `null` when pg-boss declines to create a job (a singleton key) and the helper passes that on; only node-postgres was tested. Per ADR 0005 the spike's helper becomes the real enqueue module if the gate passes; the formal status of assumption 1 is set in sub-step G. | The whole of ADR 0005 rests on this claim, so the failure cases (a failed commit, a separate connection) were tested, not only the happy path. | A pg-boss, Drizzle or driver upgrade (the test is permanent); the first real job. |
| N62 | **Result (checklist S3 and the worker check): `schedule()` and `unschedule()` take part in the transaction on 12.38.0, and a worker on the runtime path fetches and completes a job.** *(d)* A schedule created in a transaction that rolls back does not exist, one that commits exists once; `unschedule()` in a rolled-back transaction leaves the schedule and in a committed one removes it; the transaction's connection is **not** stored in `pgboss.schedule.options` (the second half of pg-boss issue #945). Control: `schedule()` without the `db` option commits on its own connection and survives the rollback. So issue #945 is fixed in the pinned version, and **candidate amendment A4 is not raised** (it applied only if a schedule survived a rollback). *(e)* Under a **restricted role** (not a superuser, no CREATE anywhere, only the grants in N63) with migrating off: the API enqueues in a Drizzle transaction, `worker.fetch(queue)` inside the open transaction returns nothing, after the commit it returns the job (id, name and payload as sent), `worker.complete(queue, id)` reports `affected: 1`, `findJobs` shows `completed`, and a second `fetch` returns nothing. A rolled-back job is never fetched; a job sent on a separate connection is fetched even though the business transaction rolled back (control). **No timed polling and no sleeps:** `fetch()` and `complete()` are called directly, and each result is deterministic because the commit has already happened. Not tested: `work()` (the polling worker loop), which is the jobs-and-email step. | The runtime path is the one that runs in production, so it was tested with the restricted role, not with the admin user. | The jobs-and-email step. |
| N63 | **Result (assumption 17, checklist S2): what a role without schema-changing rights can and cannot do with pg-boss.** pg-boss's schema is created first by the admin, in a separate step; the runtime role is a throwaway login role with no superuser, no CREATEDB, no CREATEROLE and no CREATE on the database, on `public` or on `pgboss` (checked). *Refused:* with no privilege on the schema, `start()` fails with 42501 "permission denied for schema pgboss"; with `USAGE` only, `start()` fails with 42501 "permission denied for table version" and `send()` with 42501 "permission denied for table queue"; **a partitioned queue** (`createQueue(name, { partition: true })`) fails with 42501 "permission denied for schema pgboss" (it needs `CREATE` on the schema) and leaves nothing behind. *Works* with `USAGE` on the schema plus `SELECT, INSERT, UPDATE, DELETE` on the tables: `start()` with `migrate: false` and `createSchema: false`, `send`, `fetch`, `complete`, `schedule`, one `supervise()` pass, and **`createQueue` for a standard queue, `updateQueue` and `deleteQueue`**: for a standard queue, creating a queue is rows in `pgboss.queue`, not a schema change. So **candidate amendment A3 is not raised** for standard queues (the runtime role may create them); it would apply if partitioned queues were wanted, and then queue creation moves to the migrate command or to a confined role. *Controls:* with migrating off, `start()` refuses a missing schema **even for the admin** ("pg-boss is not installed", nothing created), and refuses a schema with a pending migration ("pg-boss database requires migrations", version unchanged), so it is the setting and not the privilege; with the defaults left on, pg-boss installs its schema from the runtime path (which is why `createJobs` fixes `migrate: false, createSchema: false`). **Found while testing:** pg-boss's construction SQL (`getConstructionPlans`) is **not safe to repeat**: a second run fails with 42710 `type "job_state" already exists`. `installJobsSchema` therefore checks for an installed schema first and returns `"installed"` or `"already installed"`; it never upgrades one (pg-boss's migration plans are the migrate command's job, step c2). **Not tested:** the maintenance pass creating the next day's `queue_stats` partition (it needs DDL and the pass was run once today); default privileges for tables the admin creates later (a queue partition or a pg-boss upgrade would need `ALTER DEFAULT PRIVILEGES` or a fresh grant); the real roles (step c2). | ADR 0007 says the runtime role has no DDL, so the exact privileges, and what is refused, had to be measured. | Step c2 creates the real roles; a pg-boss upgrade; a first partitioned queue. |
| N64 | **Result (Drizzle issue #6241): a pooled client leaks when `BEGIN` fails, and it reproduces on drizzle-orm 0.45.4.** Drizzle's node-postgres `transaction()` runs `begin` before its `try/finally`, so a failure there never reaches `release()` (read in `session.js`). Reproduced at runtime with a pool whose clients refuse `BEGIN` (a real `pg.Pool`, the failure injected at the driver where a dead connection would surface): after the failure the pool has 1 client handed out and 0 idle, and the **server still shows the connection**; a healthy transaction returns its client (control). **Workaround shown:** run the transaction on a client the caller checks out and releases itself, `const client = await pool.connect(); try { await drizzle({ client }).transaction(run) } finally { client.release() }`: with `BEGIN` failing nothing leaks, and the `enqueue` helper works on it (a commit leaves one job, a rollback none). That test **documents the bug and fails once it is fixed**, which is the signal to drop the workaround. **Proposal, not decided:** the data layer's one transaction entry point (data-and-tenancy step) should use the caller-owned-client form. | A leak shows up only when a pool runs dry, and a failing `BEGIN` is rare, so it needed a deliberate failure. | The Drizzle release that fixes #6241 (the issue was closed on 2026-10-21 and no stable release has followed). |
| N65 | **CI provides PostgreSQL to the tests (its own commit, "ci: provide PostgreSQL to the check and guard jobs").** The `guard` job gets the same `postgres:18.6-trixie` service as `check` (note N42 said it would, once tests used the database): same image tag, health check, fake credentials and published port `5432`. `MIGRATION_DATABASE_URL` (fake credentials) is set **only in the two steps that run `pnpm test`**: not job-wide, not in `signals`. Every earlier policy stands: actions pinned by SHA, read-only contents, no secrets, no `if:`, the same image tag as `compose.yaml`, and the 18.x version step in `check`. `tools/test/ci-workflow.test.ts` changed in three places: **(1)** the assertion that `guard` has no `services:` was removed, because it encoded the decision this commit reverses; **(2)** the image-tag test now needs at least 3 mentions (the service of `check`, the service of `guard` and the docker filter) instead of 2, so `guard`'s tag is compared with `compose.yaml` too; **(3)** a new group of rules, written as a function of the workflow text so each has a negative control: both jobs have an identical service, the URL appears exactly twice and only in the step that runs the tests, it equals the service's own fake credentials, the port is published, `signals` has no service, and no job-level `env` exists (8 negative controls, and 3 mutations of the real file that turned the matching tests red, restored byte for byte). **actionlint** (the image pinned by digest, `rhysd/actionlint@sha256:b1934ee5…`, version 1.7.12, run with `--network none`): clean on the workflow before and after (exit 0), and failing with three precise errors on a deliberately broken copy (exit 1). **Not proven:** that GitHub accepts the published port and starts the service for the second job: that is shown by the first run of the pull request, as with b5. The runner reaches the service at `127.0.0.1:5432`; the documented `5432:5432` form is used, and the loopback-only form was not tried. | Tests that need a database fail loudly without one (no skips), so CI must provide it, in both jobs that run the tests. | The first CI run of the pull request; step c2 (the real roles, and the template database). |
| N66 | **The owner's decisions on sub-step C (2026-10-22).** *Email (candidate amendment A13):* the unique index on `lower(email)` is accepted; it is applied to ADR 0002 after the spike, with the other proven amendments, **not now**. One data-layer function owns the email lookup and the upsert, and is tested with mixed-case input. A stored generated lower-case column is an **untested** fallback if a real upsert-by-email appears; no test of it now. *Rules for the data layer, recorded from the spike:* **(1)** partial-index predicates are written with `sql` literals, never `eq()` (issue #4790 reproduces on 0.45.4: the migration holds a `$1` placeholder that PostgreSQL refuses); **(2)** `citext` would need a hand-written `CREATE EXTENSION` migration ahead of the table that uses it; **(3)** `SET LOCAL` for `lock_timeout`, never a plain `SET` (it leaks to the next user of a pooled connection); **(4)** no session-level advisory lock with a pool (it survives the transaction and sticks to an idle connection); **(5)** `drizzle-kit push` stays forbidden (N56), with a second piece of evidence: it misreads composite foreign keys (issue #6256 reproduces, N57). | These are the rules the real data layer must start from. | The data-and-tenancy step; the ADR 0002 amendment after the spike. |

### Sub-step E: the route registry, the organization group and the webhook raw body in Fastify (2026-10-22)

Source of the diagram: [docs/diagrams/spike-fastify-routes.mmd](diagrams/spike-fastify-routes.mmd). Keep the two in sync. Rendered with mermaid-cli 11.4.2 (offline) and viewed on 2026-10-22. Everything here ran with `app.inject` only: no port was opened, and no network call was made. The spike code is throwaway and lives in `apps/api/spike/`, its tests in `apps/api/test/spike/`; **no dependency was added** (`stripe` was already a dev dependency of `apps/api`), and `fastify-plugin` is not used, because it breaks the encapsulation the group depends on.

```mermaid
sequenceDiagram
    %% Runnable spike, sub-step E: the route registry, the organization group and the webhook raw body.
    %% Source of the diagram embedded in docs/project-brief.md (decision note N67). Keep the two in sync.
    autonumber
    participant Boot as Startup (buildApp)
    participant F as Fastify
    participant Reg as Registry (root onRoute hook)
    participant Grp as Organization group (plain plugin)
    participant WH as Webhook plugin (its own parser)
    participant C as Client

    Note over Boot,WH: Startup, before any request. The registry hook is installed FIRST: a route registered before it is never seen.
    Boot->>F: addHook onRoute (the registry)
    Boot->>F: register routes, the group and the webhook plugin
    F->>Reg: onRoute for every route (GET also gives a HEAD route, all() gives a list of methods)
    Reg->>Reg: throw if config.policy is missing or malformed
    F->>Grp: onRoute inside the group (the root hook ran before this one)
    Grp->>Grp: mark the route "through the group", refuse a route that is not organization-scoped
    Note over Reg: In an async plugin a throw makes ready() reject. At root level it throws from app.get(). In a callback-style plugin it is an uncaught exception.

    Note over C,WH: A request to an organization route
    C->>F: GET or DELETE /organizations/ORG/projects/ID
    F->>Grp: onRequest hook, before the body is read or validated
    Grp->>Grp: one membership lookup for (user, ORG)
    alt no user
        Grp-->>C: 401
    else not a member, or the organization does not exist (one code path)
        Grp-->>C: 404, identical body and headers in both cases
    else a member
        Grp->>F: request.organization = the verified context, built from the membership row
        F-->>C: the handler runs and answers
    end

    Note over C,WH: A webhook request, and any other route
    C->>F: POST /webhooks/stripe (raw bytes, stripe-signature)
    F->>WH: the parser of this plugin hands the body over as a Buffer
    WH->>WH: verify the signature on the exact bytes, with a fake secret in tests
    alt valid
        WH-->>C: 200
    else tampered, missing header, old timestamp, wrong secret
        WH->>WH: log a fixed message only, never the SDK error (it holds the signature and the payload)
        WH-->>C: 400, the same generic body for every reason
    end
    C->>F: POST /spike/echo (JSON)
    F-->>C: parsed normally, the webhook parser does not reach this route
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N67 | **Result (assumption 14, checklist S8): a root `onRoute` hook enumerates every route with its method, URL and policy, and a route with no policy is refused, with caveats the real registry must handle.** *Enumeration:* a hook installed before the routes sees every route, with the full URL including the prefix of nested plugins (the spike's 11 entries are asserted as an exact table). The registry **keeps the options object and reads it later**, because the root hook runs *before* a child scope's own `onRoute` hook edits `config`. *HEAD:* Fastify registers one HEAD route for every GET, as a separate `onRoute` call with the **same `config` object**, so a policy declared on the GET covers it; `exposeHeadRoutes: false` removes them; HEAD on a POST-only route is the generic 404. *OPTIONS:* never registered automatically; `OPTIONS` on an existing path gets the generic 404 with no `Allow` header; it appears only through `all()`, which is **one `onRoute` call with a list of nine methods** (GET, HEAD, TRACE, DELETE, OPTIONS, PATCH, PUT, POST, QUERY). The registry expands method arrays and flags any method outside GET, HEAD, POST, PUT, PATCH and DELETE; whether OPTIONS is ever wanted is decided with CORS (the same-site design may need none). *Startup failure (14d):* **throwing in `onRoute` aborts the registration, and the route is not served** (404), in three different ways: at root level the throw comes **out of the `app.get()` call itself**, so `buildApp()` throws and startup stops (`ready()` would still resolve if someone swallowed it); inside an **`async` plugin** `app.ready()` rejects with a message naming the method and the full URL (`Route GET /some/prefix/p has no declared policy`); inside a **callback-style plugin** (`(scope, options, done)`) the throw is an **uncaught exception that crashes the process** and `ready()` never settles, so route-registering plugins must be `async` functions. A swallowed error still leaves the route in the registry with no policy. **Control:** if the hook does not throw, the app starts and **serves** the route (200), and only the registry-list test catches it, so both layers are kept: the hook as the runtime guard, the list as the CI test. A malformed policy (unknown kind, an organization policy with no permission, `null`, a string) is refused like a missing one. **Negative control:** a hook installed after a route is registered never sees it: the real `buildApp()` registers `/health` itself, so **`buildApp` must install the registry before any route** (today it cannot). Candidate amendment A9 (the mechanism ADR 0004 and 0011 name) is **not raised**: the `onRoute` mechanism works. **Mutation:** removing the throw turned 9 tests red. | The deny-by-default rule of ADR 0004 and the structural checks of ADR 0011 rest on being able to list every route, so the surprises (generated HEAD, method lists, hook order, the three failure modes) were shown, not assumed. | The authorization foundation builds the real registry. |
| N68 | **Result (assumption 37, checklist S9): one hook can protect a whole group under `/organizations/:organizationId`, with GET and DELETE on the same path, and the membership check must be an `onRequest` hook, not a `preHandler`.** A plain plugin with the parametric prefix and one `onRequest` hook; GET, DELETE and PATCH on `/projects/:projectId` and POST on `/projects`. The app becomes ready, there is no duplicate-route error, and **Fastify issue #1333 does not reproduce on 5.12.7**. A member passes, and the handler reads `request.organization`, a verified context **built from the membership row, never from the path parameter**, with the member's role (a plain string or bare object is not assignable to the branded type, checked by `tsc`). **Identical 404 (ADR 0011 rules 4 and 5):** a non-member of an existing organization, a member of another organization, a well-formed id that does not exist, and a malformed id all get the **same status, body and headers**, and the handler never runs; each request makes **exactly one membership lookup**, and the store has one method (`find`), so there is no second "does it exist" query. The same holds for **every organization route and every method, found through the registry** (the leak suite of ADR 0008, generated from it). A missing user gets 401 before any lookup. **Hook stage:** with the hook at `onRequest` a non-member sending malformed JSON or an invalid body gets the 404; **at `preHandler` the same stranger gets a 400**, because the body is parsed and validated for them first. So the check belongs at `onRequest`, which is **candidate amendment A14** (ADR 0011 says "pre-handler"). **Outside the group:** a route outside it never runs the hook (a public route works with no user), sees `request.organization === null`, and the store is not asked; a request to a group route does not change what a later outside route sees. **Registry:** the group's own scoped `onRoute` marks each route as going through it and refuses a route that is not organization-scoped; the registry then flags (each with a control): a route under the prefix registered **outside** the group (and it is really unprotected: a non-member gets 200 and its handler runs), a public route under the prefix, an organization policy outside the prefix, and a public route inside the group (refused at registration). **How the registry knows the hook is there:** `findRoute` exposes no hooks; `printRoutes({ includeHooks: true })` does, as a text tree that compresses shared prefixes and is awkward to parse, so the spike marks routes through the scoped hook and **proves the hook behaviourally** (every organization route, as a non-member, gets 404 and its handler does not run). **Mutations, each caught:** no hook (9 red), the hook at the `preHandler` stage (2 red), a malformed id answered 400 before the lookup (2 red), routes no longer marked (5 red). **Limits:** membership and authentication are stubs; the lint rule against casting to the verified type is not built. | The pre-handler is the single trust point of ADR 0011, so what it must run before, and what it must answer, had to be shown on a real Fastify. | The authorization foundation (the real hook and the lint rule); the ADR 0011 amendment A14 after the spike. |
| N69 | **Result (assumption 6, checklist S10; assumption 23): the webhook gets the raw body through a parser scoped to its own plugin, and verification works with the SDK's signing helper; Stripe's error object must never reach the log.** The parser is added with `addContentTypeParser("application/json", { parseAs: "buffer" })` inside the webhook plugin only. **Passes:** a valid signature (also with a charset on the content type, and for pretty-printed JSON with an escaped character and odd spacing, because the exact bytes are verified); a timestamp 200 s old. **Rejected with the same generic 400** (the body says nothing about why, and no word such as signature or timestamp appears): a tampered body, a missing header, an empty header, a signature made with another secret, a timestamp 10 minutes old, a header that is not a signature, an empty body. **Raw body needed:** the compact re-serialization of a signed pretty body is rejected, by the SDK and through the route; with **no** raw-body parser even a valid signature is rejected (control). **Other routes unaffected:** `/spike/echo` still parses JSON into an object and rejects malformed JSON with 400; **control:** with the parser added at the root every route gets a Buffer and malformed JSON is no longer rejected. **Found:** (1) **`StripeSignatureVerificationError` carries the signature header and the whole raw body as own enumerable properties (`header`, `payload`)**; a route that lets it reach the global error handler leaks both into the log (shown: the log holds the `v1=` signature and the body, while the client sees only a generic 500), and redaction by key name does not catch `header` or `payload`. The spike route catches the error and logs a **fixed message**; across a valid request and four kinds of rejection the log contains **neither the signature, nor the secret, nor the payload**, and the four rejections are logged (so the check is not vacuous). The secret itself was not on the error even in the leaking control. (2) **A timestamp 10 minutes in the future is accepted**: the SDK's tolerance (`DEFAULT_TOLERANCE`, 300 s) is a recency check only. A forged future timestamp needs the secret, so it does not enable replay, but it is a limit to know. **No network:** the `fetch` and socket-connect spies are never called, and only the static `Stripe.webhooks` is used, never a client. **Mutations, each caught:** parser added on the root from inside the plugin (the webhook no longer receives the raw body, 9 red), the error logged (1 red), no verification (9 red), a one-year tolerance (3 red). **`stripe` is a dev dependency of `apps/api` and must move to `dependencies` at the Stripe step** (landing table). Candidate amendment **A15** (ADR 0006) records the error-object rule and the future-timestamp limit. | The signature rule of ADR 0006 is the first line of defence for the money path, and a log is where a signature most often leaks. | The Stripe step. |
| N70 | **How the spike is built, and what is reusable.** `apps/api/spike/` holds four small files (registry, organization group, webhook, an app that wires them to the real logger and error handler of `src/`), marked throwaway; `apps/api/tsconfig.json` includes it, so the tests are type-checked. The ideas are reusable, the code is not product code: the real registry and group are built in the authorization foundation from these results. Route-registering plugins are `async` functions (N67). Every test builds the app without listening. | Throwaway code stays easy to delete, and the real route architecture starts from measured behaviour. | The authorization foundation. |

### Sub-step F: the raw-SQL ban and the public surface of `@saas/db` (2026-10-23)

Source of the diagram: [docs/diagrams/raw-sql-ban.mmd](diagrams/raw-sql-ban.mmd). Keep the two in sync. Rendered with mermaid-cli 11.4.2 (offline) and viewed on 2026-10-23. The goal: no raw SQL and no connection primitive reachable from an app. The existing driver rule already stops an app importing `pg` and `drizzle-orm`; what was open is the other road to the vault, **through what `@saas/db` itself exports** and through a deep path into the package. Nothing here adds a runtime dependency; `typescript` 6.0.3 (the root pin) is added as an explicit `devDependency` of `tools`, because the surface test calls the compiler.

```mermaid
flowchart TD
    %% Runnable spike, sub-step F: what stops raw SQL and connection primitives (decision note N71).
    %% Source of the diagram embedded in docs/project-brief.md. Keep the two in sync.
    %% Green = stopped by lint and proven by a fixture that must fail. Blue = stopped by the type-level
    %% surface test. Amber = a second guard. Red = a known gap that is registered and temporary.
    start(["Code that could run SQL or reach a connection"]) --> where{"Where does it live?"}

    where -->|"apps, packages/shared, tools"| app{"How does it reach the database?"}
    where -->|"packages/db/src"| src{"Is the file in the<br/>exceptions register?"}
    where -->|"packages/db/test, spike"| tests["Outside the in-package rules<br/>(not reachable through exports)<br/>revisit in the data foundation"]

    app -->|"import pg, drizzle-orm"| driver["boundary:driver"]
    app -->|"import @saas/db/subpath<br/>or ../packages/db/..."| deep["boundary:db-deep<br/>second guard: package.json exports,<br/>ERR_PACKAGE_PATH_NOT_EXPORTED"]
    app -->|"a sibling-folder path<br/>../../db/src/..."| gap2["not caught:<br/>the general rule of note N18<br/>(data foundation)"]
    app -->|"createJobs from @saas/db"| jobs["boundary:db-createjobs<br/>until register row 18 is closed"]
    app -->|"a public export that returns a Pool,<br/>an SQL object or a PgBoss"| surface["db-public-surface test<br/>reads the types of the entry"]
    app -->|"a public data-layer function"| ok["allowed"]

    src -->|"no"| banned["boundary:raw-sql: sql, new SQL()<br/>boundary:connection: pg<br/>boundary:raw-call: .execute .query .$client"]
    src -->|"yes: migrate.ts, jobs/install.ts,<br/>jobs/enqueue.ts"| lifted["One block per file:<br/>only the listed rule is lifted,<br/>the others stay on"]

    jobs -.->|"the leak it hides"| gap1["createJobs returns a PgBoss;<br/>getDb().executeSql runs raw SQL.<br/>Listed as the one known gap in the surface test"]

    classDef lint fill:#d1fae5,stroke:#047857,color:#1f2937
    classDef types fill:#dbeafe,stroke:#1d4ed8,color:#1f2937
    classDef second fill:#fde68a,stroke:#b45309,color:#1f2937
    classDef gap fill:#fecaca,stroke:#b91c1c,color:#1f2937
    class driver,deep,jobs,banned,lifted lint
    class surface types
    class tests second
    class gap1,gap2 gap
```

| Note | Decision | Reason | Revisit when |
|---|---|---|---|
| N71 | **Raw SQL is banned inside `packages/db/src` outside registered files, and the tests and the spike are out of scope.** `boundary:raw-sql` (`sql` from any `drizzle-orm` path, `new SQL()`, and `import()` or `require()` of `drizzle-orm`), `boundary:connection` (`pg`, `postgres`) and `boundary:raw-call` (`.execute()`, `.query()`, `.$client`) apply to `packages/db/src/**`. The owner chose `src` only (Q3). It is **stricter than ADR 0007 rule 1**, which allows raw SQL anywhere in the data layer: it is recorded as a decision note and not an ADR (the owner's choice, Q4), and as **candidate amendment A16**. Exceptions are registered, one row each (rows #13 to #17, and the known gap #18). | A raw query in a repository file can skip the `organization_id` scoping that ADR 0001 rule 5 requires, so the data layer's own modules are the place where raw SQL is worth reviewing. The tests and the spike cannot be reached through the package's `exports`, and a leak suite will need raw SQL to seed and inspect data. The landing table records the condition for revisiting: tests that exercise application code paths use the data-layer functions, and raw SQL in `packages/db/test` is limited to support helpers. | The data foundation (landing table). Or a raw query appears in an application test |
| N72 | **Deep imports are banned, and `createJobs` is banned by name in api, worker and ops.** `boundary:db-deep` bans `@saas/db/<anything>`, `node_modules/@saas/db/...` and any relative path that reaches `packages/db`, in every form the earlier boundaries cover (static, type-only, `import()`, re-export, `require`, `import x = require()`, `import("x").T`), for the default profile and the three service apps. `apps/web` keeps `boundary:web-db`, which already covers the deep forms (a fixture shows one message per line, not two). The bare `@saas/db` stays legal. **Second guard, tested:** the package's `exports` has only `"."`, and resolving `@saas/db/dist/src/migrate.js` from `apps/api` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. `boundary:db-createjobs` bans the name (`importNames`) in api, worker and ops; `import()`, `require()` and `import x = require()` of the bare `@saas/db` are banned there too, because they cannot be checked by name (stated in the message). **A slice of N18, not N18:** a sibling-folder path such as `../../db/src/x.js` is not seen; a known-gap fixture asserts that it is not flagged, and must flip when the general rule lands. | The entry point is the only surface ADR 0001 wants apps to use. Banning the name closes the one leak found (N74) without redesigning the jobs API in this sub-step. | The data foundation builds the general rule (it replaces `db-deep`). The jobs step closes row #18 (it removes `db-createjobs`) |
| N73 | **A type-level test of the public surface, `tools/test/db-public-surface.test.ts`.** `tools/src/db-surface/check.ts` loads `packages/db/src/index.ts` with the TypeScript compiler API and the package's own tsconfig, lists every export (`export *` included) and flags it when: its name looks like raw SQL or a connection; it is a symbol declared in `pg`, `@types/pg` or `drizzle-orm`; its type, a returned type (through `Promise<T>`, arrays, unions, properties, four levels deep) is declared there; or its type has a member `query`, `execute`, `executeSql`, `connect`, `getDb`, `$client` or `release`. 18 negative controls (each an entry that exists only in memory, one of them a **copy of the real entry that also exports `sql`**), 2 positive controls, and the known-gap list. It does **not** see a parameter type, an `any`, a leak deeper than four levels, or a function that is harmless today and not tomorrow. The owner's decision (Q1): the frozen allowlist of export names, which closes those, is built **in the data foundation, when the public API is real**, next to this test (landing table). | Lint reads one file's syntax, and the leak is in what a function returns. A runtime check cannot see a return type without a database. **A finding of this sub-step:** the first version built one compiler program per control (about twenty). It passed alone and made `pnpm test` fail in `packages/db` (a 5 s and a 10 s timeout) in three full runs out of three; with the file moved aside the whole run passed. The fix is one shared program for the real entry and all the controls (16 s down to 2.7 s), and three consecutive full runs passed. | The public API grows, or the allowlist lands |
| N74 | **The one gap found: `createJobs` returns a `PgBoss`, whose `getDb().executeSql(text, values)` runs raw SQL (exceptions-register row #18).** Checked on 2026-10-23: **no app imports `@saas/db` at all today** (only `packages/db`'s own source and tests reference its functions), so nothing is exposed yet. The owner's decision (Q2, option 2 plus a name ban): the surface test lists `createJobs` as the single known gap, with the exact reason (`the member "getDb"`), and **fails if the gap disappears or any other leak appears**; the lint rule bans the name in the three service apps; row #18 states that **it must be closed before any app imports `createJobs`**, by a narrow jobs facade or an accepted amendment, and that the test entry, the lint rule and the row are removed in the same change. | The alternatives were wrapping `PgBoss` now (it redesigns the jobs API, outside "keep it small", and the jobs step already decides the shared server package and the logger) or leaving the hole silent. A hole that a test names and a rule fences can be closed on purpose; a silent one cannot. | The jobs step |
| N75 | **Three registered files, each its own scoped block; two Proposed rows without a block.** `packages/db/src/migrate.ts` (lifts `boundary:connection`, row #13), `jobs/install.ts` (`connection` and `raw-call`, row #14), `jobs/enqueue.ts` (`raw-sql`, row #15). The table is `DB_EXCEPTIONS` in `eslint.config.js`; the blocks are generated from it, name one exact path (no glob), and lift only their own rule, so everything else, including the other boundaries, stays on. Rows #16 (the advisory-lock module) and #17 (the email lookup and upsert) are **Proposed, and their blocks are added in the same change as their files**: a block for a file that does not exist is an exception granted in advance. `tools/test/lint-db-exceptions.test.ts` checks every entry: the file exists and is named exactly; the register has a row that names the file; **the real file, linted as an unregistered copy, trips exactly the rules its exception lifts** (so no stale lift and no use left uncovered); a fixture exists at the exact path; an unregistered sibling in the same folder gets no exception. `no-restricted-imports` cannot see `import x = require()` with `importNames`, so a syntax selector covers it for by-name boundaries (the module is banned whole in that form). ESLint replaces rule options instead of merging them, so every block restates the full list. Profile structure after this step: `default` (shared, tools), `packages-db` (tests and spike), `packages-db-src`, `apps-web`, `apps-services` (api, worker, ops). | N26: an exception is a reviewed block with a reason and a register row, never an inline comment, and a broad glob would be the first thing to revisit. | A new file in `packages/db/src` needs raw SQL |
| N76 | **Results, and what is not proven.** The repository has 47 lint fixtures (26 new, 1 moved, 2 edited) and 113 expectations on the five new tags; the three test files of this step have 118 tests, and `pnpm test` runs 273 in `tools`. **Mutations of the real config and sources: 30, all caught, plus a harmless-edit control that stayed green; each file restored byte for byte (sha256 checked).** The first run found a coverage hole that this step had opened: once api, worker and ops got a profile of their own, nothing proved the default profile's driver, ops and tools rules any more (removing `DRIVER` from the default profile failed no test), and the same for the `ops` and `tools` rules of the tests-and-spike profile. Fixtures for `packages/shared` and `packages/db/test` were added and the mutations repeated. **No-weakening check:** the effective restrictions of the real config at 15 representative paths, before and after: 0 removed, only added. **Existing fixtures changed:** `packages/db/src/allowed-driver.ts` moved to `packages/db/test/allowed-driver.ts` (its meaning, "packages/db may import the driver in every form", is now true for the tests and the spike, not for `src`); two older fixtures got a second expectation each on their relative-path lines (`boundary:db-deep` next to `boundary:driver`), and nothing was removed from them. **Not proven:** that CI turns red on a violation (nothing was pushed to test it); `boundary:raw-call` is by name only, so a renamed or destructured method, or a call through a function that takes a connection as an argument, escapes it; a function in `packages/db/src` that launders `sql` through an exception file's re-export is for review; `createRequire`, `vi.importActual`, a computed specifier and path aliases stay as listed in `eslint.config.js`; and the surface test sees no parameter type or `any`. | A claim is closed only when proven where it matters. | The data foundation (allowlist, general N18 rule), the jobs step (row #18), and the first CI run on this branch |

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
