# ADR consistency review

- **Date:** 2026-10-21
- **Scope:** ADRs 0001 to 0010, `docs/project-brief.md`, `CLAUDE.md`, and the diagrams under `docs/diagrams/`.
- **Status:** a review, not a decision record. **No ADR was edited.** Every "suggested resolution" below is a proposal for the owner to accept, reject or change.

## How this review was done, and its limits

- I read every ADR, the brief and `CLAUDE.md` in full and compared them statement by statement. For counts (for example the required-tests bullets) I ran a script over the files.
- **Same author.** The assistant that wrote these ADRs also wrote this review. A fresh human read would catch things that author blindness hides.
- **External technology claims were not checked.** Whatever PostgreSQL, pg-boss, Drizzle, Fastify, Stripe, Tailwind or React Aria behavior the ADRs assume is from general knowledge. This review only checks internal consistency; the brief's assumptions table tracks verification.
- **Diagrams were not re-rendered or viewed in this pass.** They were validated to parse when each ADR was written. This review checks whether their content still matches the text.
- Finding IDs: **C-xx** contradictions and cross-ADR gaps, **S-xx** stale statements, **P-xx** items still proposed or unconfirmed. Severity: **High** blocks or reorders work, **Medium** needs a decision before the affected step, **Low** is tidying.

## The top five issues

1. **C-01 (High):** the authorization and audit foundations are scheduled *before* the decision on how the active organization is selected. Every organization-scoped route, the scoped data layer and many required tests depend on that decision.
2. **C-02 (High):** ADR 0007 says nothing is built on the Drizzle and pg-boss assumption until the jobs spike passes, but the build order puts the spike *after* the data-and-tenancy step that builds on Drizzle.
3. **C-03 (High):** password reset and session cleanup need background jobs and email, but "jobs and email" is scheduled *after* auth.
4. **C-04 (High):** the "system context" from ADR 0005 is defined for jobs only and is enforced in application code, not by a database role. API routes with no organization (login, password reset, the Stripe webhook) have no defined context, and the Stripe tenant stage writes a global table without being tied to its own row.
5. **C-06, C-07, C-08, C-11 (High and Medium):** governance has drifted. `CLAUDE.md` rule 5 still says "No exceptions" while the brief lists exceptions; ADR 0005 amends ADR 0001's classification scheme without the index note that ADR 0010 got; migrations and backfills touch tenant data unscoped and are not in the register; and the maintenance and erasure commands have no home in ADR 0007's structure.

---

## 1. Contradictions and cross-ADR gaps

### C-01 (High): the active-organization decision comes after the steps that need it
- **ADRs:** 0001 (rule 3), 0002 (rule 6), 0003 (tests), 0004, 0010, brief build order.
- **Finding:** ADR 0001 rule 3 defers "how the active organization is selected (URL, header, session)" to the orgs-and-invites phase. But the data-and-tenancy step (Identity) builds the scoped layer that takes the organization from the authenticated context, the audit foundation and the authorization foundation (start of Teams) both precede orgs-and-invites, and ADR 0003 and ADR 0002 require tests over "every organization-scoped route". "Organization-scoped route" has no definition until selection is decided.
- **Why it matters:** the route registry (ADR 0004), the scoped layer (ADR 0001), the leak suite and the audit writer all need to know where the organization comes from.
- **Suggested resolution:** create the active-organization ADR *before* the data-and-tenancy step (the brief already says such an ADR gets a new index row), or at the latest before the authorization foundation.

### C-02 (High): the jobs spike runs after the work it is meant to gate
- **ADRs:** 0005, 0007 (rule 8), brief build order, assumptions 1 and 16.
- **Finding:** ADR 0007 rule 8 says "Nothing is built on the assumption until then" (the pg-boss transaction sharing). The brief places the spike *after* the data-and-tenancy step, and ADR 0005 says it runs "once the database and ORM exist". The data-and-tenancy step builds the schema, the scoped layer, the classification test and the system context on Drizzle. Assumption 16 (blocking the Drizzle choice) is also verified *during* that same step.
- **Why it matters:** if the spike fails, the ORM choice may change after the data layer has been built on it.
- **Suggested resolution:** run a minimal Drizzle-plus-pg-boss-plus-Postgres spike at the end of the scaffold step (it needs only a database, the ORM and pg-boss), and move the Drizzle capability check (assumption 16) into it.

