# ADR 0008: Testing strategy

- **Status:** Accepted
- **Date:** 2026-10-21

## Context

Every earlier ADR ends with a list of required tests, and `CLAUDE.md` rule 6 says every security-relevant behavior gets one. Together they add up to well over a hundred: cross-tenant negatives, role-by-route matrices, concurrency (the last-owner rule, the advisory lock, the webhook race), time (session and invite expiry), least-privilege roles (the migration role versus the runtime role), catalog introspection (the table-classification test), and lint-fixture meta-tests that prove our guardrails really fail CI. This ADR decides what kind of tests carry that load and how they run.

Constraints from earlier ADRs:

- **ADR 0007:** tests run against a real PostgreSQL; the migration role and the runtime role are separate; lint rules are proven by deliberately violating fixtures.
- **ADR 0006:** CI must never call the real Stripe API; the Stripe module is reached through a thin interface.
- **ADR 0005:** the jobs spike is itself a test; job handlers run through the scoped data layer.
- **ADR 0001, 0004:** the cross-tenant leak suite, the route-policy check and the table-classification test are load-bearing.
- Development is on **Windows**, so a real Postgres means Docker Desktop (WSL2) or a native install. The tests only need a connection URL.

Everyday analogy: fire safety in a building. Unit tests check each fire extinguisher in the workshop. Integration tests run a real fire drill with the real alarm wired to the real doors. End-to-end tests evacuate the whole building with real occupants once in a while. Mocks are a cardboard model of the building: you can rehearse in it, but it cannot tell you whether a real door locks. Our security rules are about doors, so the tests that matter most run against the real building.

## Options

### Test shape

**A: Integration-first, few end-to-end tests.** Most tests call the API in-process against a real database; unit tests only for pure logic; a small Playwright suite for a few core flows.
- Pros: proves tenant scoping, constraints and policies for real; failures are located to one request and one query.
- Cons: slower, more setup (database per file, factories), and many concurrency tests that can flake.

**B: Classic pyramid with a mocked data layer.**
- Pros: fastest feedback; the shape interviewers know best.
- Cons: mocks cannot prove tenant scoping or constraints, which is the core of this project.

**C: End-to-end-heavy.**
- Pros: closest to user reality.
- Cons: slowest and flakiest; poor failure diagnosis; security rules tested only indirectly.

### Database in tests

**A: Template database per test file on a real Postgres server.** **B: One shared database with rollback per test.** **C: In-process PGlite.**

### Stripe and email in tests

**A: Own thin interface, an in-memory fake, and an opt-in contract check against Stripe test mode.** **B: Stripe's stripe-mock server.** **C: Recorded HTTP fixtures.**

## Decision

**Test shape A, database A and Stripe A.**

- **Recommendation at the time:** A in all three.
- **Strongest argument against shape A:** integration tests are slower and need more setup, and a failure points at a bigger slice of the system. The pyramid gives faster feedback and is the most recognized shape. Concurrency tests are the flakiest kind there is, and A has many of them.
- **Strongest argument against database A:** every contributor needs a running Postgres (Docker Desktop on Windows is heavy, and its licensing terms may matter), each test file costs a database clone, and CI needs a Postgres service. B is faster and simpler, and C needs no installation.
- **Strongest argument against Stripe A:** the fake is code we wrote, so it encodes our assumptions, and several Stripe behaviors are still unverified. A wrong assumption in the fake makes tests pass while production fails. stripe-mock at least derives from Stripe's real API schema.
- **Why we accepted these risks:** the bugs this project is about (a missing `organization_id`, a bypassed policy, a stale membership) live between layers, where mocks hide them; the tests that matter most (concurrency, roles, the jobs spike, catalog checks) are impossible or unproven under the alternatives; and scenario control is the only way to script the ADR 0006 failures.

### Rules: test shape

1. **Unit tests only for pure logic:** the `can` function and permission matrix, token hashing, validation schemas. No unit test mocks the data layer.
2. **Integration tests call the API in-process against a real database.** Handlers, authorization, scoping and constraints all run for real.
3. **Concurrency tests use deterministic coordination** (barriers or locks), **never sleeps**.
4. **The Playwright smoke suite is capped to a few core flows and runs as a separate CI job.** It is not where security rules are proven.
5. **Always-run suites.** The cross-tenant leak suite, the route-policy check and the table-classification test always run. **CI fails on skipped or focused tests (`.skip`, `.only`) in them.** Detection is verified **at the scaffold step, not later**: a lint rule against `.only` and `.skip` plus a CI check, proven by a fixture containing a deliberately skipped test that must fail CI. If the runner's report cannot support the check, a custom script that scans the protected suites is the fallback.

