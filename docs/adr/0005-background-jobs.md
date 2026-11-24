# ADR 0005: Background jobs

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

Some work must not happen inside a web request: sending email, processing Stripe webhooks, cleaning up expired sessions. This ADR decides where that work is queued, how it is run, and how it stays safe in a multi-tenant system.

Jobs the project already needs:

- **Transactional emails** (invites, password reset, billing notices).
- **Stripe webhook processing** (ADR 0006).
- **Recurring expired-session cleanup** (ADR 0003).
- Possibly audit retention (ADR 0010).

Constraints:

- **PostgreSQL is the database** (brief).
- **ADR 0001:** a job's path carries `organization_id`, runs through the scoped data layer, fails without organization context, and has a cross-tenant test. Every table, including library tables, is classified.
- **ADR 0003:** recurring jobs are required.
- **ADR 0002:** audit events for membership changes are written in the same transaction as the change. That is a database write, not a job.
- Node/TypeScript is assumed (Zod, `.gitignore`); the formal runtime decision is ADR 0007. The model chosen here does not depend on it, but the library name does.

Everyday analogy: a restaurant kitchen. The waiter (a web request) writes an order ticket and hangs it on the rail, and the cooks (workers) take tickets off it. A burnt dish is cooked again (a retry), and a daily 3am clean-up is on a schedule.
- With a **Postgres queue**, the ticket is written in the same ledger entry as the sale. A sale never exists without its ticket.
- With **Redis**, the rail is in another room: faster, but the sale and the ticket are written in two places and can disagree.
- With a **hosted service**, a catering company runs the kitchen.

## Options

### Option A: Postgres-backed queue (pg-boss)
- How it works: jobs are rows in the same PostgreSQL database. Workers claim them with row locking. A job can be enqueued on the same database connection and transaction as the business write.
- Pros: atomic enqueue; no extra infrastructure; real-database tests; consistent with the audit-in-transaction approach.
- Cons: queue polling and locking load on the primary database; queue-table bloat to manage; smaller ecosystem and no default dashboard.

### Option B: Redis-backed queue (BullMQ)
- How it works: jobs live in Redis. Workers pull them with a mature, fast protocol.
- Pros: the common industry answer; high throughput; rich features (flows, rate limits, priorities); a ready-made dashboard.
- Cons: Redis to run, secure and back up; **enqueue is not atomic with the database write**, so correctness needs an outbox table (explained below).

### Option C: Hosted job service or cloud queue (Inngest, Trigger.dev, SQS)
- How it works: a vendor or cloud service stores and dispatches jobs.
- Pros: least to operate; good dashboards; durable workflows in some products.
- Cons: vendor lock-in and cost; harder local testing; payloads leave your database; same dual-write problem as B.

## Decision

**Option A: a Postgres-backed queue, implemented with pg-boss.**

- **Recommendation at the time:** A. Atomic enqueue gives no lost emails and no emails for rolled-back work, with one fewer system to run, and the workload is small enough for Postgres.
- **Strongest argument against:** polling and locking put load on the same primary database that serves requests, so a runaway job loop can hurt the app. Redis and BullMQ are the common industry answer with a richer feature set, and interviewers often expect them. Rate limiting storage is undecided; if it ends up needing Redis, Redis is already in the stack and BullMQ becomes nearly free, which weakens "one fewer system".
- **Why we accepted that risk:** transactional enqueue is a correctness feature, while Redis speed is a scaling feature this project does not need. The ADR names the thresholds at which we would move.

### Rules

1. **Enqueue in the same transaction as the business write.** If the transaction rolls back, there is no job; if it commits, the job exists.
2. **Delivery is at-least-once, so every handler is idempotent.** Running a job twice has the same effect as running it once (guards such as "already sent" state, or natural keys).
3. **Payloads carry ids, never data.** A tenant job's payload is `organizationId` plus the ids of the entities involved. No row contents, no secrets, no invite or reset tokens, no passwords, no raw email addresses. Payloads are validated with Zod at enqueue time and again when the handler starts.
4. **Handlers run through the scoped data layer** (ADR 0001). The handler builds its tenant context from `organizationId`, loads entities by id within that organization, and treats a missing or out-of-organization entity as a no-op. Authorization happens when the user action is accepted, not when the job runs; a payload is never trusted as proof of permission.
5. **The job library's own tables are infrastructure (confirmed).** pg-boss's tables are classified as **infrastructure**: a global table with that stated reason and an explicit allowlist entry in the ADR 0001 classification test. This refines how ADR 0001's "global" class is documented; ADR 0001 stays untouched. Any other unclassified table still fails CI.
6. **Recurring jobs are supported** and cover expired-session cleanup (ADR 0003). The cleanup is hygiene only; correctness never depends on it.
7. **Redis is not required by this ADR.** Whether Redis is needed for something else (for example rate limiting) is decided in the auth phase, and nothing here depends on that answer.
8. **System jobs run in a narrow "system context".** A job with no organization (session cleanup) must be on an explicit allowlist of system jobs and runs in a distinct system context in the data layer. That context can reach only tables classified global; **tenant-owned tables are not reachable from it**, for reads or writes. A tenant job without `organizationId` is rejected at enqueue time.

### Confirmed defaults

- **Retries** with exponential backoff and a maximum number of attempts, then a visible, alertable dead-letter state.
- **Recurring jobs run once** across all worker instances.
- **The worker is a separate entrypoint in the same codebase**, with graceful shutdown. It may run in the same process in development.
- Job payloads and results are not logged in full, because of rule 3.
- The system-jobs allowlist from rule 8.

### Verification spike (gate for this decision)

The decision rests on one claim: a pg-boss job enqueued inside an ORM transaction disappears if that transaction rolls back. It is unproven until tested.

- **When:** a time-boxed spike right after the data and tenancy step (the data foundation), once the database and ORM exist. The time-box is set when the spike is scheduled.
- **What it proves:** a job enqueued inside an ORM transaction that **rolls back** does not exist afterwards, and a job enqueued in a transaction that **commits** exists exactly once.
- **If it passes:** the spike's helper becomes the real enqueue module.
- **If it fails:** work stops. We propose a **superseding ADR** that uses the outbox fallback (a small outbox table in the business transaction, relayed into pg-boss), and do not build on this ADR in the meantime.