### C-03 (High): password reset and session cleanup need jobs and email before they exist
- **ADRs:** 0003 (password reset, rule 7 session cleanup), 0005 (jobs, emails, secret-bearing emails), brief build order and skills table.
- **Finding:** Identity is ordered data and tenancy, jobs spike, **auth**, **jobs and email**. Auth includes password reset, which sends an email, and ADR 0003 rule 7 puts session cleanup in a background job. ADR 0005 says the email provider and the secret-bearing email details are decided in the jobs-and-email phase and "the invites and auth steps".
- **Suggested resolution:** either move jobs and email before auth, or split auth so that login and sessions come first and password reset comes after jobs and email.

### C-04 (High): the system context is undefined for API routes and is not enforced by the database
- **ADRs:** 0001 (the scoped layer rejects a call with no organization context), 0003, 0005 (rule 8), 0006, 0007.
- **Finding 1:** ADR 0005 defines the "system context" for jobs. But login, sign-up, password reset, the session lookup and the Stripe webhook route are API requests with no organization (ADR 0003 sessions and ADR 0006 `stripe_events` are global). ADR 0001 requires the scoped layer to reject a call with no organization context, and ADR 0007 says only that workers "use the system context as the API". No ADR defines what global-table access looks like in an API request.
- **Finding 2:** the rule that a system job cannot read or write tenant-owned tables is enforced in the data layer (application code). Unlike ADR 0010, which uses a database role and a trigger, no database role stops a system job from reaching tenant tables, because system jobs run as the runtime role.
- **Suggested resolution:** define one global (system) context used by API routes and jobs, and consider a distinct database role with grants on global tables only for it. If not, record that the system-context rule is application-enforced only.

### C-05 (Medium): the Stripe tenant stage writes a global table with no row-level tie
- **ADRs:** 0006 (rules 5 and 6, two-stage processing), 0005, 0001.
- **Finding:** the tenant job `process-event` runs in organization context, yet marks the event processed in the global `stripe_events` table. Nothing ties that write to the job's own organization. A bug could mark another organization's event.
- **Suggested resolution:** require the update to be conditional on `resolved_organization_id = organizationId`, and add a test.

### C-06 (High): `CLAUDE.md` rule 5 says "No exceptions" while exceptions exist
- **Files:** `CLAUDE.md` (rule 5), ADR 0001, ADR 0010, brief exceptions register.
- **Finding:** `CLAUDE.md` rule 5 states "No exceptions". The brief's register lists two. `CLAUDE.md` was not changed, so the project's own working agreement contradicts its register.
- **Suggested resolution:** change rule 5 to "No exceptions except those recorded in the exceptions register", or have the owner decide that the register entries are not exceptions to rule 5.

### C-07 (Medium): ADR 0005 amends ADR 0001's classification scheme without an index note
- **ADRs:** 0001 (rule 6), 0005 (rule 5), brief index.
- **Finding:** ADR 0001 says every table is tenant-owned or global. ADR 0005 adds an "infrastructure" allowlist category ("a global table with that stated reason"), and says it "refines" ADR 0001. The brief index marks ADR 0001 "amended by 0010" but not by 0005.
- **Suggested resolution:** mark it consistently, either "amended by 0005 and 0010" or state that infrastructure is only a documented subclass of global and needs no mark.

### C-08 (Medium): maintenance, migration and erasure commands have no home in ADR 0007's structure
- **ADRs:** 0007 (rules 1 and 10, structure), 0010 (maintenance and erasure commands), 0008 (test harness), brief.
- **Finding:** ADR 0007 lists five folders and says only `packages/db` may import the driver or write SQL. The migration command, the partition maintenance command, the erasure command and the test harness all need the driver and different credentials (migration role, erasure role). None is placed. ADR 0010 requires that no API route or app job can invoke the erasure command and that the applications never hold the migration or erasure credentials.
- **Suggested resolution:** state that these are command-line entry points inside `packages/db`, with credentials supplied only to those commands, and add a lint or dependency test that `apps/*` cannot read them.

