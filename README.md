# SaaS platform

[![CI](https://github.com/mariokonnari/saas-platform/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mariokonnari/saas-platform/actions/workflows/ci.yml)

A multi-tenant B2B SaaS, built as a **portfolio project to prepare for interviews**. The product domain is deliberately secondary (organizations own "projects"). The purpose is to practise, and to be able to explain, how the hard parts of a SaaS are handled: tenant isolation, access control, authentication, billing and reliability. It is a one-person learning project, not a product. It has no users and is not deployed.

**Current stage: scaffold. No product feature exists yet.** What exists is the foundation: decisions, tooling, local services, guardrails, CI, and thin shells of the API, worker, ops tool and web app.

> Built with Claude Code, an AI coding assistant. I made the architectural decisions (each recorded as an ADR with the options considered), and I reviewed and approved every change before it was committed.

## Status

| Area | Status | What exists, or what is planned |
|---|---|---|
| Decisions | Built | 11 ADRs (tenancy, data model, auth, RBAC, jobs, Stripe, stack, testing, styling, audit log, organization selection), a project brief, and a check of the official documentation behind the blocking assumptions |
| Workspace and toolchain | Built | pnpm workspaces (4 apps, 2 packages, a tools workspace), Node 24.22.0, pnpm 12.14.0, strict TypeScript |
| Local services | Built | PostgreSQL 18.6 and Mailpit in Docker Compose; typed environment loading per app |
| Lint and test guardrails | Built | Import-boundary rules proven by fixtures that must fail; a two-layer skipped-test guard; Vitest in every workspace; a raw-SQL ban inside `packages/db/src` (registered files only) and a ban on deep imports of `@saas/db`, proven by fixtures and by mutations of the real config; a type-level test of the public surface of `@saas/db` (one known gap, recorded and fenced) |
| API, worker, ops, web shells | Built | Fastify `GET /health` only, redacting logger, generic error handler, graceful shutdown; worker and ops entry points that do nothing yet; a React placeholder page behind a dev proxy |
| CI | Built | GitHub Actions: `check`, `guard` and `signals` jobs, actions pinned to commits |
| Runnable spike (Drizzle, pg-boss, route registry) | Built (merged) | Experiments on a real PostgreSQL, each shown to fail when its protection is removed. Proven: a job enqueued in a database transaction exists exactly once, or not at all if the transaction fails (also when the commit itself fails, and with ten at once); database constraints that stop one organization's rows from pointing at another's; advisory locks, including how they leak on a pooled connection; a Fastify route registry that refuses a route with no policy; one membership check for a whole organization area, with identical 404s for strangers; webhook signature checking on the raw body; migration drift checks. Also built: a raw-SQL ban (lint rules and a test of the public types of the data package). Nothing failed. Found and recorded: four limits of the database toolkit, one hole in the public surface (a job-queue handle that can run SQL, fenced until the jobs step), and seven amendments to the decisions, applied to the ADRs on 2026-10-23 as dated entries (the original text is unchanged). Some parts are only partly proven and owned by later steps (retries and scheduling of jobs, real database roles, a request with a real database), and three experiments were not run (audit-log partitioning, the design toolkit, Stripe). **The database spike's code and its two test files were deleted in the data foundation (sub-step 4):** the real migrations and the data-foundation tests carry what still applies. Of what the deletion touched ([the brief](docs/project-brief.md), note N132): one canary for a Drizzle issue is carried by a text scan, another canary is lost (the push ban still holds), and the running evidence for one amendment is gone until the audit foundation re-proves it. CI was reported green by the maintainer on the pull request before the merge; it has not been shown to fail a real violation. Results: [the brief](docs/project-brief.md#assumption-status-after-the-spike-sub-step-g-2026-10-23) |
| Test harness and database roles | Built (merged) | **Done (sub-steps 1 to 3):** the three real database roles (runtime, migration, erasure), an idempotent `ops bootstrap` command that creates them, and `ops migrate` (reviewed migrations, pg-boss install and upgrade, the runtime role's grants), proven against a real PostgreSQL with negative controls; no command prints a URL or a password. The test harness: a template database per run built by the real `ops migrate`, one clone per test file, tests connecting as the runtime role, cleanup of leftovers, and the number of files run at once computed from the server's `max_connections` (peak clones 4 with the cap and 10 without it, measured). The spike tests that need a real database (job enqueue in a transaction, the worker path, advisory locks, the Drizzle pooling leak) now run on the harness as the real runtime role. A committed grants manifest lists every schema, table, sequence and function with its owner and privileges and is compared with a migrated database in both directions; the proofs show the runtime role refused every schema change and the erasure role reaching nothing, with controls and mutation proofs. **Added in the data foundation (sub-step 7), on its branch:** the role statements of a run are serialized by a lock on the database `postgres`, so test runs started together no longer fail with `tuple concurrently updated` (measured: without the lock eight bootstraps together failed 40 times in 80, with it none in 160). **Known limits:** two test runs at once on one server are still not capped (the clones of both count against `max_connections`; the semaphore is a landing row of the brief); `EXECUTE` on pg-boss's functions is `PUBLIC`'s; the erasure role has no privilege on any table yet; a local run does not say which PostgreSQL major version it ran on |
| Design foundation | Built (merged) | **Done (d1):** Tailwind with the default theme never imported, the seven semantic tokens over primitive variables, a closed 4px spacing scale, a type scale and motion tokens that reduced-motion zeroes, one visible focus ring, and `docs/design-principles.md` (version 1). Guards, each shown to fail: a contrast test over 21 classified pairs (it caught a muted grey at 4.49:1 before it shipped), a scales test, a palette test that compiles the real stylesheet with Tailwind, six lint rules on colours, arbitrary values, the default palette, token roles, opacity and inline styles, and a scanner for CSS and HTML. The placeholder page now uses the tokens. **Done (d2):** the React Aria spike on `react-aria-components` 1.22.1 and jsdom: dialog, select, menu, tooltip and tabs pass 37 committed criteria, each shown against a naive version that fails and against mutations of the wrappers that turn tests red; React Aria's toast fails the live-region criteria, so the toast is our own; Tailwind's native data-attribute variants style every state (no plugin); axe runs in the component tests; a dev-only spike page was shown to be outside the production build (it was deleted in d4a); lint keeps React Aria inside `components/` and bans its unstable exports. **Done (d3a):** Inter Variable is vendored (three woff2 files, the OFL text and a provenance note with the package version and sha256 of each file; no font dependency), with our own `@font-face` (`unicode-range`, `font-display: swap`) and the stack that names SF first; a font scan of the real production build fails on any font file that is not on the hash allowlist and on anything named like an SF font, each shown with a stray-file control and a mutation. **Done (d3b):** a dev-only `/design` page (`pnpm dev`, then `/design`) shows every token with its value and contrast ratio, the type, spacing and radii scales and the focus ring, all read from the stylesheets and computed by the contrast test's own function; a real build, a real dev server and `vite preview` prove it is absent from production, each with a control. **Done (d3c):** own components, plain elements over the seven tokens with closed props: Button (primary, secondary, danger, ghost; hover, pressed, focus-visible, disabled with a visible reason, loading that keeps focus), Input (invalid with a message, disabled with a reason), Card, Badge (always a text label), Table (real table semantics) and Icon (`lucide-react` 1.57.0, stroke 1.5, one file, a closed set); every state is shown on `/design`; guards: a check of every colour combination read from the rendered classes, lint rules that keep the focus ring and confine the icon library to one file, and mutations of the real files. **Done (d4a):** the dialog (and a destructive alert dialog with a danger confirm button that starts on Cancel), select, menu, tabs, tooltip and our toast are on `/design`, live and as static previews of their pointer and key states, with keyboard and axe tests in every open state; the dialog scrim was computed at five opacities (at 10% the dialog edge was 1.02:1 from the page) and is now a derived state at 50%, where the dialog surface reaches 3:1 (3.27:1), by the owner's decision; three unclassified colour pairs found by the rendered check are now in the table; the spike page is deleted. **Done (d4b, docs only):** the final `docs/design-principles.md` (rules for every component, for permission-gated controls, the scrim and the Apple-like do and don't lists), and three amendments to ADR 0009 applied as dated entries with the original text unchanged (the toast is our own, the reason for choosing React Aria is its accessibility record, and lint is the only guard for arbitrary values). The web tests (28 files, 342 tests) pass in a pinned Linux container. **Known limits:** Tailwind cannot switch off arbitrary values, so the lint is the only guard for them; the rule for permission-gated controls is written and has no screen or test yet; no real-browser accessibility check exists until the auth step (Playwright arrives then); jsdom cannot show layout, rendered contrast, hover timing, animation or a screen reader, so a manual keyboard and screen-reader pass on `/design`, our toast included, and the check on an Apple device are still the owner's, at the polish phase; the lint reads strings and not classes, and the contrast test checks a pair table and not the rendered page |
| Tenant data layer (users, organizations, memberships, projects) | Done (merged) | **Done (all seven sub-steps):** the four tables (users, organizations, memberships, projects) as reviewed SQL migrations, with every constraint proven on a real PostgreSQL (case-insensitive unique email, per-organization project names, the four roles, a composite-key parent, RESTRICT foreign keys) and the runtime role's grants written by hand, including a column-level `UPDATE` that keeps a project's organization and creator immutable; the grants manifest now lists column privileges, and the migration drift check runs on the real migrations; a lint rule that fails when a relative import reaches into another workspace, in every import form and path shape (fixtures, a unit test of the path arithmetic, and mutations of the rule); a permanent test that only `packages/db` can resolve the database driver and ORM (it found that tools started through pnpm's command shims can, so it asks a clean process); and three text scans over the data package's SQL (no session-level advisory lock, no plain `SET`, an index predicate written with `sql`); and a table-classification test that reads the catalog of a migrated database and fails on a table, view or schema nobody declared, on a tenant-owned table without a NOT NULL `organization_id` that has a foreign key to organizations, and on a foreign key between two tenant-owned tables that does not pair `organization_id` (that last rule has no real instance yet, because no table is a child of a tenant-owned table, so it is shown on scratch tables). It is the first real entry in the protected-suites manifest. **The scoped data layer (sub-step 5):** a user is verified as a member of an organization once, by one query, and gets a sealed context that nothing else can make (a forged, cast or copied one is refused at run time, before a connection is taken); every tenant read and write then goes through that context in one transaction path that releases its connection even when `BEGIN` fails; the repositories (projects, memberships, the organization) take no organization parameter at all, and a rename moves `updated_at`; a member list returns only a user's id, name and email; the email function treats `A@x.com` and `a@x.com` as one person, makes one row under concurrent calls and never overwrites a name. The 14 new exports are frozen by an allowlist, and scans fail on a second transaction path or a second unscoped read. Each guard was broken on purpose and went red (36 mutations). **No app uses the layer yet.** **The cross-tenant leak suite (sub-step 6):** organization A, as each of its four roles and through the public API only, tries to read, list, rename, delete and create into organization B's projects, to see B's members and organization, to get a context for B, to pass a forged or copied context, and to confuse a shared pool or inject SQL as text; after each attack B's rows are read back straight from the database and must be unchanged. A registry lists every tenant-owned model and operation and fails CI when a table, a function or a test has no match, a control shows the suite really fails on an unscoped query, and a lint rule keeps raw SQL out of the suite. It is a protected suite (the guard fails if one of its tests is skipped, missing or fewer), and of 17 mutations of the real code, 15 turned named tests red (the two that did not are not tenancy properties, and other tests cover them). The same attacks over HTTP wait for the routes. **The bootstrap lock and the close-out (sub-step 7):** the test harness takes a session-level advisory lock on the database `postgres` around the role statements (the roles belong to the server and advisory locks to a database), on a dedicated client closed in `finally`; five mutations of it turn its seven tests red. A scan fails if any file under `packages/db/src` imports test support, `tools`, another workspace's package or `vitest`, and four tests fix the scope of the scan against session-level locks, which covers the shipped code and not the harness. The db workspace (364 tests) passes in a pinned Linux container on one CPU against a fresh PostgreSQL 18.6. The brief ends this step with an interview section and the list of what is not proven. **Known limits:** nothing yet uses the layer, so the attacks are not shown over HTTP (they wait for the routes); CI has not been shown to fail a real violation; two whole `pnpm test` runs at once were not tried (a small file in up to eight processes was: without the lock 7 of 16 failed, with it none); only PostgreSQL 18.6 was used; a context that was issued stays valid after its membership is deleted, which is why it must live for one request |
| Background jobs and email | In progress (sub-step 4 of 7) | Decided and designed: a jobs facade inside `packages/db`, the enqueue as a method of the scope, a Mailer interface with an SMTP adapter. Four experiments on pg-boss are recorded. **Built so far:** the queue registry (one system queue, strict ids-only payloads, a walker that refuses personal-data field names), `pg-boss` importable only inside `packages/db` (lint rule with fixtures), two entries of `@saas/db` (app and ops), and a required `onError`; `scope.jobs.enqueue` on both scopes, atomic with the transaction (a rollback removes the job, a commit keeps it, a failed statement leaves nothing), a sender inside `Database`, and `ensureQueues` run by `ops migrate`. `packages/core`: one redacting pino logger (it redacts email and SMTP fields too, and the error path of the database logs a class and a code only), one ordered shutdown, and a lint tag and a scan that keep it free of the data layer and the apps, used by the API and the worker. **Not built yet:** the worker's job runtime, the mailer and the demo |
| Auth | Planned | Sessions, the expired-session cleanup job, password reset, rate limiting |
| Audit log, authorization, organizations and invites | Planned | |
| Stripe, usage limits, security hardening, deployment | Planned | |

*This table is updated in the same commit that changes what is built.*

## Run it locally (Windows)

You need **Node 24.22.0**, **pnpm 12.14.0** (pnpm refuses an older Node) and **Docker Desktop** running. In PowerShell, from the repository root:

```powershell
Copy-Item .env.example .env       # local settings, git-ignored, fake values
pnpm install
docker compose up -d --wait       # PostgreSQL and Mailpit; the database tests in packages/db need it
pnpm dev                          # then open http://127.0.0.1:5180
```

Use `127.0.0.1`, not `localhost`. The page shows `API status: ok` when the API answers through the dev proxy. Ports, environment variables, troubleshooting and stopping everything are in [docs/local-development.md](docs/local-development.md).

## Tests and CI

```powershell
pnpm lint        # ESLint (boundary rules, no skipped tests) and the Prettier check
pnpm typecheck
pnpm test        # Vitest in every workspace
pnpm guard       # after pnpm test: fails if a protected test was skipped
pnpm build
```

- Unit and in-process tests cover the shells. Meta-tests prove that each lint rule and the skipped-test guard **fail** on deliberately violating fixtures. The tests in `packages/db` use a real PostgreSQL (throwaway `spike_*` databases, created and dropped by the tests): they need `docker compose up -d --wait` and **fail, never skip,** when it is down. In CI, the `check` and `guard` jobs each run a PostgreSQL 18.6 service container with fake credentials and pass its URL to the step that runs the tests.
- CI (`.github/workflows/ci.yml`) runs on pushes to `main` and on pull requests. `check` runs lint, typecheck, build and tests next to a PostgreSQL 18 service; `guard` is the skipped-test guard as its own job, with the same PostgreSQL service because it runs the same tests; `signals` sends a real SIGTERM to the compiled API and worker and needs Linux. Every action is pinned to a commit. A Playwright job is planned and deliberately absent.
- Whether a red job blocks a merge is a GitHub repository setting, not something in this code.

## Architecture

The decisions are the architecture: see the **[ADR index](docs/project-brief.md#adr-index)** and the [project brief](docs/project-brief.md), which also holds the build order, the exceptions register and the assumptions still to be proven. Each ADR has a Mermaid diagram in [docs/diagrams](docs/diagrams). The code is a pnpm monorepo; red arrows are imports the lint rules forbid.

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
    core["packages/core<br/>logging and shutdown, no domain logic"]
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
    worker --> core
    api --> core
    web -.->|"forbidden"| core
    core -.->|"forbidden"| db

    linkStyle 8,9,10,11,12,13,14,17,18 stroke:#d33,stroke-width:2px
```

Today `packages/db` holds the data layer and the job-enqueue layer, `packages/core` the logger and the shutdown, and `apps/worker` still has no job runtime, so parts of the diagram show the intended shape and the rules, not finished features.

## Known limits, and what this project does not claim

- **Not built, only designed:** tenant isolation, roles and permissions, authentication, jobs, billing, the audit log. They exist as ADRs and tests-to-be-written, not as working code.
- **JWT access tokens with refresh-token rotation are not built.** Server-side sessions were chosen instead ([ADR 0003](docs/adr/0003-auth-sessions-vs-jwt.md)), and the JWT design is explained there and not implemented.
- **Stripe will run in test mode only.** No real payments will ever be processed. Nothing about Stripe is built yet.
- **No deployment exists.** There is no hosting, no domain and no production configuration.
- **The database roles do not exist yet.** The three database URLs in `.env.example` point at one development user, so nothing proves least privilege today.
- **The first guards are partial.** The worker's logger does not redact, shutdown code is duplicated between the API and the worker, and the protected suites cover only the database layer so far (the classification test and the cross-tenant leak suite); the route-policy check does not exist yet. The brief lists each gap and where it will be closed.
- **Many technical claims are still unproven.** The brief's assumption table says which were checked in documentation, which were run, and which are open.
