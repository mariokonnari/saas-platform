# ADR 0006: Stripe source of truth and webhook strategy

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

Organizations pay for plans through Stripe subscriptions, and plans drive usage limits. This ADR decides where subscription state lives, how Stripe's webhooks update it, and how that stays correct when events are duplicated, delayed, reordered or lost.

Constraints from earlier ADRs and the brief:

- **ADR 0005:** the webhook handler stores the event and enqueues its processing in one transaction. Handlers are idempotent, payloads carry ids only, and a job with no organization runs in a narrow system context that cannot reach tenant-owned tables. This also leans on the pending jobs spike.
- **ADR 0001:** `subscriptions` are tenant-owned. A webhook arrives with **no organization context**, so the organization must be resolved from our own data, never trusted from the event alone.
- **ADR 0004:** billing is owner-only. The webhook route is public, so its authentication is the signature check, declared as its route policy.
- **Brief:** "usage limits per plan" are enforced by us, on local state. Stripe runs in **test mode only**.

Everyday analogy: Stripe is the bank. Webhooks are the bank's mail notices. Our database is a notebook of each customer's status, so we do not phone the bank on every request.
- In **Option A**, a notice is only a tap on the shoulder: we phone the bank, ask "what is the status right now?", and write that down. Mail can arrive late or out of order, but the phone call always gives the latest truth.
- In **Option B**, we copy what the notice says, and must check the dates ourselves.
- In **Option C**, there is no notebook and we phone the bank for every question.

## Options

### Option A: Stripe is the authority; local mirror; events are notifications (re-fetch, then upsert)
- How it works: a verified event only triggers work. The processing job fetches the current Stripe object and upserts the local mirror idempotently.
- Pros: robust to duplicate and out-of-order delivery by design; limits are read locally; fits ADR 0005 directly.
- Cons: one API call per event; can skip intermediate states; needs per-subscription serialization; tests need a Stripe API fake.

### Option B: Stripe is the authority; local mirror; apply the event payload
- How it works: each event's payload is applied directly to the mirror.
- Pros: no extra API calls; every transition is seen; the common tutorial approach.
- Cons: ordering is our problem (created timestamps, version guards); many event shapes to handle correctly.

### Option C: No local mirror; read from Stripe live
- How it works: subscription status is fetched from Stripe when needed. Webhooks only trigger side effects.
- Pros: simplest to build.
- Cons: every limit check depends on Stripe latency, rate limits and uptime; poor fit for usage limits.

## Decision

**Option A: Stripe is the authority for billing state; the app keeps a local mirror that webhook-triggered jobs refresh by re-fetching the current object.**

- **Recommendation at the time:** A. It removes the hardest webhook problem (duplicate and out-of-order delivery) by design, keeps limits on local data so a Stripe outage cannot take the app down, and slots into ADR 0005.
- **Strongest argument against:** re-fetching returns only the latest state, so intermediate states can be skipped (a payment that failed and then succeeded may look like nothing happened) and event-type side effects still need the event itself, giving two code paths. It depends on the Stripe API being reachable at processing time. Two jobs for one subscription can race, so a stale read could overwrite a newer one. B avoids the extra call and the stale-read race, and is what most tutorials teach.
- **Why we accepted that risk:** retries cover short Stripe outages, per-subscription serialization removes the race, side effects are tied to the event id so they still fire per event, and a reconciliation job repairs any drift.

### Rules (confirmed in the interview)

1. **Signature check.** The webhook endpoint verifies the Stripe signature on the **raw body**. An invalid request is rejected and nothing is stored. The route's declared policy (ADR 0004) is "public, signature-verified".
2. **Inbox with a unique event id.** The endpoint inserts the Stripe event id into the event table under a unique constraint and enqueues the processing job **in the same transaction** (ADR 0005), then returns `200`. A duplicate delivery inserts nothing and enqueues nothing.
3. **Re-fetch, then idempotent upsert.** The processing job fetches the current Stripe object and upserts the local mirror idempotently.
4. **Serialized per subscription.** Processing for one subscription is serialized (for example with an advisory lock) so a stale read cannot overwrite a newer one.
5. **Side effects run once per event id.** Effects driven by event type (for example a payment-failed email) are enqueued in the same transaction that marks the event processed, keyed by the event id. Replaying the job does not repeat them.
6. **Event table and customer mapping are global.** The event table and the customer-to-organization mapping are **global tables with stated reasons**, because events arrive before the organization is known. The job resolves the organization and then runs in organization context.
7. **Entitlements come only from the local mirror.** The app never calls Stripe to decide a limit.
8. **A success redirect is never trusted.** On return from Checkout, the server fetches the Checkout Session from Stripe, checks that its customer maps to the current organization, and uses the same upsert. The UI shows a **pending** state until the mirror is updated.
9. **Test mode only.**
10. **Reconciliation is core.** A recurring job compares local subscriptions with Stripe and repairs drift.