### C-09 (Medium): ADR 0008 says tests use the runtime role; ADR 0010's tests need other roles
- **ADRs:** 0008 (rule 7), 0010 (required tests), 0007.
- **Finding:** ADR 0008 rule 7: "Tests connect as the runtime role; setup uses the migration role." ADR 0010 tests connect as the erasure role, run the maintenance command under the migration role, and grant privileges in a throwaway database to prove the trigger holds. The test setup also needs `CREATE DATABASE` rights for the per-file databases, which no ADR assigns to a role.
- **Suggested resolution:** refine rule 7: tests default to the runtime role, and specific suites use named other roles explicitly. State which role has `CREATEDB`.

### C-10 (Medium): the erasure path cannot fully serve an erasure request
- **ADRs:** 0002 (account deletion out of scope, `users` row), 0003 (`sessions.device_info`), 0010 (erasure path, subjects).
- **Finding:** (a) account deletion is out of scope in ADR 0002, so a person's `users` row, sessions and memberships stay after the audit subjects are erased. (b) `audit_subjects` snapshots invitees, whose emails have no `users` row; the erasure command is keyed by a person, so rows with no user id may not be found. (c) `sessions.device_info` (ADR 0003) may hold a user agent or IP, which ADR 0010 chooses not to record in the audit log; the two ADRs take different stances.
- **Suggested resolution:** state plainly in ADR 0010's successor or the brief that erasure covers audit subjects only, key the erasure by user id and by email, and decide the `device_info` content.

### C-11 (Medium): migrations and backfills touch tenant data unscoped
- **ADRs:** 0007 (rule 6, migrations), 0001 (rule 5), brief register.
- **Finding:** reviewed SQL migrations can include data backfills that update tenant-owned rows across all organizations. The exceptions register lists neither them nor the migration role's general DDL power.
- **Suggested resolution:** add a register row for migrations under the migration role (guard: reviewed SQL, run only from the pipeline, never by an app), or state that data backfills must be scoped.

### C-12 (Medium): the scaffold step is overloaded
- **ADRs:** 0007, 0008, 0004, 0009, `CLAUDE.md` rule 3 (small steps), brief assumptions.
- **Finding:** assumptions 3, 6, 14, 15, 17, 18, 19, 20, 21, 22, 24, 25 and 29 are all verified at "scaffold", along with CI, the test harness, roles, lint boundaries, the route-policy and classification tests and Windows setup. The route-policy and classification tests also run at scaffold before routes or tables exist, so they can only be proven with fixtures there.
- **Suggested resolution:** split scaffold into sub-steps (monorepo and tooling; CI and guardrails with fixtures; test harness and roles), each reviewable on its own.

### C-13 (Medium): required tests are not mapped to the steps that can run them
- **ADRs:** 0002, 0003, 0004, 0008, brief.
- **Finding:** many required tests need things built in later steps. For example, ADR 0003's "403 on every organization-scoped route" and ADR 0002's membership tests cannot run in the Identity phase because org-scoped routes and memberships' behavior arrive in Teams. The traceability review that would reveal such gaps is scheduled only in the security-hardening phase, and test names carrying ADR ids is the only link.
- **Suggested resolution:** add a short step-to-tests table per ADR, and run a first traceability pass at the end of each phase, not only at the end.

### C-14 (Medium): rate limiting is a stated skill with no ADR and no step
- **ADRs/files:** brief skills table and "not covered" list, ADR 0003 (login rate limiting), ADR 0005 (Redis decided in auth phase).
- **Finding:** the brief lists rate limiting (auth endpoints, API, per-tenant limits) as a skill. It has no build-order step, no ADR row, and appears only as "auth phase, own ADR if non-trivial". Per-tenant limits relate to usage limits (Money phase).
- **Suggested resolution:** add a rate-limiting step to the build order and an ADR row when it is created.

### C-15 (Low): ADR 0002 rule 4 wording conflicts with login
- **ADRs:** 0002 (rule 4), 0003.
- **Finding:** rule 4 says "no endpoint that looks up a user by email outside an invite". Login, sign-up and password reset all look up users by email.
- **Suggested resolution:** read the rule as applying to endpoints reachable by organization members for other people; say so in the successor ADR or the design notes.

### C-16 (Low): the "authorization module" is in two places
- **ADRs:** 0004 (rule 1, role-name ban), 0007 (defaults: the pure `can` function in `packages/shared`, enforcement in `apps/api`).
- **Finding:** the lint rule "no role-name checks outside the authorization module" needs to name both locations.

