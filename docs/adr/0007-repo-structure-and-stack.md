# ADR 0007: Repo structure, stack and data access

- **Status:** Accepted
- **Date:** 2026-10-21

## Context

This ADR fixes the shape of the codebase: how it is split into apps and packages, which backend and frontend stack it uses, how it talks to PostgreSQL, and how the rules from ADR 0001 to 0006 are enforced by tooling rather than by discipline. It also records the language and runtime, and who runs the pg-boss schema migration.

Constraints from earlier ADRs and the brief:

- **ADR 0001:** one scoped data layer, no raw SQL outside it, a CI check that fails on an unclassified table.
- **ADR 0003:** the frontend and API must be same-site (cookie sessions, CSRF defence); the hosting needs a custom domain.
- **ADR 0004:** every route declares a policy and CI can enumerate the route table; role-name checks are banned outside the authorization module.
- **ADR 0005:** the worker is a separate entrypoint; pg-boss must enqueue inside the ORM's transaction (the jobs spike); who runs pg-boss's schema migration is decided here.
- **ADR 0006:** the webhook route needs the raw request body; only the Stripe module imports the Stripe SDK.
- **ADR 0002:** emails are case-insensitive and unique (`citext` or a unique index on `lower(email)`).
- **Brief:** Zod at every boundary; versioned, safe migrations.

Baseline (confirmed): **TypeScript on Node (current LTS) with pnpm.** The Node and pnpm versions are pinned at scaffold.

Everyday analogy: fitting out a restaurant. The repo structure is the floor plan, the framework is the brand of kitchen equipment, and the data layer is the pantry door. In this restaurant nobody walks into the pantry themselves (ADR 0001): every cook asks one pantry clerk, who only hands out the current customer's ingredients. A good floor plan makes the right thing easy and the wrong thing impossible, for example "the dining room has no door to the pantry".

## Options

### Stack

**S1: Fastify API + React/Vite SPA + worker.** Separate `api`, `web` and `worker` apps.
- Pros: an explicit API boundary where auth, tenancy and policy are enforced and easy to explain; a route-registration hook lets CI enumerate routes and policies; schema-first with Zod; raw body is easy.
- Cons: two deployables plus a worker; the same-site setup (subdomains or a reverse proxy, CORS and Origin checks) is ours to build; a SPA has client-side auth state and loading flicker.

**S2: Next.js full-stack + worker.** One app with route handlers and server actions.
- Pros: same-origin by default; routing and SSR included; the most common React stack.
- Cons: route-policy enumeration and auth are scattered across file-based routes and server actions; framework behavior (caching, server components) to keep re-checking.

**S3: NestJS API + React frontend + worker.**
- Pros: decorators and guards map directly onto RBAC and the route registry; recognizable in enterprise settings.
- Cons: the most ceremony and concepts, which pulls attention from the core skills.

### ORM / query layer

**O1: Drizzle.** SQL-close TypeScript; schema in TS; migrations as editable SQL files.
**O2: Prisma.** Own schema language and generated client; highest recognition and best tooling; CHECK constraints, partial indexes and `citext` need raw SQL edits.
**O3: Kysely.** Type-safe SQL builder with hand-written migrations and types generated from the live database.

### Monorepo tooling

**T1: pnpm workspaces only. T2: pnpm workspaces + Turborepo. T3: Nx.**

## Decision

**S1 (Fastify API + React/Vite SPA + worker), O1 (Drizzle) and T1 (pnpm workspaces only).**

- **Recommendation at the time:** S1, O1, T1.
- **Strongest argument against S1:** two deployables and a hand-built same-site setup, where Next.js gives same-origin cookies, routing and SSR for free and is the most common React stack in job postings. An SPA also means client-side auth state. If time runs short, S2 gets a product working faster, at the price of auth and policy logic scattered across handlers.
- **Strongest argument against O1:** Drizzle is younger than Prisma, with fewer guardrails and a history of tooling and API changes, so some of what this ADR assumes about its current migration and transaction behavior may be stale. Prisma is what most interviewers know.
- **Strongest argument against T1:** Turborepo is small to add and gives cached CI that interviewers recognize; adding it later means rewiring scripts.
- **Why we accepted these risks:** the project exists to demonstrate enforcement and explanation of security boundaries, which an explicit API shows best; the jobs spike gates the Drizzle choice; and each tool can be added or replaced later at a known, bounded cost.

### Structure (as chosen by the owner)

```
apps/web        React + Vite SPA
apps/api        Fastify API
apps/worker     separate entrypoint, pg-boss handlers, shares the data layer
packages/shared Zod schemas and types
packages/db     the scoped data layer, system context, migrations, driver and ORM
```

### Rules