### How this would be done with BullMQ plus an outbox table (Option B, explained, not built)

Redis cannot take part in a Postgres transaction, so writing to both is a **dual write**: the business row can commit and the Redis enqueue fail (a lost job), or the enqueue succeed and the transaction roll back (a phantom job). The fix is the **transactional outbox**:

1. In one Postgres transaction, write the business row **and** an `outbox` row (`organization_id`, type, ids, `published_at` null).
2. A separate **relay** process polls (or wakes on `LISTEN/NOTIFY`) for unpublished outbox rows, adds each to BullMQ with `jobId` equal to the outbox row id, then marks the row published.
3. A crash between "add" and "mark" republishes the row. BullMQ dedupes by `jobId` while the job is retained, and handlers are idempotent anyway, so the duplicate is harmless.
4. Workers pull from Redis, load data through the scoped layer, and acknowledge or fail with backoff.

The cost is an extra table, a relay to run and monitor, publication lag, and two systems to keep healthy. In effect it rebuilds a small Postgres queue in front of Redis. That is the main reason A is simpler for this project.

### When B or C would be the right call instead

- **B (Redis and BullMQ):**
  - Queue load starts to hurt the primary database (many thousands of jobs per minute, or contention showing up in request latency).
  - Redis is already in the stack for rate limiting, caching or pub/sub.
  - You need features such as job flows (parent and child), priorities, or per-queue rate limits at scale.
  - You want the dashboard tooling.
  Cost of switching: add the outbox and relay above, keep handlers unchanged because they are idempotent and take ids only.
- **C (hosted service or cloud queue):**
  - **Serverless hosting** where a long-lived polling worker cannot run.
  - Durable multi-step workflows with sleeps and waits (Inngest or Temporal style).
  - A team with no capacity to operate workers.
  Cost of switching: payloads leave the database, so rule 3 (ids only) becomes the key safety property, and the same outbox idea applies.

## Consequences

**Easier**
- Atomic, lossless enqueue for emails, webhook inboxes and similar work, aligned with ADR 0002's audit-in-transaction approach.
- One system to run, back up and test, with real-database integration tests.
- Idempotent, ids-only handlers move to B or C without being rewritten.

**Harder**
- Queue load shares the primary database. Monitor queue depth, job age and table size, and vacuum.
- Worker processes are required, so hosting must offer a long-lived process or scheduled invocations. This feeds the final-phase hosting choice.
- pg-boss manages its own schema and migrations. That migration **will not appear in the ORM's migration history**, so ADR 0007 must say who runs it and with what database permissions (for example whether the application role may create schemas, or a separate migration role does).

**Known gaps (named, not hidden)**
- **The whole decision rests on atomic enqueue, and it is unproven until the spike passes** (see the verification spike). pg-boss must be able to enqueue on the caller's database connection and transaction. If the ORM chosen in ADR 0007 hides its transaction connection from pg-boss, an adapter is needed. I have verified none of the library API from the sources yet and will check the current version when the spike runs.
- **At-least-once means rare duplicates.** If a worker sends an email and crashes before recording it, the retry sends it again. This is accepted for notification emails.
- **Secret-bearing emails (accepted approach).** Invite and password-reset emails contain a secret link, but rule 3 forbids secrets in payloads and only a hash is stored. The handler generates the token, stores only its hash, then sends. A crash-and-retry may send a second link and invalidates the first. The details are decided in the invites and auth steps.
- **Dead-letter handling** (alerting, manual replay) beyond a visible state is out of scope.
- The email provider and its idempotency features are chosen in the jobs-and-email phase.

**Required tests** (`CLAUDE.md` rule 6)
- **Atomic enqueue:** a transaction that enqueues and then rolls back leaves no job; a committed one leaves exactly one.
- **Tenant context is mandatory:** a tenant job without `organizationId` is rejected at enqueue, and a system job not on the allowlist is rejected.
- **Cross-tenant job (ADR 0001):** a job for org A that carries ids belonging to org B has no effect on org B and is a no-op or an error, never a read or write across the boundary.
- **Scoped layer only:** handlers cannot use raw SQL (the ADR 0001 lint rule covers handler code).
- **Idempotency:** running the same job twice produces one effect (for example one recorded email, one cleanup).
- **Payload hygiene:** the payload schema accepts only ids; a payload containing a token, a password or a raw email address is rejected at enqueue.
- **Classification:** the pg-boss schema is allowlisted as infrastructure in the ADR 0001 classification test, and a different unclassified table still fails.
- **Recurring job:** session cleanup is scheduled and, with two workers running, executes once per schedule; it deletes only expired sessions.
- **Redis not required:** the application and its test suite start and pass without Redis.
- **System context:** a system job runs in the system context and **cannot read or write tenant-owned tables**; an attempt fails. A system job that is not on the allowlist is rejected.
- **Spike:** the rollback test described under "Verification spike" (a rolled-back transaction leaves no job, a committed one leaves exactly one).
- Failed jobs retry with backoff and land in the dead-letter state after the maximum attempts, and a graceful shutdown does not lose in-flight jobs.

## Diagram

Decision flow (source: [docs/diagrams/0005-jobs-decision.mmd](../diagrams/0005-jobs-decision.mmd)):

```mermaid
flowchart TD
    Q{"Where do background<br/>jobs live?"}
    Q --> A["A. Postgres-backed queue<br/>pg-boss"]
    Q --> B["B. Redis-backed queue<br/>BullMQ + outbox table"]
    Q --> C["C. Hosted job service<br/>or cloud queue"]

    A ==>|"chosen (ADR 0005)"| D["Enqueue in the same transaction as the business write<br/>at-least-once, idempotent handlers<br/>payload = ids only, incl. organizationId<br/>handlers use the scoped data layer"]
    B -.->|"revisit if"| RB["Primary DB struggles with queue load,<br/>Redis already in the stack,<br/>flows or high throughput needed"]
    C -.->|"revisit if"| RC["Serverless hosting without long-lived workers,<br/>durable multi-step workflows,<br/>no capacity to operate workers"]

    D --> E["Jobs today: emails, Stripe webhook processing,<br/>recurring session cleanup"]
    D --> G{"Spike after data foundation:<br/>does a rolled-back enqueue leave no job?"}
    G -->|"pass"| H["The helper becomes the real enqueue module"]
    G -->|"fail"| I["Stop, propose a superseding ADR<br/>with the outbox fallback"]

    classDef chosen stroke-width:3px
    class A chosen
```