### Table classification (ADR 0001, rule 6)

| Table | Class | Reason |
|---|---|---|
| `stripe_events` | **global** | Events arrive before the organization is known, so the inbox cannot be tenant-scoped. Holds Stripe ids, type and processing status, with no payload stored by default. |
| `stripe_customers` | **global** | Maps `stripe_customer_id` to `organization_id`, and must be readable before any organization context exists. Identifiers only, and never exposed to tenant requests. |
| `subscriptions` | **tenant-owned** | Carries `organization_id`; the mirror of the organization's Stripe subscription. |

### Processing shape: two stages (accepted)

ADR 0005 says a job with no organization runs in the system context, which cannot reach tenant-owned tables. To satisfy that, and the rule that the job resolves the organization and then runs in organization context, processing is split into **two jobs**:

1. **`resolve-event`** (system job): reads `stripe_events` and `stripe_customers` only, records the organization, and enqueues stage 2. Unknown customers are marked unresolvable, visibly.
2. **`process-event`** (tenant job, payload: `organizationId` and the event row id): takes the lock, fetches the object, upserts the mirror, enqueues side effects and marks the event processed.

**Rejected alternative: one job with an explicit, audited switch from system context to organization context.** It widens the system-context loophole: a single handler would hold both the ability to read global tables and the ability to step into any organization, so the boundary ADR 0005 draws would depend on trust in that one handler (and on its audit trail) instead of being enforced by the job system. With two jobs, the system stage cannot reach tenant tables at all, and the tenant stage cannot start without an organization id.

### Confirmed defaults

- **Hosted Stripe Checkout and Customer Portal.** No card data touches our servers. Plan changes in the portal flow through the same webhook path.
- **Flat-priced plans only.** No per-seat quantity and no metered billing in core. Usage limits are our own counters. An organization with no subscription is on an implicit free plan.
- **One customer per organization, created at first upgrade**, with a Stripe idempotency key derived from the organization id so two owners clicking at once create one customer.
- **Unresolvable events** are kept and made visible rather than dropped.
- **Pin the Stripe API version** used by the SDK and the webhook endpoint.
- No raw event payload is stored (data minimization); debugging relies on Stripe's dashboard.

Still proposed, not yet confirmed: the Stripe price id to plan key mapping lives in code.

### When B or C would be the right call instead

- **B (apply the event payload):** event volume or latency makes re-fetching too costly or hits Stripe rate limits; or every transition must be recorded (usage-based billing, an invoice ledger). A sensible hybrid is to apply payloads for ledger-like objects and re-fetch for subscription state. Cost of switching: ordering guards and version checks, plus a test for every event shape.
- **C (no mirror):** a tiny prototype with rare entitlement checks, or no worker available. Cost of switching: build the mirror, the inbox and the sync later, and every limit check changes from a Stripe call to a local read.

## Consequences

**Easier**
- Duplicate, delayed and reordered events cannot corrupt state, because the mirror is always rebuilt from Stripe's latest object.
- Limit checks are local and fast, and keep working when Stripe is down.
- A clear interview story for idempotency, ordering, lost events and trust boundaries.

**Harder**
- A Stripe API fake or recorded fixtures are needed in tests, and CI must never hit the real Stripe API.
- Per-subscription serialization adds locking. An advisory lock held across a network call keeps a database connection busy, so the lock has a **short timeout** (confirmed); whether to use a transaction-level or a session-level lock is settled at implementation.
- The Stripe SDK needs the **raw request body** for signature verification, which constrains the framework and body-parsing setup in ADR 0007.