1. **Only `packages/db` may import the database driver, the ORM, or write raw SQL.** Apps depend on the data layer's functions, never on the driver. `apps/web` may not import `packages/db` at all. Both are enforced by **lint boundary rules in CI**, with pnpm's strict dependency resolution as a second guard (apps do not list the driver as a dependency).
2. **The worker is a separate entrypoint sharing the same data layer** (ADR 0005). Worker handlers use the same scoped functions and the system context as the API.
3. **Route policies are enumerable.** The API must let CI list every route and its declared policy (ADR 4), and a route without one fails CI. Banned: role-name checks outside the authorization module (lint rule).
4. **Zod is the validation library** at every boundary: API input, job payloads, configuration and environment parsing. The integration approach with Fastify (for example a type-provider package) is **verified at implementation**.
5. **Tenant scoping is built in our data layer, not provided by the ORM.** Raw queries are banned outside the data layer. Drizzle gives typed queries and transactions; the `organization_id` scoping, the system context and the classification checks are ours.
6. **Migrations are reviewed SQL files.** Every migration is read in review. Constraints that the earlier ADRs rely on (composite foreign keys, CHECK constraints, partial indexes, case-insensitive email) are written in SQL where the tool cannot express them.
7. **Constraints this ADR relies on from the ORM**, verified in the first data and jobs steps: composite foreign keys, CHECK constraints, advisory locks (ADR 0006), and **sharing one transaction with pg-boss** (ADR 0005).
8. **The jobs spike gates O1.** It must prove that a pg-boss job enqueued inside the ORM's transaction disappears if that transaction rolls back. **If it fails, work stops and a superseding ADR picks the fallback** (the outbox fallback from ADR 0005, a different ORM, or both). Nothing is built on the assumption until then.
9. **Turborepo can be added later** if build or CI time starts to hurt.
10. **Shared server-side logic gets its own package, created when first needed.** When the first step needs domain logic shared by the API and the worker (for example the Stripe mirror upsert), it goes in a **new package**, not in `packages/db` and not duplicated in the apps. The name is decided then (for example `packages/core`). Its boundary rules: it may import `packages/db` and `packages/shared`; the apps may import it; `apps/web` may not; `packages/db` stays persistence-only. The package is **not created now**.

### Why not Prisma, and when it would be the right call

Prisma was not chosen because this project depends on constraints that Prisma's schema cannot fully express (CHECK constraints, partial indexes, `citext`), so they would live in hand-edited SQL that the schema file does not describe. Its client extensions can inject an organization filter, but raw queries bypass them, which makes it a weaker place to enforce ADR 0001. It would be the right call when team productivity and tooling matter more than SQL-level control, when the schema is simple, when many developers with Prisma experience join, or when its migration and studio tooling would save real time.

### Why not Express, even with a mandatory route-registration helper

Express could also work if every route were registered through one mandatory helper, `defineRoute({ method, path, policy, schema, handler })`, which records the policy and applies Zod validation. It was not chosen because the guarantee would then depend on a convention: nothing stops someone calling `app.get(...)` directly, so a lint rule and a CI check would have to catch that bypass, and the project would own the registry. Fastify provides a route-registration hook and per-route configuration natively, so enumerating routes and policies is part of the framework rather than a layer we maintain. Express remains a fine choice if its familiarity matters more than that guarantee.

### When S2 or S3 would be the right call

- **S2 (Next.js full-stack):** speed to a working product matters more than explicit enforcement points; SEO or server rendering is needed; a small team wants one deployable and same-origin cookies without building the proxy. Cost of switching: re-home the route-policy registry (a wrapper helper plus a file scan), the server actions' authorization, and rebuild the API boundary tests.
- **S3 (NestJS):** a larger team needs enforced structure and dependency injection; many modules with guards map naturally onto RBAC. Cost of switching: port handlers to controllers and guards, with the data layer and `packages/*` unchanged.

### Hosting constraints, restated

- **Custom domain** (ADR 0003).
- **Long-lived worker process** (ADR 0005).
- **PostgreSQL.**
- **Public HTTPS webhook endpoint** (ADR 0006).

**Deployment approach for same-site cookies is settled in the final phase:** either a shared registrable domain with subdomains (`app.` and `api.`), or one origin behind a reverse proxy. The code must work under both: no hard-coded absolute API URLs in the frontend, host-only session cookies, and a configurable Origin allowlist. In development a Vite proxy makes the API same-origin.

### Who runs the pg-boss schema migration (confirmed)

- **A separate migration command runs it**, in the deploy pipeline, **before** the new API and worker versions start, using a dedicated **migration role**. The application never migrates at start-up.
- The migration role can create and alter schemas and tables. The **runtime role** (API and worker) has data access only: no DDL. pg-boss starts with its own migrating turned off and only checks the schema version (the option to do this is verified at implementation).
- pg-boss's migration **will not appear in the ORM's migration history**, so the pipeline step is the record: it is logged, and the pg-boss version is pinned and listed in the deploy notes.
- **Why:** the runtime process should not hold schema-changing power (least privilege), several instances starting at once must not race on a migration, and a failed migration should fail the deploy rather than a running server.
- **Against it:** a second migration path to keep in step with the first; and if the pg-boss version changes its migration process, the pipeline step must change with it.
- **Fallback if pg-boss cannot be told not to migrate itself** (assumption 17 in the brief): give pg-boss its own database role with schema-changing rights **confined to the pg-boss schema only**, separate from the application's runtime role for tenant tables, and record the change in this ADR.

### Confirmed defaults

- **Node and pnpm versions are pinned at scaffold.**
- **Frontend baseline:** React, Vite and TypeScript, with TanStack Query for server state. The router is chosen in the design-foundation step; styling is ADR 0009.
- **Authorization matrix and a pure `can` function live in `packages/shared`** (so the UI can show or hide controls), while enforcement (the membership lookup and the route hook) lives in `apps/api`.
- **ESLint** (flat config) carries the boundary, raw-SQL and role-name rules.