### C-17 (Low): PostgreSQL version floor is not stated
- **ADRs:** 0010 (partitioned tables, foreign keys to partitioned tables, triggers on partitions), 0008 (CI pins a current major).
- **Finding:** ADR 0010 depends on partitioning features whose availability varies by PostgreSQL version. No ADR states a minimum version, and the hosting step has not confirmed one.

---

## 2. Statements made stale by later decisions

| ID | ADRs | Stale statement | Now superseded by |
|---|---|---|---|
| S-01 | 0002 | Rule 8, the test bullet, the removal sequence diagram and the ER diagram put the **email snapshot in the audit log** (`AUDIT_LOGS.payload "snapshot: email, role"`, uuid id, `event_type`). | ADR 0010: the log holds ids and roles only; emails and display names are in `audit_subjects`; the log has a bigint id, `occurred_at`, partitioning. |
| S-02 | 0001 | The ER diagram shows `projects` without `created_by_user_id`. | ADR 0004 rule 8 and the brief (the gap is already recorded; ADR 0001 is deliberately not edited). |
| S-03 | 0005 | Context lists "Possibly audit retention (ADR 0010)" as a background job. | ADR 0010: retention is a maintenance command by partition drop, not an application job. |
| S-04 | 0005 | "ADR 0007 must say who runs [the pg-boss migration]" and "the formal runtime decision is ADR 0007". | ADR 0007 decided both. |
| S-05 | 0007 | Describes two database roles (migration, runtime) and a deploy sequence without the partition maintenance command or the erasure role. | ADR 0010 and the brief's Database roles (three roles). |
| S-06 | 0001, brief | ADR 0001 refers to "ADR 7 (repo structure and frontend setup)"; the ADR is now "Repo structure, stack and data access". | ADR 0007's title. |
| S-07 | brief | "Proposed means planned, not yet decided." No row in the ADR index is Proposed. | All ten ADRs Accepted. |
| S-08 | brief | The ADR 0007 constraints bullet says "TanStack Query proposed". | ADR 0007: React, Vite, TypeScript with TanStack Query are a confirmed default. |
| S-09 | brief | The build-order diagram's stretch node lists "OAuth, custom roles, Postgres RLS"; the stretch list now has eleven items. The diagram also omits the design-foundation spike and the audit-foundation verification sub-step. | The stretch list and ADRs 0009 and 0010. |
| S-10 | brief | Demo domain refers to a "projects and audit log step (Teams phase)"; the build order splits it into "projects (API/UI)" and "audit query endpoint/UI". | The build order. |
| S-11 | brief | The ADR constraints list holds a "README / public descriptions" bullet in the middle of the ADR bullets, and "Hosting constraints so far" repeats PostgreSQL details that now live in Database roles. | Structure drift; no content conflict. |
| S-12 | 0009 | **Two rules are numbered 12** (components rule 12 and the hairline-tension rule 12), and rule 4 refers to "rule 12 below". | Renumbering in a future edit or a successor ADR. |
| S-13 | 0008 | Context says the required-tests lists "add up to well over a hundred". At the time (ADRs 0001 to 0007) the bullets numbered 81. Counting bullets, ADRs 0001 to 0010 now total **118** (bullets are not tests; parameterized tests expand them). | The count above. |

Nothing in the brief contradicts an ADR on a decided point, apart from S-08.

---

## 3. Items still marked "proposed", "not yet confirmed" or not yet decided

### 3a. Explicitly proposed or unconfirmed

| ID | ADR | Item | Resolved when |
|---|---|---|---|
| P-01 | 0006 | The Stripe price id to plan key mapping lives in code ("Still proposed, not yet confirmed"). | Stripe step, owner confirmation |
| P-02 | 0008 | Frontend component tests only for permission-based display ("Still proposed, not yet confirmed"). | When the first permission-gated UI exists |
| P-03 | 0010 | Organization deletion is out of core scope ("Still proposed, not yet confirmed"). | Owner confirmation |
| P-04 | 0010 | Event names (`membership.added`, `role.changed`, and the rest) are "proposed names, finalized in the audit foundation step". | Audit foundation step |
| P-05 | brief | ADR 0011 for cross-organization maintenance is a "candidate", not created. | Orgs-and-invites phase, first such job |

### 3b. Confirmed but waiting for an approval step