**Known gaps (named, not hidden)**
- **Skipped transitions.** State comes from the latest fetch, but side effects come from each event. A "payment failed" email can therefore arrive after the subscription has already recovered. **Rule (confirmed):** an event-driven email checks the current mirror state before sending. It is decided and tested at the billing-email step.
- **Dunning and grace policy (confirmed).** What a `past_due` organization may do (limits, grace period) is a product decision for the usage-limits step.
- **A global table holds organization ids.** `stripe_customers` is global but contains `organization_id`. It is a lookup table only, imported by the Stripe module alone, and covered by a boundary test (confirmed); the risk is that a tenant request path ever queries it.
- **Personal data at a processor.** Creating a Stripe customer sends an organization name and a billing email to Stripe. Keep it minimal. Retention and erasure are out of scope.
- Refunds, disputes, invoices, tax, multiple subscriptions per organization and live-mode operation are out of scope.
- The audit log's treatment of changes with no human actor (a webhook-driven plan change) is decided in ADR 0010 (confirmed).
- **Unverified external claims** about Stripe and pg-boss are collected in the brief's "Assumptions to verify at implementation".
- The local webhook delivery tool (for example the Stripe CLI) is chosen at implementation.

**Required tests** (`CLAUDE.md` rule 6)
- **Signature:** a valid signature is accepted; a missing, invalid or tampered one returns 400 and stores nothing; a re-serialized body fails verification (the route receives the raw body).
- **Idempotency:** the same event id delivered twice yields one event row, one enqueued job, and one processed effect.
- **Atomic inbox:** a forced failure after the event insert rolls back both the event row and the job (relies on the ADR 0005 spike).
- **Out of order:** delivering events in reverse order leaves the mirror at Stripe's latest state (using a fake Stripe client).
- **Stale read:** concurrent processing for one subscription cannot let an older fetch overwrite a newer one (a concurrency test with a controllable fake).
- **Organization resolution:** an unknown customer leaves the event unresolvable and visible with no tenant write; an event whose metadata names a different organization than our mapping is resolved by the mapping.
- **Cross-tenant (ADR 0001):** an event for organization A's customer cannot change organization B's subscription.
- **Contexts (ADR 0005):** the resolve stage runs in the system context and cannot read or write `subscriptions`; the process stage runs with organization context and fails without it.
- **Side effects once:** replaying the processing job enqueues each event-driven effect once.
- **Entitlements local:** with the Stripe client stubbed to throw, limit checks still work; the entitlements module has no Stripe import.
- **Checkout return:** a `session_id` whose customer maps to another organization is rejected; a return without a webhook still updates the mirror via the server fetch; the UI shows pending until it does; a non-owner cannot start Checkout or open the portal (ADR 0004).
- **Customer creation:** two concurrent first upgrades for one organization create one Stripe customer and one mapping row.
- **Reconciliation:** a deliberately stale mirror is repaired by the recurring job, which fans out per organization from the global mapping without reading tenant tables in the system context.
- **Test mode only:** startup refuses a live Stripe key.
- **Classification:** `stripe_events` and `stripe_customers` are global with the reasons above, `subscriptions` is tenant-owned, and the ADR 0001 classification test knows all three.
- **Boundary:** only the Stripe module imports the global customer mapping (lint or dependency rule, tool chosen in ADR 0007 and 0008).

## Diagram

Decision flow (source: [docs/diagrams/0006-stripe-decision.mmd](../diagrams/0006-stripe-decision.mmd)):

```mermaid
flowchart TD
    Q{"Where does subscription<br/>state live?"}
    Q --> A["A. Stripe is the authority, local mirror,<br/>re-fetch on each event"]
    Q --> B["B. Stripe is the authority, local mirror,<br/>apply the event payload"]
    Q --> C["C. No mirror,<br/>read live from Stripe"]

    A ==>|"chosen (ADR 0006)"| D["Signature checked on the raw body<br/>event inbox with a unique id, enqueue in the same transaction (ADR 0005)<br/>serialized upsert per subscription<br/>entitlements read only from the local mirror<br/>reconciliation job in core, test mode only"]
    B -.->|"revisit if"| RB["Event volume or latency makes re-fetching too costly,<br/>or every transition must be recorded<br/>(use payloads for ledger-like objects)"]
    C -.->|"revisit if"| RC["Tiny prototype with rare entitlement checks,<br/>or no worker available"]

    classDef chosen stroke-width:3px
    class A chosen
```

Webhook processing and reconciliation (source: [docs/diagrams/0006-webhook-processing-sequence.mmd](../diagrams/0006-webhook-processing-sequence.mmd)). The two-stage split is the accepted processing shape.