## Consequences

**Easier**
- Rules from ADRs 1 to 6 become tooling: lint boundaries, a route-policy enumeration test, a classification test and a role-name lint all run in CI.
- A clear explanation of where each concern lives, and clear dependency directions.
- The worker and API share one tested data layer.

**Harder**
- Two deployables plus a worker; the same-site setup (CORS or proxy, Origin checks) is ours to build and test.
- Without task caching, CI time will grow; Turborepo is the planned answer.
- Drizzle's current behavior must be verified on several points before anything depends on it.

**Known gaps (named, not hidden)**
- **Shared server-side domain logic has no package yet.** The structure has `shared` (no server dependencies) and `db` (persistence only), but the API and the worker will share some logic, for example the Stripe mirror upsert used by the checkout return path and the webhook worker (ADR 0006), and session cleanup. Rule 10 settles the rule now and defers creating the package until a step needs it. Until then, no such logic is written, and none is added to `packages/db`.
- **Unverified claims** about Fastify, Drizzle, pg-boss, Zod integration and the lint tooling are collected in the brief's "Assumptions to verify at implementation".
- A SPA has no server rendering; that is acceptable for an app behind login. A public marketing page is out of scope.
- **Testing and styling tooling** are decided in ADRs 0008 and 0009; this ADR assumes nothing about them except that tests run against a real PostgreSQL.

**Required tests** (`CLAUDE.md` rule 6)
- **Driver boundary:** a deliberately violating fixture that imports the driver or the ORM from `apps/api`, `apps/worker` or `apps/web` fails the lint step in CI; so does one that imports `packages/db` from `apps/web`.
- **Raw SQL ban:** a fixture with raw SQL outside `packages/db` fails CI (ADR 0001).
- **Role-name ban:** a fixture comparing a role name outside the authorization module fails CI (ADR 0004).
- **Route policies:** a test enumerates every API route and its declared policy and fails on a route with none (ADR 0004); a deliberately undeclared route fixture is rejected.
- **Least privilege:** the runtime role cannot run DDL (creating or altering a table fails), and the migration role can.
- **Migrations:** a fresh database migrates from scratch in CI, and the schema definition and the migration files agree (no pending diff).
- **Jobs spike (ADR 0005):** a rolled-back transaction leaves no job, and a committed one leaves exactly one.
- **Validation:** invalid API input, an invalid job payload and a missing or invalid environment variable are all rejected at the boundary, and the process fails fast on bad configuration.
- **Worker boundary:** the worker cannot import the driver or `apps/*` internals, and runs handlers through the data layer.
- **Webhook raw body:** the webhook route receives the raw body (ADR 0006).

## Diagram

Decision flow (source: [docs/diagrams/0007-stack-decision.mmd](../diagrams/0007-stack-decision.mmd)):

```mermaid
flowchart TD
    Q{"Repo, stack and<br/>data access"}
    Q --> S["Stack"]
    Q --> O["ORM / query layer"]
    Q --> T["Monorepo tooling"]

    S --> S1["S1. Fastify API + React/Vite SPA + worker"]
    S --> S2["S2. Next.js full-stack + worker"]
    S --> S3["S3. NestJS API + React + worker"]
    O --> O1["O1. Drizzle"]
    O --> O2["O2. Prisma"]
    O --> O3["O3. Kysely"]
    T --> T1["T1. pnpm workspaces only"]
    T --> T2["T2. + Turborepo"]
    T --> T3["T3. Nx"]

    S1 ==>|"chosen (ADR 0007)"| R1["Explicit API boundary<br/>route policy registry, raw SQL and driver only in packages/db"]
    O1 ==>|"chosen"| R2["Migrations are reviewed SQL files<br/>tenant scoping built by us, not the ORM"]
    T1 ==>|"chosen"| R3["Turborepo can be added later<br/>if build or CI time hurts"]

    S2 -.->|"revisit if"| RS2["Speed to a working product matters more<br/>than explicit enforcement points"]
    S3 -.->|"revisit if"| RS3["A larger team needs enforced structure<br/>and dependency injection"]
    O2 -.->|"revisit if"| RO2["Team productivity and tooling matter more<br/>than SQL-level control"]
    O1 -.->|"jobs spike fails"| RF["Superseding ADR picks the fallback"]

    classDef chosen stroke-width:3px
    class S1,O1,T1 chosen
```

Package boundaries (source: [docs/diagrams/0007-package-boundaries.mmd](../diagrams/0007-package-boundaries.mmd)). Red lines are forbidden imports, enforced by lint rules in CI. The future package for shared server-side logic (rule 10) is not drawn because it does not exist yet.

```mermaid
flowchart LR
    web["apps/web<br/>React + Vite"]
    api["apps/api<br/>Fastify"]
    worker["apps/worker<br/>pg-boss handlers"]
    shared["packages/shared<br/>Zod schemas and types"]
    db["packages/db<br/>scoped data layer, system context,<br/>migrations, the only driver import"]
    driver[("Drizzle and the Postgres driver")]
    pg[("PostgreSQL")]

    web --> shared
    api --> shared
    api --> db
    worker --> shared
    worker --> db
    db --> shared
    db --> driver
    driver --> pg

    web -.->|"forbidden, lint boundary rule"| db
    web -.->|"forbidden"| driver
    api -.->|"forbidden, lint boundary rule"| driver
    worker -.->|"forbidden, lint boundary rule"| driver

    linkStyle 8,9,10,11 stroke:#d33,stroke-width:2px
```