Job lifecycle: enqueue with a business write, run in a worker, retry, and the recurring cleanup (source: [docs/diagrams/0005-job-lifecycle-sequence.mmd](../diagrams/0005-job-lifecycle-sequence.mmd)). The invitation is illustrative; its design belongs to the invites phase.

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Browser
    participant API
    participant DB as PostgreSQL
    participant Worker
    participant Mail as Email provider

    Admin->>API: Invite an email address to the org
    API->>API: Authorize the invite permission (ADR 0004)
    API->>DB: BEGIN
    API->>DB: Insert invitation (tenant-owned)
    API->>DB: Enqueue send-invite-email with organizationId and invitationId
    alt Commit succeeds
        API->>DB: COMMIT
        API-->>Admin: 201 Created
    else Anything fails
        API->>DB: ROLLBACK (no invitation and no job)
        API-->>Admin: Error
    end

    Note over Worker,DB: Later, in the worker process
    Worker->>DB: Claim the next job
    Worker->>Worker: Validate the payload with Zod, build the scoped context from organizationId
    Worker->>DB: Load the invitation through the scoped layer
    alt Invitation missing, revoked or expired
        Worker->>DB: Complete the job as a no-op
    else Invitation still pending
        Worker->>Mail: Send the email
        alt Send fails
            Worker->>DB: Fail the job, retry later with backoff
        else Send succeeds
            Worker->>DB: Record the email as sent, complete the job
        end
    end
    Note over Worker,DB: After the maximum attempts the job moves to a dead-letter state that is visible and alertable

    Note over Worker,DB: Recurring job, hygiene only (ADR 0003)
    Worker->>DB: Scheduled once across all workers, delete expired sessions in the system context (global tables only)
```

Data shape (source: [docs/diagrams/0005-jobs-er.mmd](../diagrams/0005-jobs-er.mmd)). The job table belongs to pg-boss; the column list is a simplified sketch, not its real schema. There is deliberately no foreign key from a job to a tenant table.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ INVITATIONS : "owns, illustrative"
    INVITATIONS ||..o| JOB : "referenced by id in the payload only, no foreign key"

    ORGANIZATIONS {
        uuid id PK
        text name
    }
    INVITATIONS {
        uuid id PK
        uuid organization_id FK "NOT NULL, tenant-owned, designed in the invites phase"
    }
    JOB {
        uuid id PK "pg-boss table, infrastructure, allowlisted in the ADR 0001 test"
        text name "job type, for example send-invite-email"
        jsonb data "ids only: organizationId plus entity ids, never data"
        text state "created, active, completed, retry or failed"
        int retry_count
        timestamptz start_after
    }
```

## Reference: BullMQ with an outbox (Option B, explained, not built)

This diagram supports the section above; **none of it is implemented** (source: [docs/diagrams/0005-bullmq-outbox-reference-sequence.mmd](../diagrams/0005-bullmq-outbox-reference-sequence.mmd)).

```mermaid
sequenceDiagram
    autonumber
    participant API
    participant DB as PostgreSQL
    participant Relay as Outbox relay
    participant Redis as Redis with BullMQ
    participant Worker

    Note over API,Worker: Reference only. Option B, explained in ADR 0005 and NOT implemented
    API->>DB: BEGIN
    API->>DB: Insert the business row
    API->>DB: Insert an outbox row with organizationId, type and ids
    API->>DB: COMMIT

    loop Poll every second, or wake on NOTIFY
        Relay->>DB: Select unpublished outbox rows
        Relay->>Redis: Add job with jobId = outbox row id
        Relay->>DB: Mark the outbox row as published
    end
    Note over Relay,Redis: A crash between add and mark republishes the row. The same jobId dedupes it, and handlers are idempotent anyway

    Redis->>Worker: Deliver the job
    Worker->>DB: Load data through the scoped layer and do the work
    alt Work succeeds
        Worker-->>Redis: Acknowledge
    else Work fails
        Worker-->>Redis: Fail, retry with backoff
    end
```

## How I'd explain this in an interview

"Background jobs live in Postgres, using pg-boss. The main reason is atomic enqueue: when I create an invitation, the job to email it is written in the same database transaction, so there's never a lost email or an email for something that rolled back. That's the same principle as writing the audit event in the same transaction as a membership change. Delivery is at-least-once, so every handler is idempotent. Payloads carry only ids, including the organization id, never data or secrets, and handlers rebuild a scoped tenant context and load everything through the same data layer as the rest of the app, so a job can't cross a tenant boundary. I know the standard answer is Redis and BullMQ. With Redis you can't enlist in a Postgres transaction, so you need an outbox table and a relay process, which is a small Postgres queue in front of Redis. I'd move to it if queue load hurt the primary database or Redis was already in the stack. I'd choose a hosted service if I were on serverless hosting without long-lived workers. The risk of my choice is load on the primary database, so I'd watch queue depth and job age."

**Περίληψη:** Επιλέξαμε ουρά εργασιών στην Postgres (pg-boss), ώστε το job να γράφεται στο ίδιο transaction με την αλλαγή δεδομένων, χωρίς χαμένα ή φαντασματικά jobs. Η παράδοση είναι at-least-once, άρα οι handlers είναι idempotent, τα payloads έχουν μόνο ids (μαζί με το organization id) και οι handlers περνούν από το scoped data layer. Οι πίνακες του pg-boss ταξινομούνται ως infrastructure, και το Redis δεν απαιτείται από αυτό το ADR. Η εναλλακτική BullMQ με outbox table εξηγείται αλλά δεν υλοποιείται. Η απόφαση εξαρτάται από το αν το pg-boss μπορεί να κάνει enqueue μέσα στο transaction του ORM, κάτι που πρέπει να αποδειχθεί με test στην υλοποίηση.

## Amendments

### 2026-10-21: the verification spike moves to the Foundation phase