| ID | ADR | Item | Approval step |
|---|---|---|---|
| P-06 | 0004 | The permission matrix (billing owner-only; admins manage only members and viewers; role changes are audit events; viewer read-only; list and bulk endpoints use `:any`). | Authorization foundation, owner approves |
| P-07 | 0010 | `audit:read` for admins and owners only, added to the matrix. | Authorization foundation |
| P-08 | 0010 | Retention of 24 and 12 months, a configurable demo default. | Hosting step |

### 3c. Decisions deferred to named later steps (not proposals)

| ID | Decision | Owner step |
|---|---|---|
| P-09 | The CSRF mechanism (token on the session row, `Origin` / `Sec-Fetch-Site` checks, double-submit cookie) | Auth |
| P-10 | Rate limiting approach and storage; whether Redis is needed | Auth |
| P-11 | Active-organization selection | Orgs and invites (see C-01) |
| P-12 | The concurrency-safe mechanism for the last-owner rule | Orgs |
| P-13 | The email provider, local mail catcher, and secret-bearing email token details | Jobs and email, invites, auth |
| P-14 | The CI platform and Windows setup | Scaffold |
| P-15 | The router, icon set and font-loading strategy | Design foundation |
| P-16 | The name and creation of the shared server-side logic package | First step that needs it (likely Stripe) |
| P-17 | Advisory lock type, Stripe CLI or other forwarding tool, skipped-transition rule details, dunning and grace policy | Stripe, billing-email and usage-limits steps |
| P-18 | The Playwright flow count and flows | When the UI exists |
| P-19 | Hosting provider, the same-site approach (subdomains or one origin), the maintenance scheduler, the production Postgres version | Polish and deploy |
| P-20 | The skipped-test detection mechanism | Scaffold |

### 3d. Unverified assumptions

All 36 rows of the brief's assumptions table read "Not yet" (four read "planned, not yet done"). Section 6 lists the blocking ones.

---

## 4. Database roles, as the ADRs currently describe them

| Role | Privileges as described | Used by | Source |
|---|---|---|---|
| **Migration** (table owner) | Create and alter schemas and tables (DDL); runs the reviewed SQL migrations, the pg-boss schema migration and the partition maintenance (create and drop partitions); used to build the template database. | The deploy pipeline's migration command, the audit partition maintenance command, test setup. Never the applications. | 0007, 0010, 0008, brief |
| **Runtime** | Data access only, no DDL. On the audit tables, `INSERT` and `SELECT` only. No `UPDATE`, `DELETE` or `TRUNCATE` on `audit_logs`; no `UPDATE` on `audit_subjects`. | The API, the worker (including system-context jobs), and test connections. | 0007, 0010, 0008, 0005, brief |
| **Erasure** | `SELECT` and `DELETE` on `audit_subjects` only; no privilege on any other table. | Only the erasure maintenance command run by an operator; never an API route or application job. | 0010, brief |
| **pg-boss-confined** (conditional) | Schema-changing rights confined to the pg-boss schema only, separate from the runtime role for tenant tables. | pg-boss, only if it cannot be told not to migrate itself (assumption 17). | 0007, brief |

What is **not** a database role: ADR 0005's "system context" is an application-level context in the data layer, and the audit partition maintenance runs under the migration role.

Inconsistencies and gaps in these descriptions:

- **Per-table grants for the runtime role are unspecified.** ADRs require it to `DELETE` memberships (ADR 0002), delete sessions (ADR 0003) and write the pg-boss schema's tables, but no ADR lists these grants.
- **`CREATEDB`** for per-test databases is not assigned to any role (C-09).
- **Tests and roles:** ADR 0008 says tests use the runtime role; ADR 0010 tests need the erasure and migration roles (C-09).
- **The table owner can disable triggers.** ADR 0010's append-only guard stops application-level SQL access, but the migration role (the owner) can disable a trigger, so its credentials in the pipeline are a trust boundary (this is the limit ADR 0010 already names).
- **Two roles in ADR 0007** (S-05), three in the brief.
- **No role enforces the system-context rule** (C-04).

---

## 5. Register of exceptions to ADR 0001 and to ADR 0005's system-context rule

### 5a. As recorded in the brief