Deploy and migration flow, including who runs the pg-boss migration (source: [docs/diagrams/0007-deploy-migration-sequence.mmd](../diagrams/0007-deploy-migration-sequence.mmd)). This diagram shows the confirmed migration approach above.

```mermaid
sequenceDiagram
    autonumber
    participant CI as CI and deploy pipeline
    participant Mig as Migration role
    participant DB as PostgreSQL
    participant App as API and worker with the runtime role

    CI->>CI: Run lint boundary rules, route policy test, classification test and the test suite
    alt Any check fails
        CI-->>CI: Stop, nothing is deployed
    else All checks pass
        CI->>Mig: Run the migration command before the new version starts
        Mig->>DB: Apply the reviewed SQL migrations (ORM migration history)
        Mig->>DB: Apply the pg-boss schema migration (separate, outside the ORM history)
        Mig-->>CI: Success, or fail the deploy
        CI->>App: Start the new API and worker versions
        App->>DB: Connect with the runtime role (data access only, no schema changes)
        App->>DB: pg-boss starts and checks the schema version without migrating
    end
```

This ADR defines no data model, so it has no ER diagram.

## How I'd explain this in an interview

"It's a pnpm monorepo with three apps, a Fastify API, a React/Vite SPA and a separate worker, and two packages: shared Zod schemas, and a data-layer package. The data layer is the only place allowed to import the database driver or write SQL, and that's enforced by lint boundary rules in CI, not by convention, so tenant scoping can't be bypassed by an import. The API lets CI list every route and its declared permission policy, and a route with none fails the build, so deny-by-default is checked mechanically. I chose a separate API over Next.js because the parts I care about, tenant scoping, authorization and webhooks, are easier to enforce and explain at an explicit boundary. The cost is that same-site cookies across web and API are mine to set up, either subdomains or a reverse proxy. I picked Drizzle because migrations are plain SQL I can review and constraints like composite foreign keys and check constraints live in the database, but it's gated by a spike proving pg-boss jobs share its transaction, and if that fails I supersede the ADR. Migrations, including pg-boss's own, run in the pipeline under a separate role, so the running app never has schema-changing privileges."

**Περίληψη:** Επιλέξαμε monorepo με pnpm: apps/web (React/Vite), apps/api (Fastify) και apps/worker, μαζί με packages/shared (Zod) και packages/db (scoped data layer). Μόνο το packages/db μπορεί να εισάγει driver ή να γράφει SQL, και αυτό επιβάλλεται από lint boundary rules στο CI. Για ORM επιλέξαμε Drizzle με migrations σε SQL που ελέγχονται, υπό τον όρο ότι το jobs spike θα αποδείξει ότι το pg-boss μοιράζεται το transaction· αλλιώς γράφεται νέο ADR. Το pg-boss migration τρέχει από το pipeline με ξεχωριστό migration role (πρόταση προς επιβεβαίωση), και η τελική επιλογή subdomains ή reverse proxy μένει για τη φάση του deploy. Ανοιχτό κενό: δεν υπάρχει ακόμα package για κοινή server-side λογική.

## Amendments

### 2026-10-21: capability checks move to the runnable spike

- **What changed:** rule 7 says the ORM constraints this ADR relies on are "verified in the first data and jobs steps", and rule 8 gates Drizzle on the jobs spike. In the revised build order these are checked together in the runnable spike in the Foundation phase (step c), before the data-and-tenancy step: Drizzle and pg-boss sharing one transaction, composite foreign keys, CHECK constraints and advisory locks. Case-insensitive email is still checked in the data-and-tenancy step. The fallback if a check fails is unchanged: work stops and a superseding ADR picks the fallback.
- **Caused by:** the consistency review finding C-02 and the build-order resolution in the project brief.
- **The original text above is unchanged.**

### 2026-10-21: `apps/ops` is added for the maintenance commands

- **What changed:** the structure lists five folders. A sixth is added, `apps/ops`, a command-line app with three commands: **migrate** (the reviewed SQL migrations and the pg-boss schema migration), **partition maintenance** (ADR 0010) and **erasure** (ADR 0010). The SQL and the database driver stay in `packages/db`, which exports the functions; `apps/ops` is a thin command layer over them, so rule 1 stands.
- **Boundary rules:** `apps/ops` **may import `packages/db` and `packages/shared`, and is imported by nothing.** `apps/api`, `apps/worker` and `apps/web` never import it, and it never imports the driver or the ORM itself. Each command receives only its own credentials (the migration role for migrate and partition maintenance, the erasure role for erasure); the API and the worker never hold them. Lint boundary rules enforce this, with violating fixtures: an application importing `apps/ops` fails CI, and `apps/ops` importing the driver fails CI.
- **Caused by:** the consistency review finding C-08 and ADR 0010.
- **The original structure and the package-boundaries diagram above are unchanged;** the diagram shows the original five folders.

### 2026-10-23: the audit tables are hand-written SQL migrations, and the drift check sees them through the catalog (A1)