- **What changed:** this ADR's "Verification spike" says it runs right after the data-and-tenancy step. In the revised build order it is the runnable spike in the Foundation phase (step c), after the scaffold sub-steps and before data and tenancy. It uses a real PostgreSQL to prove that Drizzle and pg-boss share one transaction (a rolled-back transaction leaves no job, a committed one leaves exactly one), and it also checks Drizzle's composite foreign key, CHECK constraint and advisory-lock capabilities. The pass and fail outcomes are unchanged: a pass makes the helper the real enqueue module; a fail stops work and proposes a superseding ADR with the outbox fallback.
- **Caused by:** the consistency review finding C-02 (the spike ran after the step that builds on Drizzle) and the build-order resolution in the project brief.
- **Also changed by the same order:** jobs and email now come before auth in the Identity phase, so password reset can be sent through jobs (review finding C-03).
- **The original text and diagram above are unchanged.** The decision flowchart shows the original spike timing.

### 2026-10-21: the system context is the unscoped context, and it also serves API routes with no organization

- **What changed:** rule 8 defines a "system context" for jobs only. The project brief now defines one **unscoped context** used by system jobs and by API routes with no organization (login, password reset, the Stripe webhook route and the others on ADR 0011's explicit list). Jobs get the global-table allowlist only. API routes may also use a short list of named user-scoped functions (proposed, not yet confirmed). Enforcement is in code plus tests; a database-level system role is a listed stretch item. The rule that a system job cannot read or write tenant-owned tables is unchanged.
- **Caused by:** the consistency review finding C-04.
- **The original text above is unchanged.**

### 2026-11-02: the jobs facade, the enqueue design and the job-context design (jobs-and-email step)

- **Original rules refined:** rule 1 (enqueue in the same transaction), rule 2 (idempotent handlers), rule 3 (ids only), rule 4 (handlers build their tenant context from `organizationId`), rule 8 (the system context), the confirmed defaults (retries, dead letter, the worker as a separate entrypoint) and the known gap "At-least-once means rare duplicates".
- **What changed (decided by the owner, 2026-11-02):**
  1. **`pg-boss` is imported only inside `packages/db`.** Applications use a facade: `scope.jobs.enqueue(...)` for the producer side and `createJobWorker(...)` for the worker. `createJobs` leaves the application surface (exceptions-register row 18 closes in the same change), and the public entry splits into `@saas/db` (the scoped layer and the facade) and `@saas/db/ops` (migrate, bootstrap, the pg-boss schema and queue creation).
  2. **The enqueue design is a method on the scope (option A).** `scope.jobs.enqueue(queue, payload)` runs on the scope's own transaction and never returns it. The organization scope accepts tenant queues and takes `organizationId` from the verified context, never from the caller; the unscoped scope accepts system queues only. A queue of the wrong kind is a type error and a run-time rejection (rule 8). Options B (jobs collected and sent just before COMMIT) and C (an opaque transaction handle) were rejected; the reasons are in the diagram below and in the decision notes of the project brief.
  3. **A job never carries a `VerifiedContext`.** The payload is an envelope (version, correlation id) plus ids; it is validated with the registry's Zod schema at enqueue and again when the handler starts. The queue registry (`packages/shared`) is the one list of queue names, kinds (`system` or `tenant`), payload schemas and policies.
  4. **The job-context design (recorded now, built later).** A handler of a **system** queue gets the unscoped scope (built in this step). A handler of a **tenant** queue gets a `JobContext`: organization-bound, issued only by the job layer after it finds the organization, carrying `organizationId` and no user and no role, with a narrower scope than a member's; a missing or foreign entity is a no-op (rule 4). A job that must act as a person calls `verifyActor()`, which verifies the membership again at run time and returns `null` once the person was removed (ADR 0002 rule 7). **Only the enqueue side is built in the jobs-and-email step.** The handler side of tenant jobs is built with the first real tenant job (orgs and invites); until then the real registry has system queues only and the tenant path is tested with a test-only registry. Exceptions-register row 24 stays Proposed with that trigger.
  5. **Dedupe at enqueue** uses the queue policy `short` with a `singletonKey`, optionally with a time window. **No send-tracking table (ledger) is built now.** The duplicate window of the known gap stays, and is documented where it matters. A landing row adds a ledger when a duplicate email would cause harm or support needs delivery status. **Found in sub-step 3:** under the policy `short` pg-boss keeps one queued job per singleton key, and a job with no key is one more group, so a second keyless enqueue was dropped (a distinct email lost); the job layer therefore gives a `short` queue a key on every enqueue, the caller's `dedupeKey` or else the correlation id.
  6. **Retries and dead letter:** exponential backoff with a bounded number of attempts per queue, then a dead-letter queue that nothing consumes and an error log line; alerting and replay stay out of scope. **Session cleanup moves to the auth step:** it needs the `sessions` table, which that step creates; the jobs step's scheduled example is a test-only registry queue.
- **Evidence (four experiments on pg-boss 12.38.0 and PostgreSQL 18.6, real output in the project brief, note N142):** `send({ db })` needs `start()` on the sender; a plain `singletonKey` does not dedupe, the policy `short` with a key does (while a job is queued) and `singletonSeconds` adds a slot-aligned window that a duplicate can straddle; `TestClock` drives cron and retry backoff without sleeps, and needs the right to create objects in the `pgboss` schema (so not the runtime role); a worker killed in the middle of a job leaves the job `active` until `expireInSeconds`, then it is retried and completed once by another worker.
- **What it means in plain words:** the waiter writes the order ticket on the same page as the sale, but is never handed the ledger; the cooks (the worker) get a key to their own station when the order is read, never the waiter's badge; and a cook who vanishes mid-dish is noticed when the timer runs out, and the dish is cooked again.
- **Diagrams:** [docs/diagrams/jobs-enqueue-design.mmd](../diagrams/jobs-enqueue-design.mmd) (embedded below), [docs/diagrams/jobs-context-design.mmd](../diagrams/jobs-context-design.mmd) and [docs/diagrams/jobs-email-flow.mmd](../diagrams/jobs-email-flow.mmd).
- **Caused by:** exceptions-register row 18, the landing rows of the data foundation (the transaction exposure, a job never carries a context), and the owner's decisions D1 and D2 on the plan of the jobs-and-email step.
- **The original text above is unchanged.**

```mermaid
flowchart TD
    %% Jobs and email, sub-step 1: how a scope exposes the transaction for an atomic enqueue (decision notes N142 to N145).
    %% Source of the diagram embedded in docs/project-brief.md and in the 2026-11-02 amendment of ADR 0005. Keep the copies in sync.
    q{"How does a job join the transaction of a business write<br/>without the raw transaction reaching application code?"}
    q --> A["A. A method on the scope: scope.jobs.enqueue(queue, payload)<br/>CHOSEN. The transaction is used inside packages/db and never returned"]
    q --> B["B. Deferred: scope.jobs.after(...) collects jobs,<br/>database.ts sends them just before COMMIT"]
    q --> C["C. An opaque TxHandle passed to enqueue(handle, context, ...)"]

    A --> A1["Org scope: tenant queues only, organizationId taken from the context.<br/>Unscoped scope: system queues only (allowlist). The wrong kind is a type error and a run-time reject"]
    A --> A2["Proven on pg-boss 12.38.0: send({db}) needs boss.start() (its queue lookup uses its own pool).<br/>A statement that fails inside the callback aborts the transaction,<br/>so a later enqueue THROWS and the commit silently rolls back everything, the earlier job too"]
    B -.->|"against"| B1["No job id and no 'deduplicated' answer for the caller;<br/>a send failure shows up after the business code thinks it is done"]
    C -.->|"against"| C1["Application code holds a transaction capability it can store or pass around;<br/>the caller must pass the organization correctly, which is the mistake to prevent"]

    classDef chosen stroke-width:3px,fill:#d1fae5,stroke:#047857,color:#1f2937
    classDef against fill:#fecaca,stroke:#b91c1c,color:#1f2937
    class A chosen
    class B1,C1 against
```

### 2026-11-03: the worker runtime, first half (jobs-and-email sub-step 5a)

- **Original rules refined:** rule 2 (idempotent handlers), rule 8 (the system context, now at run time), the confirmed defaults (retries, dead letter, the worker as a separate entrypoint) and the amendment of 2026-11-02, item 6 (retries and dead letter).
- **What changed (instructed by the owner, 2026-11-03):**
  1. **`createJobWorker` in `packages/db/src/jobs/worker.ts` is the only code that calls `boss.work`** (a scan test holds it, like `.send(` and `createQueue(`). It imports nothing from `@saas/core`: the logger comes in through a small `JobLog` interface, so `packages/db` stays persistence-only. The worker never creates a queue and never migrates; it supervises.
  2. **A handler gets `{ jobId, attempt, correlationId, signal, payload }` and `{ unscoped(use) }`.** The payload is parsed with the queue's strict schema before the handler runs (the second validation of the amendment of 2026-11-02, item 3). `Handlers` is a record over the system queues, so a queue without a handler is a compile error. A tenant queue is refused at construction (the tenant handler side waits for the first tenant job, register row 24).
  3. **Permanent failures skip the retries through pg-boss's own per-job result.** Each queue is worked with `perJobResults: true`; the handler of the facade returns `completed`, `failed` or `deadletter` for the job, and `deadletter` "fails the job terminally and routes it straight to the queue's dead letter queue, bypassing any remaining retries" (pg-boss 12.38.0, `types.d.ts`). An invalid payload and a `PermanentJobError` return `deadletter`; any other error returns `failed`, and pg-boss retries it by the queue's policy and dead-letters it after the last attempt. The tests show it (state `failed`, `retry_count` 0, one job in the dead-letter queue, the handler never called for an invalid payload).
  4. **Logging is the class and the code of an error, never its message and never the payload.** One line at the start and one at the end of an attempt, with the queue, the job id, the attempt, the duration, the outcome and the correlation id; an error-level line on the last failed attempt and on a permanent failure, with the same correlation id. The failure output stored in `pgboss.job.output` is the same class and code.
  5. **The pool of the worker's own pg-boss instance is the sum of the queues' concurrency plus a fixed headroom** (`poolSizeFor`), so that the polling of every worker, the settlements and the maintenance pass never wait for a connection that handlers hold.
- **What it means in plain words:** the cooks (workers) read each ticket with a checklist before cooking; a ticket that is not a valid order goes straight to the "cannot be cooked" tray, a dish that fails is retried by the house rules and then goes to the same tray with a note that names the kind of problem and never the order.
- **Evidence:** the brief, notes N166 to N169, and `packages/db/test/jobs-worker.test.ts` and `jobs-worker-clock.test.ts`.
- **Diagram:** [docs/diagrams/jobs-worker-lifecycle.mmd](../diagrams/jobs-worker-lifecycle.mmd) (embedded below).
- **The original text above is unchanged.**

```mermaid
sequenceDiagram
    %% Jobs and email, sub-steps 5a and 5b: the start of a worker and the life of one job, from enqueue to completion, retry, the dead-letter queue, a killed worker and the cron scheduler (decision notes N166 to N169 and N171 to N175).
    %% Source of the diagram embedded in docs/project-brief.md and in the 2026-11-03 amendment of ADR 0005. Keep the copies in sync.
    autonumber
    participant S as Scope (withUnscoped, runtime role)
    participant DB as PostgreSQL (pgboss schema)
    participant W as createJobWorker (packages/db, the only boss.work)
    participant H as Handler (apps/worker)
    participant L as JobLog (injected, no @saas/core in packages/db)

    Note over W,DB: start() of the worker (sub-step 5b: the queue check, note N171)
    W->>DB: boss.start() with supervise on, then getQueue(queue) and getQueue(deadLetter) for every queue of the registry
    alt the pgboss schema or a queue is missing
        W->>L: error "job queue is missing, run ops migrate" (the queue's name, from the registry)
        W-->>W: start() rejects (code QUEUE_MISSING); apps/worker logs "worker failed to start" (class and code) and exits 69
    else all queues exist
        W->>DB: boss.work(queue) for every queue (a missing queue would raise no error here, so the check above is needed)
    end
    S->>DB: scope.jobs.enqueue(queue, ids) in the scope's transaction
    Note over S,DB: commit keeps the job, rollback removes it (sub-step 3)
    loop every poll, up to the queue's concurrency handlers at once
        W->>DB: fetch 1 job (batchSize 1, includeMetadata, perJobResults)
        W->>W: parse job.data with the queue's strict schema
        alt payload invalid
            W->>L: error "payload is invalid" (class InvalidPayload, no payload, no issues)
            W-->>DB: settle as deadletter, no retries, the dead-letter queue gets the job
        else payload valid
            W->>L: info "job started" (queue, jobId, attempt, correlationId)
            W->>H: handler({ jobId, attempt, correlationId, signal, payload }, { unscoped })
            alt handler returns
                W->>L: info "job completed" (durationMs, outcome)
                W-->>DB: settle as completed
            else handler throws PermanentJobError
                W->>L: error "failed permanently" (class and code only)
                W-->>DB: settle as deadletter, no retries
            else handler throws anything else
                alt attempts left (retryCount below retryLimit)
                    W->>L: warn "will be retried" (class and code only, never the message)
                    W-->>DB: settle as failed, start_after = now + delay (backoff and jitter)
                    Note over DB,W: the same job is claimed again later, attempt + 1
                else last attempt
                    W->>L: error "failed on its last attempt, dead-lettered" (same correlationId)
                    W-->>DB: settle as failed, pg-boss moves it to the dead-letter queue
                end
            end
        end
    end
    Note over W,DB: stop(graceful): no new fetch, running handlers finish until the timeout, then their AbortSignal fires and their jobs are failed (retried by the policy). A worker killed instead leaves the job active until expireInSeconds, then the supervisor retries it (note N142 (d))
    Note over W,DB: a worker killed with SIGKILL leaves its job active. A supervising worker (supervise true) finds it after expireInSeconds, on its next maintenance pass (superviseIntervalSeconds and monitorIntervalSeconds, a minute by default), moves it to retry, and the job runs once more with retry_count 1 (note N173)
    Note over W,DB: cron: a schedule row in pgboss.schedule is fired by a worker started with schedule true, one job per minute slot, even when two workers have schedule true (note N172); the registry's cron field is not read by anything yet (note N171)
```

### Amendment 2026-11-03 (sub-step 5b): the worker's start checks its queues, and the harder paths are tests

- **What changed:** `createJobWorker`'s `start()` now checks, before any `boss.work`, that every queue of the registry and its dead-letter queue exist, and fails with `code: "QUEUE_MISSING"` if not (pg-boss raises no error for `work()` on a missing queue, shown by an experiment). The application exits 69, as for any dependency that is not ready (note N170). Tests of the harder paths were added: a SIGKILL of a worker mid-job recovered by a supervisor, cron once across two workers, the startup failures of the compiled worker, and a pin of the `PUBLIC` `EXECUTE` limit.
- **What did not change:** the registry's `cron` field is still read by nothing; where schedules get registered is open (note N171, recommendation A: `ensureQueues`).
- **Evidence:** the brief, notes N171 to N175. The diagram of the amendment above was updated in the same step.

### Amendment 2026-11-03 (sub-step 5c): the worker's signals are tested against a real database, and `createJobs` is gone

- **What changed:** the CI job `signals` runs `ops bootstrap` and `ops migrate` on a PostgreSQL service and then sends a real SIGTERM and SIGINT to the compiled worker, which must start on the database and exit 0 through its shutdown handler. `createJobs` (the earlier unscoped pg-boss factory) and `installJobsSchema` are deleted; the raw pg-boss instances that a few tests need are built by a test-only helper. The test seam `maintenanceIntervalSeconds` is a property of the internal `createJobWorkerFor` only, and a type-level test keeps it off `createJobWorker`.
- **What did not change:** every rule above, and the open question of where cron schedules are registered (note N171).
- **Evidence:** the brief, notes N176 to N178.
- **The original text above is unchanged.**

### Amendment 2026-11-11 (auth stop 6): where cron schedules are registered, and who runs the scheduler

- **What changed (decided by the owner in ADR 0013 D5, 2026-11-06, built in auth stop 6):** the open question of note N171 is closed with option A. **`ensureQueues`, run by `ops migrate` under the migration role, writes the schedules:** every registry queue with a `cron` gets exactly one row in `pgboss.schedule` (key `""`, UTC, the envelope alone as its payload), and every other row is removed, so the table equals the registry. Running it again changes nothing. A cron is allowed only on a system queue whose payload is the envelope alone, because a schedule's payload is fixed when it is written (`registryProblems` refuses anything else, and `ensureQueues` refuses it before it writes). **Every production worker runs the scheduler** (`schedule: true` in `apps/worker/src/main.ts`); pg-boss's claim in the database makes one firing per slot even with several schedulers (note N172). **The API never schedules** (its sender has `schedule: false`, note N152). Both rules have tests that observe the scheduler's trace in the database (its internal queue).
- **The first recurring job** is `auth.cleanup` (every 10 minutes): the recurring-job test of this ADR's "Required tests" is `packages/db/test/auth-cleanup-schedule.test.ts` (one firing on virtual time runs the handler once, the schedule exists after `ops migrate` and only once) with the two-scheduler test of N172.
- **Scheduling inside a transaction (S3, issue #945) stays history:** `ensureQueues` uses its own pg-boss instance and pool and passes no `db`, so `schedule()` (one `INSERT ... ON CONFLICT (name, key) DO UPDATE` in pg-boss 12.38.0, `plans.js` 1788) commits on its own.
- **Diagram: this amendment supersedes the worker-lifecycle diagram embedded in the amendment of 2026-11-03 (sub-step 5a).** That copy is a dated snapshot and stays as it was; its last note says the registry's `cron` field is read by nothing, which was true then. The current diagram (source: [docs/diagrams/jobs-worker-lifecycle.mmd](../diagrams/jobs-worker-lifecycle.mmd)) says where the schedule rows come from. The cleanup's own sequence is [docs/diagrams/0013-cleanup-sequence.mmd](../diagrams/0013-cleanup-sequence.mmd), embedded in ADR 0013.

```mermaid
sequenceDiagram
    %% Jobs and email, sub-steps 5a and 5b: the start of a worker and the life of one job, from enqueue to completion, retry, the dead-letter queue, a killed worker and the cron scheduler (decision notes N166 to N169 and N171 to N175).
    %% Source of the diagram embedded in docs/project-brief.md and in the 2026-11-03 amendment of ADR 0005. Keep the copies in sync.
    autonumber
    participant S as Scope (withUnscoped, runtime role)
    participant DB as PostgreSQL (pgboss schema)
    participant W as createJobWorker (packages/db, the only boss.work)
    participant H as Handler (apps/worker)
    participant L as JobLog (injected, no @saas/core in packages/db)

    Note over W,DB: start() of the worker (sub-step 5b: the queue check, note N171)
    W->>DB: boss.start() with supervise on, then getQueue(queue) and getQueue(deadLetter) for every queue of the registry
    alt the pgboss schema or a queue is missing
        W->>L: error "job queue is missing, run ops migrate" (the queue's name, from the registry)
        W-->>W: start() rejects (code QUEUE_MISSING); apps/worker logs "worker failed to start" (class and code) and exits 69
    else all queues exist
        W->>DB: boss.work(queue) for every queue (a missing queue would raise no error here, so the check above is needed)
    end
    S->>DB: scope.jobs.enqueue(queue, ids) in the scope's transaction
    Note over S,DB: commit keeps the job, rollback removes it (sub-step 3)
    loop every poll, up to the queue's concurrency handlers at once
        W->>DB: fetch 1 job (batchSize 1, includeMetadata, perJobResults)
        W->>W: parse job.data with the queue's strict schema
        alt payload invalid
            W->>L: error "payload is invalid" (class InvalidPayload, no payload, no issues)
            W-->>DB: settle as deadletter, no retries, the dead-letter queue gets the job
        else payload valid
            W->>L: info "job started" (queue, jobId, attempt, correlationId)
            W->>H: handler({ jobId, attempt, correlationId, signal, payload }, { unscoped })
            alt handler returns
                W->>L: info "job completed" (durationMs, outcome)
                W-->>DB: settle as completed
            else handler throws PermanentJobError
                W->>L: error "failed permanently" (class and code only)
                W-->>DB: settle as deadletter, no retries
            else handler throws anything else
                alt attempts left (retryCount below retryLimit)
                    W->>L: warn "will be retried" (class and code only, never the message)
                    W-->>DB: settle as failed, start_after = now + delay (backoff and jitter)
                    Note over DB,W: the same job is claimed again later, attempt + 1
                else last attempt
                    W->>L: error "failed on its last attempt, dead-lettered" (same correlationId)
                    W-->>DB: settle as failed, pg-boss moves it to the dead-letter queue
                end
            end
        end
    end
    Note over W,DB: stop(graceful): no new fetch, running handlers finish until the timeout, then their AbortSignal fires and their jobs are failed (retried by the policy). A worker killed instead leaves the job active until expireInSeconds, then the supervisor retries it (note N142 (d))
    Note over W,DB: a worker killed with SIGKILL leaves its job active. A supervising worker (supervise true) finds it after expireInSeconds, on its next maintenance pass (superviseIntervalSeconds and monitorIntervalSeconds, a minute by default), moves it to retry, and the job runs once more with retry_count 1 (note N173)
    Note over W,DB: cron: a schedule row in pgboss.schedule is fired by a worker started with schedule true, one job per minute slot, even when two workers have schedule true (note N172); the schedule rows are written from the registry's cron field by ensureQueues under ops migrate (auth stop 6, note N229; before it the field was read by nothing, N171), and every production worker has schedule true
```

- **Evidence:** the brief, notes N229 to N233.
- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged** (CLAUDE.md rule 10 as clarified on 2026-11-11: an embedded diagram is a dated snapshot, note N233).

### Erratum 2026-11-16 (audit foundation stop 8): the diagram of the amendment of 2026-11-11 (auth stop 6), with its syntax fixed

The diagram in the amendment above does not render, because a `;` in its message or note text ends a Mermaid statement; below is the same diagram with each such `;` replaced by `,` and nothing else changed: its content is unchanged, and the original snapshot is left as it was (CLAUDE.md rule 10).

```mermaid
sequenceDiagram
    %% Jobs and email, sub-steps 5a and 5b: the start of a worker and the life of one job, from enqueue to completion, retry, the dead-letter queue, a killed worker and the cron scheduler (decision notes N166 to N169 and N171 to N175).
    %% Source of the diagram embedded in docs/project-brief.md and in the 2026-11-03 amendment of ADR 0005. Keep the copies in sync.
    autonumber
    participant S as Scope (withUnscoped, runtime role)
    participant DB as PostgreSQL (pgboss schema)
    participant W as createJobWorker (packages/db, the only boss.work)
    participant H as Handler (apps/worker)
    participant L as JobLog (injected, no @saas/core in packages/db)

    Note over W,DB: start() of the worker (sub-step 5b: the queue check, note N171)
    W->>DB: boss.start() with supervise on, then getQueue(queue) and getQueue(deadLetter) for every queue of the registry
    alt the pgboss schema or a queue is missing
        W->>L: error "job queue is missing, run ops migrate" (the queue's name, from the registry)
        W-->>W: start() rejects (code QUEUE_MISSING), apps/worker logs "worker failed to start" (class and code) and exits 69
    else all queues exist
        W->>DB: boss.work(queue) for every queue (a missing queue would raise no error here, so the check above is needed)
    end
    S->>DB: scope.jobs.enqueue(queue, ids) in the scope's transaction
    Note over S,DB: commit keeps the job, rollback removes it (sub-step 3)
    loop every poll, up to the queue's concurrency handlers at once
        W->>DB: fetch 1 job (batchSize 1, includeMetadata, perJobResults)
        W->>W: parse job.data with the queue's strict schema
        alt payload invalid
            W->>L: error "payload is invalid" (class InvalidPayload, no payload, no issues)
            W-->>DB: settle as deadletter, no retries, the dead-letter queue gets the job
        else payload valid
            W->>L: info "job started" (queue, jobId, attempt, correlationId)
            W->>H: handler({ jobId, attempt, correlationId, signal, payload }, { unscoped })
            alt handler returns
                W->>L: info "job completed" (durationMs, outcome)
                W-->>DB: settle as completed
            else handler throws PermanentJobError
                W->>L: error "failed permanently" (class and code only)
                W-->>DB: settle as deadletter, no retries
            else handler throws anything else
                alt attempts left (retryCount below retryLimit)
                    W->>L: warn "will be retried" (class and code only, never the message)
                    W-->>DB: settle as failed, start_after = now + delay (backoff and jitter)
                    Note over DB,W: the same job is claimed again later, attempt + 1
                else last attempt
                    W->>L: error "failed on its last attempt, dead-lettered" (same correlationId)
                    W-->>DB: settle as failed, pg-boss moves it to the dead-letter queue
                end
            end
        end
    end
    Note over W,DB: stop(graceful): no new fetch, running handlers finish until the timeout, then their AbortSignal fires and their jobs are failed (retried by the policy). A worker killed instead leaves the job active until expireInSeconds, then the supervisor retries it (note N142 (d))
    Note over W,DB: a worker killed with SIGKILL leaves its job active. A supervising worker (supervise true) finds it after expireInSeconds, on its next maintenance pass (superviseIntervalSeconds and monitorIntervalSeconds, a minute by default), moves it to retry, and the job runs once more with retry_count 1 (note N173)
    Note over W,DB: cron: a schedule row in pgboss.schedule is fired by a worker started with schedule true, one job per minute slot, even when two workers have schedule true (note N172), the schedule rows are written from the registry's cron field by ensureQueues under ops migrate (auth stop 6, note N229, before it the field was read by nothing, N171), and every production worker has schedule true
```

### 2026-11-23: the tenant handler side, built with the first tenant job (orgs-and-invites stop 4a)

- **What the amendment of 2026-11-02 designed and this stop built** (brief notes N348 to N354; exceptions-register row 24, now Registered):
  - **The `JobContext`** (`packages/db/src/jobs/job-context.ts`): issued only by the job layer after it reads the payload's organization; frozen; `organizationId` and no other key; recorded in a module-private `WeakSet`; refused by `withJob` when forged, cast, copied, missing, or a member's `VerifiedContext`. `withOrganization` refuses a JobContext in turn.
  - **The worker runs tenant queues.** The registry's construction-time refusal of a tenant queue is gone. For each tenant job the layer issues a context; a missing organization completes the job as a no-op with one warning (ids only), and the handler is not called (rule 4).
  - **What a tenant handler gets:** `{ organizationId, scoped(use) }`, never the context object, so it cannot keep it, pass it on or put it in a payload. `scoped` runs one transaction of the **job scope**: `organization.get`, `memberships.verifyActor(userId, permission)` and the queue's own functions (`invitations.findForSend`, `storeTokenHash`). There is no audit writer, no member write, no enqueue: "a narrower scope than a member's".
  - **`verifyActor`, as built:** the membership read again at run time, then the permission on that fresh role; null when the person was removed or lacks it. Its result is a plain frozen record, never a VerifiedContext ("a job never carries or keeps one").
- **Changed from the design's wording:** the design wrote `ctx.verifyActor()` calling `verifyMembership` again. As built it is a function of the job scope that reads inside the job's own transaction, because `verifyMembership` returns a VerifiedContext and a job must never hold one. The name `JobContext` used to denote the system handler's argument `{ unscoped }`; that type is now `SystemHandlerContext`, and the tenant one is `TenantHandlerContext`.
- **The pool rule changed:** `poolSizeFor` sums the concurrency of every queue, system and tenant (a tenant handler's transaction holds a connection too). The real registry: 4 + 1 + 2 + the headroom of 4 = 11.
- **Guards:** the WeakSet and the tests of `test/job-context.test.ts`; a scan of who may name `issueJobContext`, `assertJobContext` and `withJob` (`tools/test/job-context-issuers.test.ts`); the lint rule `authz:job-context-cast`; the leak tests run from the job scope; the removed-actor test (ADR 0014 D15).
- **The diagram, as built** (source: [docs/diagrams/jobs-context-design.mmd](../diagrams/jobs-context-design.mmd)):

```mermaid
flowchart TD
    %% How a job handler gets its data access. Designed in jobs and email sub-step 1 (decision note N146); the TENANT side BUILT in
    %% orgs-and-invites stop 4a (2026-11-23, register row 24). Source of the diagram embedded in docs/project-brief.md. Keep the two in sync.
    enq["Enqueue (inside the business transaction)<br/>payload = envelope + ids only.<br/>NEVER a VerifiedContext, a role or a user object"]
    enq --> run["Worker claims the job, validates the payload with the registry's Zod schema"]
    run --> kind{"scope of the queue<br/>in the registry"}
    kind -->|"system"| sys["ctx.unscoped(use): the global-table allowlist only (ADR 0005 rule 8).<br/>BUILT (jobs and email)"]
    kind -->|"tenant"| iss{"The job layer reads the payload's organization<br/>(issueJobContext, its own short transaction)"}
    iss -->|"gone"| gone["No-op: completed, the handler not called, one warning with ids only"]
    iss -->|"found"| ten["JobContext: frozen, organizationId only (no user, no role), in a private WeakSet;<br/>refused if forged, cast or copied. The handler gets { organizationId, scoped(use) },<br/>never the context object. The job scope: organization.get, memberships.verifyActor,<br/>invitations.findForSend and storeTokenHash. No audit writer, no member write, no enqueue.<br/>BUILT in stop 4a (register row 24, Registered)"]
    ten --> actor{"does the job act as the person?"}
    actor -->|"no (default)"| done1["Runs bound to the organization<br/>(authorization happened when the action was accepted, ADR 0005 rule 4)"]
    actor -->|"yes: memberships.verifyActor(userId, permission)"| va["The membership read again at run time, the permission on the fresh role:<br/>null after the person was removed or demoted (ADR 0002 rule 7, ADR 0014 D15).<br/>A plain frozen record, never a VerifiedContext"]

    classDef built fill:#d1fae5,stroke:#047857,color:#1f2937
    class sys,ten,va,gone built
```

- **Caused by:** the first real tenant job, the instruction for orgs-and-invites stop 4a (brief note N348).
- **Περίληψη:** χτίστηκε η πλευρά του handler για τα tenant jobs. Το `JobContext` φέρει μόνο τον οργανισμό, το εκδίδει μόνο το job layer, και ο handler δεν το κρατά ποτέ: παίρνει μόνο ένα `scoped`. Το `verifyActor` ξαναδιαβάζει το membership την ώρα που τρέχει το job.

**The original text above is unchanged.**