```mermaid
sequenceDiagram
    autonumber
    participant Stripe
    participant API as Webhook endpoint
    participant DB as PostgreSQL
    participant Sys as System job in system context
    participant Ten as Tenant job in organization context

    Stripe->>API: POST event (raw body and signature header)
    API->>API: Verify the signature on the raw body
    alt Signature invalid
        API-->>Stripe: 400, nothing stored
    else Signature valid
        API->>DB: BEGIN
        API->>DB: Insert the event id (unique constraint, a duplicate inserts nothing)
        API->>DB: Enqueue resolve-event for a new event only
        API->>DB: COMMIT
        API-->>Stripe: 200
    end

    Sys->>DB: Load the event, look up stripe_customers (global tables only)
    alt Customer unknown
        Sys->>DB: Mark the event unresolvable (visible and alertable)
    else Customer known
        Sys->>DB: Record the organization, enqueue process-event with organizationId and event row id
    end

    Ten->>DB: Take the per-subscription advisory lock
    Ten->>Stripe: Fetch the current subscription object
    Stripe-->>Ten: Current state (the latest, whatever the event order)
    Ten->>DB: Upsert the local mirror, scoped by organization_id
    Ten->>DB: One transaction, enqueue side effects once per event id and mark the event processed
    Ten->>DB: Release the lock

    Note over Sys,Ten: Reconciliation, a recurring job in core
    Sys->>DB: Read all stripe_customers (global) and enqueue one reconcile job per organization
    Ten->>Stripe: Fetch the customer's subscriptions
    Ten->>DB: Same locked upsert, log any drift found
```