| # | Rule excepted | Exception | ADR | Guard |
|---|---|---|---|---|
| 1 | ADR 0001, rule 5 | The erasure lookup finds which organizations hold a person's `audit_subjects` rows, with a read-only query not scoped to one organization. | 0010 | A maintenance command under the erasure role (database privileges limit it to `SELECT` and `DELETE` on `audit_subjects`), never an API route or job; reviewed SQL; the deleting statements stay scoped to one organization; tested. |
| 2 | ADR 0001, rule 5 (transparency) | Partition maintenance performs table-level DDL on tenant-owned audit tables, with no row access through the application. | 0010 | The migration role from the pipeline or a scheduler; no application path; never issues `DELETE`; tested. |

ADR 0005's system-context rule: **no exceptions are recorded.**

### 5b. Candidates found by this review that are not in the register

| Candidate | Rule | ADRs | Note |
|---|---|---|---|
| Data migrations and backfills that update tenant-owned rows across all organizations | ADR 0001, rule 5 | 0007, 0001 | See C-11. |
| ADR 0005's "infrastructure" allowlist category (pg-boss tables) | ADR 0001, rule 6 (classification) | 0005, 0001 | An amendment of the classification scheme, not an exception to scoping; the index does not mark it (C-07). |
| The Stripe tenant stage writing the global `stripe_events` table | ADR 0005 (context boundary) | 0006, 0005 | Not an exception as written; an unconstrained write (C-05). |
| API requests with no organization context (login, password reset, webhook) | ADR 0001 (no-context call rejected), ADR 0005 | 0003, 0006 | No defined global context (C-04). |
| Cross-organization maintenance beyond erasure (for example expired-invitation cleanup) | ADR 0001, ADR 0005 | 0010, brief | Decided in the orgs-and-invites phase with a new ADR (candidate 0011); to be added to the register before it is built. |
| Operator or support access to tenant data | ADR 0001 | none | None exists or is planned; any such access would need an entry. |

---

## 6. Blocking assumptions and where each is verified

Nine assumptions in the brief are marked as blocking a decision. All are currently unverified.

| # | Blocks | Verify in | Status | Observation |
|---|---|---|---|---|
| 1 | ADR 0005; the Drizzle choice in ADR 0007 | Jobs spike, after data and tenancy | Not yet | Runs *after* the step that builds on Drizzle (C-02). |
| 5 | ADR 0006 | Stripe step (Money and ship) | Not yet | The last phase; the claim is checkable in Stripe's documentation much earlier. |
| 6 | The signature rule (rule 1) of ADR 0006 | Scaffold (Fastify raw body), then the Stripe step | Not yet | Scaffold is overloaded (C-12). |
| 14 | ADR 0004's route-policy rule; the Fastify rationale in ADR 0007 | Scaffold | Not yet | Scaffold is overloaded (C-12). |
| 16 | The Drizzle choice in ADR 0007 | Data and tenancy step | Not yet | Verified inside the step that builds on it (C-02). |
| 19 | The enforcement approach in ADR 0001 (rule 7) and ADR 0007 (rule 1) | Scaffold | Not yet | Scaffold is overloaded (C-12). |
| 21 | The always-run-suites rule (rule 5) of ADR 0008 | Scaffold | Scaffold step (planned, not yet done) | Scaffold is overloaded (C-12). |
| 27 | The primitives choice in ADR 0009 | Design-foundation spike, before any screens | Design-foundation spike (planned, not yet done) | Well placed: before screens. |
| 33 | The retention mechanism of ADR 0010 | First sub-step of the audit foundation, with throwaway SQL | Audit foundation, first sub-step (planned, not yet done) | Well placed: before building. |

Observation across the table: several assumptions can be checked in documentation now, at almost no cost (Stripe delivery and signature behavior, pg-boss transaction support and features, Drizzle's capabilities, React Aria's API and maintenance, PostgreSQL partitioning features). A documentation pass before the scaffold step would move the verification of rows 1, 5, 6, 16, 27 and 33 earlier, leaving the spikes to confirm behavior rather than discover it.

---

## 7. The build order implied by the ADRs

As the ADRs and the brief currently state it, with ambiguities flagged. Decisions and verifications are listed against the step that owns them.