- **Original rule refined:** rule 6 ("Migrations are reviewed SQL files ... written in SQL where the tool cannot express them") and the required test "Migrations" (the schema definition and the migration files agree).
- **What changed:** `drizzle-kit` cannot describe `PARTITION BY`, which ADR 0010 needs for `audit_logs` and `audit_subjects`. Those tables, their partitions, their DEFAULT partitions and their triggers are therefore **hand-written SQL migrations** (added with `drizzle-kit generate --custom`). They are **not described in `schema.ts`** and are **left out of the generated diff**. The migration check sees them through its second prong, the catalog of the migrated database compared with a committed expected dump (see the amendment on the two-prong drift check below), never through `generate`.
- **Evidence:** decision note N55 and `packages/db/test/migrations.test.ts` ("a hand-written PARTITION BY table survives drizzle-kit"): after a hand-written partitioned table is added, a second `generate` still says "No schema changes", and the table and its row stay. **Negative control:** `drizzle-kit push` without a `tablesFilter` read each partition as an ordinary table missing from the schema and dropped the partitions and the row in them; this is why `push` is banned in this repository (decision note N56, `tools/test/no-drizzle-push.test.ts`). **Limit:** the evidence uses a stand-in partitioned table (`packages/db/spike/drizzle/0001_partitioned_stand_in.sql`), not the real audit tables. The partitioning behaviour itself is checked in the first sub-step of the audit foundation (checklist S11, assumption 33), and nothing here is a result of that check.
- **What the spike showed:** The migration tool cannot describe partitioned tables, so we write them by hand, and a second check against the live database catches mistakes the tool cannot see.
- **Caused by:** candidate amendment A1 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: the Drizzle versions are pinned exactly, and drift is checked in two prongs (A2)

- **Original rule refined:** decision O1 (Drizzle), rule 6, and the required test "Migrations" ("the schema definition and the migration files agree (no pending diff)").
- **What changed:** `drizzle-orm` is pinned to **0.45.4** and `drizzle-kit` to **0.31.11**, exact versions recorded in the lockfile. "No pending diff" is checked in **two prongs**, because `drizzle-kit generate` compares `schema.ts` with the migration snapshots and **never connects to a database**: **(1)** `generate` runs on a copy of the migrations folder and the check fails if a file appears; **(2)** the SQL really applied to an empty database is dumped from the catalog (tables, columns, constraints, indexes) and compared with a committed expected dump, which catches a migration that was edited by hand. `drizzle-kit check` validates only the migration history and is not a drift check (documented in the documentation pass, not exercised in the spike).
- **Evidence:** decision notes N53 and N55 and `packages/db/test/migrations.test.ts`. **Negative controls:** a column added to a copy of `schema.ts` without a migration fails prong 1; a migration copy with `varchar(10)` instead of `text` changes the dump, fails prong 2, and leaves prong 1 green, which is why both are needed. Three mutations of the real files (a column added to `schema.ts`, a hand-edited migration, the table filter removed) were each caught and restored byte for byte. `tools/test/pnpm-policy.test.ts` asserts that the lockfile holds exactly one version of `pg` (note N53).
- **What the spike showed:** One check compares the code with the migration files, another compares the migration files with what the database really contains, and each catches what the other misses.
- **Caused by:** candidate amendment A2 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: Drizzle stays on the stable 0.45 line, and `packages/db` is the containment boundary for an upgrade (A11)

- **Original rule refined:** decision O1 (Drizzle) and its "strongest argument against" ("Drizzle is younger than Prisma, with fewer guardrails and a history of tooling and API changes").
- **What changed:** Drizzle stays on the **stable 0.x line, pinned to exact versions** (see the amendment on the pins above). The line's release cadence has slowed: **6 stable `drizzle-orm` releases in the 12 months to 2026-10-21 against 29 in the 12 months before**, with a gap of about six months between 0.45.2 (2026-03-27) and 0.45.3 (2026-09-21), while a 1.0 line exists only on the `beta` and `rc` tags (`rc.4`, 2026-06-27). Moving to 1.0 is a decision with its own spike and is not made here. Because only `packages/db` imports the ORM and the driver (rule 1, enforced by lint), **`packages/db` is the containment boundary** for a later upgrade.
- **Evidence:** the cadence figures are documented facts from the npm registry, read on 2026-10-21 (the maintenance-signals table in the project brief), not a runtime result. The runtime condition for pinning is met: checklist S1 to S7 passed on the pinned versions (notes N57, N59, N61, N62 and N63, in `packages/db/test/capabilities.test.ts`, `advisory-lock.test.ts`, `enqueue-transaction.test.ts` and `pgboss-spike.test.ts`). The optional estimate of a 1.0 migration (checklist S14) was not run.
- **What the spike showed:** The pinned version does everything we need, but its makers release it rarely now, so we stay on it on purpose and keep all use of it inside one package.
- **Caused by:** candidate amendment A11 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: case-insensitive email is a unique index on `lower(email)` (A13)