Checkout and the return page (source: [docs/diagrams/0006-checkout-sequence.mmd](../diagrams/0006-checkout-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor Owner as Owner in browser
    participant API
    participant DB as PostgreSQL
    participant Stripe

    Owner->>API: Start an upgrade for the organization
    API->>API: Authorize the billing permission (ADR 0004)
    API->>DB: Find the stripe_customers row for this organization
    alt No customer yet
        API->>Stripe: Create the customer (idempotency key derived from the organization id)
        API->>DB: Insert the mapping (one customer per organization)
    end
    API->>Stripe: Create a Checkout Session for that customer and the chosen price
    API-->>Owner: Redirect to Stripe Checkout (test mode)

    Owner->>Stripe: Pay
    Stripe-->>Owner: Redirect back with a session id
    Owner->>API: Open the return page with the session id
    API->>API: Authorize the billing permission again
    API->>Stripe: Fetch the Checkout Session by id (the redirect is never trusted)
    API->>DB: Confirm the session's customer maps to THIS organization
    alt Customer does not map to this organization
        API-->>Owner: 403 Forbidden
    else Customer maps to this organization
        API->>DB: Same locked upsert as the webhook path
        API-->>Owner: Pending state until the mirror shows the subscription
    end
    Note over Stripe,DB: The webhook arrives later and repeats the same upsert harmlessly
```

Data shape (source: [docs/diagrams/0006-stripe-er.mmd](../diagrams/0006-stripe-er.mmd)). Column types and lists are placeholders; the real schema is designed in the Stripe step.

```mermaid
erDiagram
    ORGANIZATIONS ||--o| STRIPE_CUSTOMERS : "mapped by"
    ORGANIZATIONS ||--o{ SUBSCRIPTIONS : "owns"
    STRIPE_CUSTOMERS ||..o{ STRIPE_EVENTS : "events resolve through"

    ORGANIZATIONS {
        uuid id PK
        text name
    }
    STRIPE_CUSTOMERS {
        text stripe_customer_id PK "global, identifiers only"
        uuid organization_id FK "UNIQUE, one customer per organization"
        timestamptz created_at
    }
    STRIPE_EVENTS {
        text stripe_event_id PK "global inbox, uniqueness makes duplicates harmless"
        text type
        text stripe_customer_id "used to resolve the organization, no payload stored"
        uuid resolved_organization_id "null until resolved"
        text status "received, resolved, unresolvable, processed or failed"
        timestamptz received_at
        timestamptz processed_at
    }
    SUBSCRIPTIONS {
        uuid id PK "also UNIQUE (organization_id, id)"
        uuid organization_id FK "NOT NULL, tenant-owned"
        text stripe_subscription_id "unique, an external globally unique id"
        text status
        text plan_key "mapped from the Stripe price id in code"
        timestamptz current_period_end
        boolean cancel_at_period_end
        timestamptz synced_at
    }
```

## How I'd explain this in an interview

"Stripe is the authority for billing state and I keep a local mirror of each subscription so limits are fast and don't depend on Stripe being up. A webhook is only a notification. The endpoint verifies the signature on the raw body, inserts the Stripe event id under a unique constraint and enqueues the processing job in the same transaction, then returns 200, so duplicates are harmless and nothing is lost between 'received' and 'queued'. The job re-fetches the current subscription from Stripe and upserts it, so the order events arrive in doesn't matter. Processing per subscription is serialized, so an older read can't overwrite a newer one. Events arrive before I know the organization, so the event table and the customer mapping are global, and the job resolves the organization and then runs in organization context, which keeps the tenant boundary intact. I never trust the checkout success redirect: the server fetches the session from Stripe, checks it belongs to the current organization, and the UI stays pending until the mirror updates. A recurring reconciliation job repairs drift if a webhook is ever lost. The cost is an API call per event and skipping intermediate states, so event-driven emails come from the event while state comes from the fetch. I'd switch to applying payloads if volume made re-fetching too costly or I needed every transition for usage-based billing."

**Περίληψη:** Επιλέξαμε η Stripe να είναι η πηγή αλήθειας και η βάση μας να κρατά αντίγραφο (mirror) που ενημερώνεται από jobs: κάθε webhook είναι μόνο ειδοποίηση, επαληθεύεται η υπογραφή στο raw body, το event id μπαίνει με unique constraint μαζί με το job στο ίδιο transaction, και το job ξαναφέρνει την τρέχουσα κατάσταση από το Stripe και κάνει idempotent upsert, σειριοποιημένο ανά συνδρομή. Ο πίνακας events και η αντιστοίχιση customer → organization είναι global, γιατί το organization δεν είναι γνωστό όταν φτάνει το event. Η ανακατεύθυνση επιτυχίας του checkout δεν εμπιστεύεται ποτέ, ενώ το reconciliation job είναι μέρος του core και η χρήση είναι μόνο σε test mode.

## Amendments

### 2026-10-21: the tenant stage updates only its own `stripe_events` row

- **What changed:** the two-stage description says the tenant job `process-event` marks the event processed in the global `stripe_events` table, with nothing tying that write to the job's own organization. It now does so only through **one narrow data-layer function** that takes the organization context and the event row id, updates the row only where the id matches and its `resolved_organization_id` equals the context organization, and requires exactly one affected row. No other write to `stripe_events` is reachable from the organization context. The first stage, `resolve-event`, runs in the **unscoped context** (global-table allowlist only) defined in the project brief.
- **Caused by:** the consistency review findings C-05 and C-04.
- **The original text above is unchanged.**

### 2026-10-23: the webhook route never lets the signature error reach the log, and the SDK's tolerance is a recency check only (A15)

- **Original rule refined:** rule 1 ("Signature check. The webhook endpoint verifies the Stripe signature on the **raw body**. An invalid request is rejected and nothing is stored.") and the required test "Signature".
- **What changed:** Two additions to rule 1. **(1)** The webhook route **catches the SDK's `StripeSignatureVerificationError` itself and logs a fixed message**, never the error: the error carries the signature header and the whole raw body as own properties (`header`, `payload`), so a route that lets it reach the global error handler writes both into the log, and redaction by key name does not cover those names. The client gets the same generic 400 for every kind of rejection, with nothing in the body about why. **(2)** The SDK's tolerance (300 seconds by default) rejects only timestamps that are too **old**: a timestamp in the future is accepted. A forged future timestamp needs the signing secret, so it does not enable replay by itself, but it is a limit to know and not a second replay defence.
- **Evidence:** decision note N69 and `apps/api/test/spike/webhook-raw-body.test.ts` ("the log contains neither the signature, nor the secret, nor the payload"), on stripe 23.0.0 and Fastify 5.12.7. **Negative control:** the leaking variant put the `v1=` signature and the body into the log while the client saw only a generic 500. With the fixed message, across a valid request and four kinds of rejection, the log holds none of the three, and the four rejections are logged, so the check is not vacuous. A timestamp ten minutes in the future was accepted (shown). Mutations (the error logged; no verification; a one-year tolerance) were each caught. **Limit:** the signatures came from the SDK's own signing helper, not from an event Stripe sent.
- **What the spike showed:** The library's error object carries the secret signature and the whole message, so if it reaches the log it leaks them; the route has to catch it and write one fixed sentence.
- **Caused by:** candidate amendment A15 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**