### Rules: database

6. **The template database is built by the real migration command**, including the pg-boss schema, so the migration path is tested on every run.
7. **Tests connect as the runtime role; setup uses the migration role.** A test that needs schema changes would fail, which is the point (ADR 0007).
8. **Parallelism is capped** to respect `max_connections`.
9. **Leftover test databases are cleaned up**, at the start and at the end of a run.
10. **CI uses a Postgres service of the same major version as the production target.** Until then, a current major version is pinned as a placeholder; the hosting step confirms that the provider offers it, and otherwise CI is aligned to what the provider offers.

### Rules: Stripe and email

11. **A thin Stripe interface lives inside the ADR 0006 Stripe module.** The rest of the code depends on the interface, never on the SDK.
12. **An in-memory fake with scriptable scenarios:** reverse order, stale read, outage, and duplicates.
13. **Webhook signature verification is tested with the SDK's real signing helper, not the fake** (verified at implementation).
14. **An opt-in contract check against Stripe test mode** runs on demand and is never required in CI.
15. **The real adapter is kept as thin as possible**, because only the contract check covers it. Logic lives behind the interface, not in the adapter.
16. **Email:** an in-memory mailer fake in tests and a local mail catcher in development.

### Rules: seams in application code

17. **Seams for tests are injected dependencies that default to no-ops in production.** A concurrency barrier, a lock point or a clock is passed in through the normal composition of the code, and the production composition supplies a no-op or the real implementation. **There are no `NODE_ENV === "test"` branches in application code.**

### When B or C would be the right call instead

- **Test shape B (pyramid):** stable interfaces, a thin data layer and a lot of pure business logic, or a large team that needs very fast feedback. **C (E2E-heavy):** complex client-side behavior, an acceptance-testing or QA process, or few backend integration points.
- **Database B (rollback per test):** small suites that need no concurrency, committed visibility or role checks, where speed matters most; or very large test counts where the per-file clone dominates. **C (PGlite):** environments where Docker is impossible, or SQL-light tests that touch no roles, advisory locks or pg-boss.
- **Stripe B (stripe-mock):** a large Stripe surface (many objects and parameters) where fidelity to API shapes matters more than scenario control, or SDK upgrade checks. **C (recorded fixtures):** golden-payload regression samples, or a provider with no mock or test mode.

### Confirmed defaults

- **Vitest** as the runner in every package; tests sit next to code, and integration tests live under each app's or package's `test/` folder.
- **A "two tenants" fixture:** org A and org B, each with an owner, an admin, a member and a viewer, reused by every isolation test.
- **A route-by-role matrix test generated from the route registry.** This is ADR 0004's table-driven permission test: a new route gets permission tests automatically.
- **Lint-fixture meta-tests** prove each ADR 0007 guardrail fails CI.
- **Clock injection:** time-dependent logic takes a clock, so tests control time and never really wait.
- **No automatic retries that hide a flaky security test.** A flake is fixed, or quarantined with a recorded reason.
- **Test names carry the ADR id**, so coverage of each ADR's required-tests list is visible. Coverage percentage is not a goal.
- **The Playwright job is required for merge but isolated**, so a flake there does not mask the security suites. **A flaky smoke test is fixed or removed, never retried into silence.**
- **Windows setup instructions** go in the scaffold step.
- The CI platform is chosen in the scaffold phase.

Still proposed, not yet confirmed: **frontend component tests only for permission-based display** (the server stays the source of truth, ADR 0004).

## Consequences

**Easier**
- Tenant scoping, constraints, roles and the migration path are tested exactly as they run in production.
- New routes get permission coverage for free through the route-by-role matrix.
- The ADR 0006 failure modes can be scripted, repeated and asserted.

**Harder**
- Contributors need Docker Desktop or a native Postgres; setup instructions belong in the scaffold step.
- Integration tests are slower than mocked ones, and parallelism is capped by `max_connections`.
- Deterministic concurrency tests need seams in the code under test; rule 17 constrains them to injected dependencies that default to no-ops, with no test-only branches in production code.
- The real Stripe adapter is covered only by the opt-in contract check, so the adapter must stay thin.