- **Original rule refined:** the context constraint from ADR 0002 ("emails are case-insensitive and unique (`citext` or a unique index on `lower(email)`)") and rule 6 (constraints "written in SQL where the tool cannot express them", including case-insensitive email).
- **What changed:** The mechanism is a **unique index on `lower(email)`** on a plain `text` column, accepted by the owner on 2026-10-22. Drizzle writes the index (``uniqueIndex(...).on(sql`lower(${t.email})`)``) and `generate` emits it, so no `CREATE EXTENSION` migration, custom column type or hosting permission is needed. Every lookup is written `lower(email) = lower(input)`, and **one data-layer function owns the email lookup and the upsert**, because a plain equality lookup is case-sensitive and silently finds nothing, and insert-or-update by email cannot be written with Drizzle's `onConflictDoUpdate` (the real upsert is `on conflict (lower(email))` in raw SQL). That function is a registered raw-SQL module under the amendment on registered modules below (exceptions-register row 17, status Proposed until its file exists).
- **Evidence:** decision notes N58 and N66 and `packages/db/test/capabilities.test.ts` (5a, 5b): both designs reject `ann@example.COM` after `Ann@Example.com` (23505), keep the stored case and pass both drift prongs; `lower(email)` is simpler to install and migrate, `citext` simpler to use, and by the three criteria written in A13 the former is simpler. **Not tested:** `citext` with the real database roles, index-only scans, `LIKE` and sorting, and non-ASCII case folding.
- **What the spike showed:** Two ways of ignoring capital letters in emails both work; we took the one that needs no database add-on, and because it must be queried a particular way, one function owns every email lookup.
- **Caused by:** candidate amendment A13 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: the organization membership hook runs at `onRequest` (A14)

- **Original rule refined:** "Confirmed defaults": "enforcement (the membership lookup and the route hook) lives in `apps/api`".
- **What changed:** The route hook that performs the membership lookup is a Fastify **`onRequest`** hook on the organization group's plugin, **not a `preHandler`**. The rule that the API enforces it, and where, is unchanged. The reason, the evidence and the amended request sequence are in the amendment of the same date to ADR 0011, which owns the rule.
- **Evidence:** decision note N68 and `apps/api/test/spike/organization-group.test.ts` ("the hook runs before the body is parsed, which is why it is an onRequest hook"), on Fastify 5.12.7.
- **What the spike showed:** The door check has to happen before the request body is opened, or a stranger who sends broken data gets a different answer from one who sends good data, and can tell that the organization exists.
- **Caused by:** candidate amendment A14 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: raw SQL is allowed only in registered modules of `packages/db/src` (A16)

- **Original rule refined:** rule 1 ("Only `packages/db` may import the database driver, the ORM, or write raw SQL") and rule 5 ("Raw queries are banned outside the data layer").
- **What changed:** Rules 1 and 5 stand: outside `packages/db` raw SQL stays banned. **Inside `packages/db/src`, raw SQL is allowed only in files listed in the exceptions register of the project brief**: the `sql` tag and `new SQL()`, importing `pg`, and calling `.execute()`, `.query()` or `.$client` are each banned there unless the file has its own scoped block in `eslint.config.js` that lifts only the rule it needs, with a reason and a register row (inline disable comments are inert). The tests and the spike under `packages/db` are outside this rule on purpose; the landing table records when to revisit that. Today the registered files are `migrate.ts` (row 13), `jobs/install.ts` (14) and `jobs/enqueue.ts` (15); the lock module and the email lookup and upsert are Proposed (16, 17). **A known gap stays open and registered:** `createJobs` returns a `PgBoss` whose `getDb().executeSql()` runs raw SQL (row 18), banned by name in the apps until the jobs step closes it.
- **Evidence:** decision notes N71 to N76. `tools/test/lint-boundaries.test.ts` lints 47 fixtures that must fail and must pass (113 expectations on the five new rules); `tools/test/lint-db-exceptions.test.ts` shows that each registered file, linted as an unregistered copy, trips exactly the rules its exception lifts; `tools/test/db-public-surface.test.ts` reads the types of the public entry and flags anything that exposes raw SQL or a connection (18 negative controls). 30 mutations of the real configuration and sources were each caught and restored byte for byte. **Limits:** CI turning red on a violation was not demonstrated, and one rule (`.execute()`, `.query()`) works by name only because lint has no type information.
- **What the spike showed:** Keeping raw database commands out of the apps was not enough: inside the data package they can also skip the customer checks, so every file that may use them is now on a short, reviewed list.
- **Caused by:** candidate amendment A16 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-10-23: a fourth ops command, `bootstrap`, creates the roles, and `migrate` is implemented (step c2)

