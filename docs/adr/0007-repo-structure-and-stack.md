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