### Phase 1: Foundation
1. **Decisions:** ADRs 0001 to 0010 accepted. *Done.*
2. **Scaffold** (overloaded, C-12): pnpm monorepo with `apps/web`, `apps/api`, `apps/worker`, `packages/shared`, `packages/db`; Node and pnpm pinned; CI platform chosen; a Postgres service of a pinned major version; lint boundary rules (driver, raw SQL, role names, hard-coded colors, Tailwind arbitrary values), each with a violating fixture; the route-policy enumeration test and the classification test (fixtures only, no routes or tables yet); the test harness (template database built by the real migration command including pg-boss, runtime and migration roles, cleanup, parallelism cap); always-run suites with skipped-test detection proven by a fixture; Windows setup instructions. *Verifies assumptions 3, 6, 14, 15, 17, 18, 19, 20, 21, 22, 24, 25, 29.*
3. **Design foundation:** first a spike (React Aria Dialog, Select and Menu with Tailwind, keyboard and focus), then `docs/design-principles.md`, the semantic tokens, base components, the dev-only `/design` page, the router, icon set and font loading. *Verifies assumptions 27, 28, 30, 31, 32.*

### Phase 2: Identity
4. **Data and tenancy:** schema for `projects` (with `created_by_user_id`) and, implicitly, `users`, `organizations`, `memberships` (**the brief never says which step creates them**); the scoped data layer; the system context; composite foreign keys; case-insensitive email; classification entries. *Verifies assumptions 12 and 16.* Needs the active-organization decision (C-01).
5. **Jobs spike (gate):** a rolled-back transaction leaves no job. *Verifies assumptions 1 and 17, and part of 2.* If it fails, work stops and a superseding ADR is proposed. Scheduled after step 4 (C-02).
6. **Auth:** sessions, login, password reset, CSRF mechanism decision, argon2id, uniform responses against email enumeration, rate limiting and Redis decision. *Verifies assumption 13.* Password reset needs email and session cleanup needs jobs, which come in step 7 (C-03).
7. **Jobs and email:** email provider decision, in-memory mailer and local mail catcher, production pg-boss use, retries and dead-letter, recurring session cleanup, the system-jobs allowlist. *Verifies assumptions 2 and 26.*

### Phase 3: Teams
8. **Audit foundation:** first sub-step verifies the partitioned-table behavior with throwaway SQL (assumptions 33, 34, 35); then the partitioned tables, the in-transaction writer with a required audit argument (36), the trigger and grants, the maintenance command, and the erasure role and command.
9. **Authorization foundation:** roles on memberships, the authorization function, the permission matrix (owner approves, including `audit:read`), the route registry and the deny-by-default CI test. Needs the organization context (C-01).
10. **Orgs and invites:** active-organization selection (should be earlier, C-01), the last-owner mechanism, invitations with their email and token handling, membership removal with its audit event, and the cross-organization maintenance ADR (candidate 0011) if needed for invitation cleanup.
11. **Projects API/UI and audit query endpoint/UI:** the first UI; the Playwright smoke suite begins when the UI exists.

### Phase 4: Money and ship
12. **Stripe:** two-stage processing, reconciliation, checkout return, the Stripe module behind a thin interface (the shared server-side logic package is likely created here). *Verifies assumptions 5, 7, 8, 9, 10, 23.*
13. **Usage limits:** dunning and grace policy; per-plan counters. Per-tenant rate limiting has no step (C-14).
14. **Security hardening:** the traceability review mapping each ADR's required-tests list to test names.
15. **Polish and deploy:** hosting (custom domain, the same-site approach, a scheduler for the maintenance command), the production Postgres version, the Apple-device check, a manual screen-reader pass, and the public description rules (no claim of refresh-token rotation; Stripe test mode only).

### Elements implied by the ADRs but missing from the build order
- A rate-limiting step (C-14).
- The active-organization ADR (C-01) and the cross-organization maintenance ADR (candidate 0011).
- Which step creates `users`, `organizations` and `memberships`.
- A documentation-verification pass for blocking assumptions (section 6).
- The design-foundation spike and the audit-foundation verification sub-step in the build-order diagram (S-09).
- Creation of the shared server-side logic package (ADR 0007 rule 10).

### Suggested reordering (a proposal, not applied)
1. Scaffold, split into sub-steps, ending with a minimal Drizzle plus pg-boss spike (moves the C-02 gate before data and tenancy).
2. Active-organization ADR, then data and tenancy.
3. Design foundation (independent, can run in parallel with step 2 in time).
4. Jobs and email before auth, or password reset after jobs and email (C-03).
5. Audit foundation, authorization foundation, orgs and invites, projects (as is).
6. Add a rate-limiting step before the first public auth endpoint ships.