- **Original rule refined:** the amendment of 2026-10-21 "`apps/ops` is added for the maintenance commands" (a command-line app with three commands, "each command receives only its own credentials ... the API and the worker never hold them"), and "Who runs the pg-boss schema migration (confirmed)".
- **What changed:** `apps/ops` has a **fourth command, `bootstrap`**, run once per server and database by an operator who holds the **admin credential** (`ADMIN_DATABASE_URL`: the server's superuser locally and in CI; on a managed host an owner account with `CREATEROLE`, which works on PostgreSQL 18.6, with the final word left to the hosting step). It creates the three roles of the brief's "Database roles" section with fixed names (`saas_runtime`, `saas_migration`, `saas_erasure`), `LOGIN` and nothing else, with the passwords of the three role URLs, and sets who may connect and use schema `public`, leaving nothing to `PUBLIC`. It is idempotent: a second run changes nothing, and a role that was edited by hand is put back. It is the one command that reads more than one credential, and the **only reader of the admin credential** besides the test harness: the loaders of the API, the worker, `migrate` and `erasure` drop it, and a scan test fails if any other source file names it. No message or log of any command prints a URL or a password. The **`migrate` command is now implemented**: under the migration role only (it refuses a URL with another user, so the admin or the runtime role can never own the tables) it applies the reviewed SQL migrations, installs or upgrades the pg-boss schema by starting pg-boss itself with migrating switched on, and re-grants the runtime role exactly `USAGE`, `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the pg-boss tables; it stops before changing anything if the runtime role does not exist. Rule 1 stands: the SQL and the driver stay in `packages/db`, which exports the functions, and `apps/ops` is the thin command layer.
- **Evidence:** decision notes N81 to N83 (sub-step 1 of step c2); `packages/db/test/roles.test.ts` (23 tests) and `packages/db/test/ops-commands.test.ts` (13 tests, the real command line against a real PostgreSQL, with the upgrade path shown by rolling the pg-boss schema back one version); `apps/ops/test/commands.test.ts` and `apps/ops/src/env.test.ts`; `tools/test/admin-credential.test.ts`; exceptions-register rows 19 and 20. **Limits:** only the local PostgreSQL 18.6 was used; an admin that did not itself create the roles was not tried; the passwords are fake and travel in `CREATE ROLE` statements.
- **What it means in plain words:** someone with the master key creates the three staff keys once, in a way that is safe to repeat and never prints a password, and only the renovation crew's key can change the building.
- **Caused by:** the plan of step c2 and the owner's decision D1 of 2026-10-23.
- **The original text above is unchanged.**

### 2026-11-02: the evidence for A1 is deleted with the spike and moves to S11 (the audit foundation)

- The test cited above as A1's evidence (`packages/db/test/migrations.test.ts`, "a hand-written PARTITION BY table survives drizzle-kit") and its stand-in table (`packages/db/spike/drizzle/0001_partitioned_stand_in.sql`) were deleted with `packages/db/spike/` in data-foundation sub-step 4 (note N132), so A1 stands without a test that runs until the first sub-step of the audit foundation (checklist S11, landing table) re-proves it on the real audit tables (see the Evidence relocation table of the project brief (note N134)); the original text above is unchanged.

### 2026-11-02: the evidence cited by A2, A11 and A13 was deleted with the spike and moved (evidence relocation)

- The test files that A2 (`migrations.test.ts`), A11 and A13 (`capabilities.test.ts`) cite as evidence were deleted with `packages/db/spike/` in data-foundation sub-step 4, so each claim is now read where the Evidence relocation table of the project brief (note N134) says (the two drift prongs and the `lower(email)` index on the real folder and tables, the upsert findings re-shown in sub-step 5, the rest in git: `main` at `91122cd` still has every deleted file (`git show 91122cd:<path>`)); the original text above is unchanged.

### 2026-11-02: `packages/core` for server-side infrastructure, `pg-boss` only in `packages/db`, and a split public entry (jobs-and-email step)

- **Original rule refined:** rule 10 ("Shared server-side logic gets its own package, created when first needed"), rule 1 (only `packages/db` touches the driver and raw SQL) and the amendment of 2026-10-21 that added `apps/ops`.
- **What changed (decided by the owner, 2026-11-02):**
  1. **The package is `packages/core`, created in the jobs-and-email step, for server-side infrastructure only: logging, graceful shutdown and mail.** It holds **no domain logic**, and it **imports nothing from `packages/db` and nothing from the apps** (it may import `packages/shared`). This is narrower than rule 10's example, which let such a package import `packages/db`; domain logic shared by the API and the worker (for example the Stripe mirror upsert) still needs its own decision when it first appears. The apps `api` and `worker` may import it; `apps/web` may not. **An import scan in `tools/` enforces it**, with a violating fixture for each direction.
  2. **`pino` 10.4.0 is the logging library** (a direct dependency of `packages/core`; the API already runs it through Fastify). One redacting logger and one shutdown helper replace the two copies in `apps/api` and `apps/worker`, and the copies and their tests are deleted in the same change.
  3. **`pg-boss` is imported only inside `packages/db`.** A lint rule bans it elsewhere, with a fixture for every import form (the `packages/db` tests keep access).
  4. **`@saas/db` has two entries:** `@saas/db` (the scoped layer and the jobs facade, for `api` and `worker`) and `@saas/db/ops` (migrate, bootstrap, the pg-boss schema and queue creation, for `apps/ops`). The frozen allowlist of export names splits in two, the surface test runs on both, and the boundary rules let applications import only the first. The by-name ban of `createJobs` and its known-gap entry go away with the function.
  5. **`createDatabase`'s `onError` becomes required**, and every app wires it to its logger.
- **Evidence:** the decision notes of the jobs-and-email step in the project brief. **Items 3, 4 and 5 are built (sub-step 2, notes N153 to N155):** `boundary:pgboss` with a fixture for every import form, the two entries and two allowlists with the surface test on both, and `onError` required; 28 mutations of the real files were each caught. **Items 1 and 2 (`packages/core` and `pino`) are built (sub-step 4, notes N162 to N165):** the content rule is held by three lint tags with fixtures for every import form (`boundary:core-isolation`, `boundary:core-users`, `server:no-console` and, added at the owner's request, `server:static-log-messages`: a log message is a fixed string) and by a scan in `tools/` that reads the files and the manifest itself; 45 mutations of the real files were each caught; `pnpm signals` passes on Linux with the new code. One consequence beyond the text above: `packages/db` may not import core either, so the persistence layer stays free of logging.
- **What it means in plain words:** one shelf for the tools every server process needs, with a rule on the door that nothing about customers or money goes on it; and the vault key (`pg-boss`) stays in the vault.
- **Caused by:** the landing rows "the shared server package", "split the public entry", "close register row 18" and "`createDatabase`'s `onError`", and the owner's decisions D3, D4 and D8 on the plan.
- **The original text above is unchanged.**

### 2026-11-03: what "data access only" means for the runtime role on the pg-boss schema (jobs-and-email step, sub-step 3)

- **Original rule refined:** "The **runtime role** (API and worker) has data access only: no DDL" (the section on who runs the pg-boss schema migration), and the tests' "the runtime role cannot run DDL".
- **What the runtime role really holds on the pg-boss schema** (built by `ops migrate`, listed in `packages/db/grants-manifest.txt`, probed in note N158): `USAGE` on schema `pgboss` and `SELECT, INSERT, UPDATE, DELETE` on every table in it. So it **can create and delete a standard queue**, because that is rows in `pgboss.queue`, not a change of the schema. It **cannot create a partitioned queue** (that needs `CREATE` on the schema: SQLSTATE 42501, "permission denied for schema pgboss") and it **cannot run DDL** in the schema or anywhere. `EXECUTE` on the pg-boss functions is `PUBLIC`'s (the landing row for the hardening step). The convention that only `ops migrate` creates queues (`ensureQueues`, under the migration role) is held by a scan test, not by a grant; narrowing the grant breaks the scheduler's start, and the options are in the landing table (the hardening step).
- **Evidence:** `packages/db/test/jobs-queues.test.ts` ("what the RUNTIME role can and cannot do with the queues") and note N158 of the project brief.
- **Caused by:** a probe in sub-step 3 that disproved the sentence "the runtime role cannot create queues" (note N159).
- **The original text above is unchanged.**

### 2026-11-03: the spike test that this ADR cites as evidence is retired (jobs-and-email step, sub-step 5c)

- **What changed:** the **Evidence** line of the pg-boss pinning amendment cites `packages/db/test/pgboss-spike.test.ts` (checklist S1 to S7). That file is deleted. Where each of its assertions went (or that it was given up on purpose) is the map in note N176 and the evidence relocation table of the project brief; `capabilities.test.ts` was deleted earlier (note N132). `createJobs` and `installJobsSchema` are deleted with it, and the allowlist of the ops entry has 16 names instead of 17. The `signals` job of the CI workflow now has the same PostgreSQL service as the other jobs and runs `ops bootstrap` and `ops migrate` before the check (note N177).
- **Caused by:** the owner's instruction for sub-step 5c, and the landing row "`createJobs` and the spike's `enqueue` helper stay as internals".
- **The original text above is unchanged.**

### 2026-11-13: A1's evidence is back, on a copy of the real migrations folder (audit foundation stop 1, notes N260 and N261)

- **What changed:** the amendment of 2026-11-02 said that A1 ("the partitioned audit tables are hand-written SQL migrations, outside the generated diff") had no running test after the spike was deleted. It has one again: `packages/db/test/audit-a1-drizzle-kit.test.ts`. On a copy of the real migrations folder, `drizzle-kit generate --custom` adds one empty migration; filled with partitioned tables (in schema `audit` and in `public`), a second `generate` says "No schema changes, nothing to migrate" and writes nothing. The real `runMigrations` applies the copy and the partitions exist. Drift prong 2 lists a hand-written partitioned table of `public` with its partitions. **Controls:** with the custom migration in the folder, a column added to `schema.ts` is still detected; the real folder's dump does not list the stand-in.
- **The configuration question of the landing row (a `tablesFilter` for the audit tables) is answered with a `schemaFilter`** (the owner's decision D9): the real `drizzle.config.ts` names `schemaFilter: ["public"]`, so `pull`, `studio` and the banned `push` stay out of schema `audit`. Shown: `pull` with it describes `public` and nothing of `audit`, and with `audit` added (the control) describes the audit table; `push` with it leaves the audit schema, its partitions and its row alone, and with `audit` added (the control) drops the partitions and the row, as note N55 found on the spike. **Recorded fact:** drizzle-kit 0.31.11 behaves the same with no `schemaFilter` at all, so the line makes today's default explicit and pinned by a test (which fails if an upgrade changes it); it is not a protection the default lacks.
- **Two limits, recorded for the audit foundation's stop 2:** drift prong 2 (`dumpCatalog`) reads schema `public` only, so it does not see the audit schema yet (a test marks it as a known gap, to be turned around when stop 2 extends the dump and the expected catalog); and `studio` was not run (it is an interactive server), so it is covered by the shared configuration, not by a test.
- **The original text above is unchanged.**
- **Περίληψη:** το A1 έχει ξανά τεστ που τρέχει, πάνω σε αντίγραφο του πραγματικού φακέλου migrations: ένας χειρόγραφος πίνακας με PARTITION BY επιβιώνει του `drizzle-kit generate`. Το config παίρνει `schemaFilter: ["public"]`, ώστε τα pull και push να μη βλέπουν το schema `audit`. Η drizzle-kit 0.31.11 κάνει ήδη το ίδιο από προεπιλογή, οπότε η γραμμή απλώς κάνει τη συμπεριφορά ρητή και ελεγμένη. Το prong 2 δεν διαβάζει ακόμη το `audit` (stop 2).