**Known gaps (named, not hidden)**
- **The fake can drift.** If its assumptions about Stripe are wrong, tests pass and production fails. The contract check, run on demand, is the only guard, and it is not part of CI.
- **Production Postgres version is not chosen** until the hosting step. A current major version is pinned in CI as a placeholder, and the hosting step confirms the provider offers it.
- **ADR-id traceability is manual (accepted as a known gap).** Test names carry the ADR id, but nothing automatically proves that every bullet in a required-tests list has a test. The always-run suites and structural checks cover the most important ones. A **traceability review** (mapping each ADR's required-tests list to test names) is scheduled in the security-hardening phase, and an automated traceability script is on the optional stretch list in the brief.
- **Mechanisms to verify at implementation:** skipped-test detection is verified at the scaffold step (rule 5); how the Stripe signing helper is used in tests is verified at the Stripe step (see the brief's assumptions table).
- **The mail catcher** for development is not named or verified yet.
- A Playwright flow count cap and the exact flows are set when the UI exists.

**Required tests** (`CLAUDE.md` rule 6; these test the test infrastructure itself)
- **Skipped and focused tests:** a fixture containing a deliberately skipped test (and one with `.only`) inside a protected suite fails both the lint rule and the CI check, proving the detection works.
- **Always-run suites:** a check proves the cross-tenant leak suite, the route-policy check and the classification test are part of the default test command and cannot be excluded by a path filter or skip list.
- **Migration path:** a run from an empty server builds the template with the real migration command, including the pg-boss schema.
- **Runtime role:** a DDL attempt from a test connection fails, and setup works only with the migration role (ADR 0007).
- **Cleanup:** after a run, no databases from earlier runs remain; a stale database left on purpose is removed at the next start.
- **Parallelism cap:** the harness configuration never exceeds the limit derived from `max_connections`.
- **Stripe fake scenarios:** reverse order, stale read, outage and duplicates each have a scenario test; the webhook signature test uses the SDK's real signing helper; the contract check exists and is excluded from the default CI run.
- **Mailer fake:** the in-memory mailer captures messages; no test sends real email.
- **No real Stripe in CI:** the CI configuration contains no live or test Stripe key, and a test fails if the real SDK client is constructed without being explicitly allowed.
- **Playwright cap:** the smoke suite lives in a separate job and stays within the agreed flow count.
- **No test branches in application code:** a lint or search check fails on `NODE_ENV` test branches in application code, proven by a violating fixture; seams are injected and default to no-ops in the production composition.

## Diagram

Decision flow (source: [docs/diagrams/0008-testing-decision.mmd](../diagrams/0008-testing-decision.mmd)):

```mermaid
flowchart TD
    Q{"How do we prove the<br/>security rules work?"}
    Q --> S["Test shape"]
    Q --> D["Database in tests"]
    Q --> X["Stripe and email in tests"]

    S --> SA["A. Integration-first, few E2E"]
    S --> SO["B. Classic pyramid<br/>C. E2E-heavy"]
    D --> DA["A. Template database per file,<br/>real Postgres"]
    D --> DO["B. Shared DB, rollback per test<br/>C. In-process PGlite"]
    X --> XA["A. Own interface, in-memory fake,<br/>opt-in contract check"]
    X --> XO["B. stripe-mock<br/>C. Recorded fixtures"]

    SA ==>|"chosen (ADR 0008)"| RS["Unit tests for pure logic only<br/>API tests in-process on a real database<br/>deterministic concurrency, small Playwright suite"]
    DA ==>|"chosen"| RD["Template built by the real migration command<br/>tests run as the runtime role"]
    XA ==>|"chosen"| RX["Scriptable fake, real signing helper,<br/>contract check never required in CI"]

    SO -.->|"revisit if"| TS["B: stable interfaces and much pure logic<br/>C: complex client-side behavior"]
    DO -.->|"revisit if"| TD["B: tiny suites, no concurrency or roles<br/>C: no Docker possible, SQL-light tests only"]
    XO -.->|"revisit if"| TX["B: large Stripe surface, shape fidelity<br/>C: golden payload regression samples"]

    classDef chosen stroke-width:3px
    class SA,DA,XA chosen
```

CI test pipeline (source: [docs/diagrams/0008-ci-test-pipeline.mmd](../diagrams/0008-ci-test-pipeline.mmd)). The CI platform itself is chosen in the scaffold phase. The Playwright job is required for merge but isolated.

```mermaid
flowchart LR
    push["Push or pull request"] --> static["Static checks<br/>typecheck, lint boundaries,<br/>raw-SQL and role-name bans,<br/>lint-fixture meta-tests"]
    static --> unit["Unit tests<br/>pure logic only"]
    static --> integ["Integration tests<br/>API in-process,<br/>real Postgres service"]
    integ --> always["Always-run suites<br/>cross-tenant leak, route-policy check,<br/>table classification<br/>CI fails on skipped or focused tests"]
    push --> e2e["Playwright smoke<br/>a few core flows, separate job"]
    unit --> gate{"All required<br/>jobs green?"}
    integ --> gate
    always --> gate
    e2e --> gate
    gate -->|"yes"| ok["Merge allowed"]
    gate -->|"no"| stop["Merge blocked"]

    contract["Stripe contract check<br/>on demand only, never in CI"]
    contract -.-> push
```

Test database lifecycle (source: [docs/diagrams/0008-test-database-sequence.mmd](../diagrams/0008-test-database-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    participant Run as Test run
    participant Mig as Migration role
    participant PG as PostgreSQL server
    participant File as Test file worker
    participant Rt as Runtime role

    Run->>PG: Remove leftover test databases from earlier runs
    Run->>Mig: Run the real migration command on a template database
    Mig->>PG: Apply the reviewed SQL migrations and the pg-boss schema
    loop For each test file, parallelism capped to respect max_connections
        File->>PG: Create a database from the template (setup uses the migration role)
        File->>Rt: Connect as the runtime role
        Rt->>PG: Run the tests (no schema changes allowed)
        File->>PG: Drop the database when the file finishes
    end
    Run->>PG: Final cleanup of any test databases left behind
```

A webhook test with the fake Stripe and mailer (source: [docs/diagrams/0008-stripe-test-sequence.mmd](../diagrams/0008-stripe-test-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    participant Test
    participant Sign as Real SDK signing helper
    participant API as API in process
    participant DB as Real PostgreSQL
    participant Fake as In-memory Stripe fake
    participant Mail as In-memory mailer

    Test->>Fake: Script a scenario (reverse order, stale read, outage or duplicates)
    Test->>Sign: Sign a test event with the real helper
    Test->>API: Inject the signed raw body into the webhook route
    API->>DB: Verify the signature, store the event and enqueue in one real transaction
    API-->>Test: 200
    Test->>API: Run the queued jobs
    API->>Fake: Fetch the current object through the thin Stripe interface
    Fake-->>API: Scripted state
    API->>DB: Upsert the mirror and enqueue side effects
    API->>Mail: Send the email, captured in memory
    Test->>DB: Assert the mirror state and a single processed effect
    Test->>Mail: Assert exactly one captured email

    Note over Test,Fake: The opt-in contract check runs the real adapter against Stripe test mode on demand, never in CI
```

This ADR defines no data model, so it has no ER diagram.

## How I'd explain this in an interview

"Most of my tests are integration tests that call the API in-process against a real PostgreSQL, because the bugs I care about, a missing tenant filter, a bypassed policy, a stale membership, live between layers and a mocked data layer would hide them. Unit tests are only for pure logic like the permission matrix and token hashing. Each test file gets its own database cloned from a template that's built by the real migration command, including the job queue's schema, and tests connect as the same limited role production uses, so the migration path and least privilege are tested on every run. The cross-tenant leak suite, the route-policy check and the table-classification test always run, and CI fails if anyone skips or focuses a test in them. Concurrency tests use barriers, never sleeps. For Stripe I put a thin interface in front of the SDK and wrote an in-memory fake I can script, reverse order, stale reads, outages, duplicates, but signature verification uses the SDK's real signing helper, and an on-demand contract check against test mode guards against the fake drifting. The honest weakness is that the fake can drift and the real adapter is covered only by that check, so I keep the adapter as thin as possible."

**Περίληψη:** Επιλέξαμε ολοκληρωμένα integration tests στο API με πραγματική Postgres: unit tests μόνο για καθαρή λογική, ξεχωριστή βάση για κάθε test file από template που χτίζεται με το πραγματικό migration command, και σύνδεση ως runtime role. Τα cross-tenant, route-policy και table-classification tests τρέχουν πάντα, και το CI αποτυγχάνει αν ένα test παραλειφθεί ή εστιαστεί. Για το Stripe υπάρχει λεπτό interface, in-memory fake με σενάρια, πραγματικός signing helper του SDK και προαιρετικός έλεγχος σε test mode που δεν απαιτείται ποτέ στο CI. Κίνδυνος: το fake μπορεί να αποκλίνει από το πραγματικό Stripe, και στα Windows χρειάζεται Docker ή εγκατεστημένη Postgres.
