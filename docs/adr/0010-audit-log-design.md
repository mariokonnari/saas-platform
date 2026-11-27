# ADR 0010: Audit log design

- **Status:** Accepted
- **Date:** 2026-10-21

## Context

An audit log answers "who did what, to what, and when" inside an organization, and it must be trustworthy: events cannot be quietly changed or dropped, and they must not turn into a store of personal data that can never be erased. This ADR decides how the log is made append-only, what it records and never records, how personal data is kept apart, and how long things are kept.

Constraints from earlier ADRs:

- **ADR 0002:** `membership.removed` is written in the **same transaction** as the removal, with a snapshot of the person's email and role. If the audit write fails, the removal rolls back.
- **ADR 0004:** role changes are audit events; who may read the log is a permission decided in the matrix step.
- **ADR 0006:** a plan change driven by a webhook has no human actor, and this ADR decides how it is audited.
- **ADR 0001:** the audit tables are tenant-owned (non-null `organization_id`), reached only through the scoped layer, and covered by the leak suite.
- **ADR 0007:** the runtime role and the migration role are separate, which makes database-enforced append-only possible.
- **ADR 0005:** the system context cannot read tenant-owned tables.

Everyday analogy: a hotel's guest register. The register is a bound ledger with numbered pages: lines can be added, never erased. Guest names go on sticky notes kept in a separate drawer, so the drawer can be shredded after a year or on request while the ledger stays whole. Tamper-evidence would be the manager signing each day's page.

## Options

### Append-only enforcement

**A1: Application convention only.** No update or delete code paths, covered by tests. Simplest, but it protects against nothing if the application is compromised or issues the wrong SQL.

**A2: Database-enforced, with privileges and triggers.** The runtime role can only `INSERT` and `SELECT`; a trigger blocks `UPDATE`, `DELETE` and `TRUNCATE` even if a grant is added by mistake.
- Pros: stops application-level SQL access and application bugs; fully testable; builds on the ADR 0007 role split.
- Cons: the database owner, a superuser or the hosting provider can still alter rows undetected.

**A3: A2 plus a tamper-evident hash chain.** Each row, or each day's checkpoint, carries a hash of what came before.
- Pros: detects tampering by the database owner.
- Cons: a strict per-organization chain serializes writes; checkpoints need a verification job.

### Personal data

**P1: Inline snapshot with one guarded redaction exception.** **P2: A side table for personal data.** **P3: Crypto-shredding.**

### What is recorded

**S1: Security and admin events only. S2: S1 plus project lifecycle, ids only. S3: Everything, including reads.**

## Decision

**A2, P2 and S2.**

- **Recommendation at the time:** A2, P2, S2.
- **Strongest argument against A2:** it does not stop the database owner, a superuser or the hosting provider from altering rows, and nothing would show it happened; only a hash chain or an external write-once store gives that. A strict per-organization chain would also serialize every auditable write in an organization.
- **Strongest argument against P2:** two tables that must stay consistent. After erasure the UI must show "details expired", and the log is less self-contained. The side table is still a personal-data store that needs care.
- **Strongest argument against S2:** project events add little security value and some noise, and every event type is another schema to maintain.
- **Why we accepted these risks:** the realistic attack is application-level SQL access, which A2 stops and tests prove; A3 is a listed stretch for the owner-tampering case; P2 keeps the log strictly append-only with no exceptions; and S2 gives the in-transaction tests a real target on tenant data.

### Rules: append-only (A2)

1. **Privileges.** The runtime role has `INSERT` and `SELECT` only on the audit tables. No role used by the application has `UPDATE`, `DELETE` or `TRUNCATE` on `audit_logs`.
2. **Trigger.** A trigger blocks `UPDATE`, `DELETE` and `TRUNCATE` on the audit log **even if a grant is added by mistake**.
3. **In the caller's transaction.** The audit row is written in the same transaction as the change, and **the caller rolls back if the audit write fails** (ADR 0002). A change that cannot be audited does not happen.
4. **Actor types.** An actor type distinguishes **users** from **system actors** (for example Stripe webhook processing, system jobs), per ADR 0006. A system actor carries a label such as `stripe-webhook`.
5. **Tenant-owned.** The audit tables are tenant-owned and covered by the ADR 0001 leak suite.
6. **Retention never uses `DELETE`.** See the retention section.

### Rules: personal data (P2)

7. **The log holds ids, event types and roles only.** No emails, no display names, no content.
8. **Emails and display names live in `audit_subjects`**, written in the same transaction as the event. The actor and the target are both snapshotted when they are people, so history stays readable until the snapshots expire.
9. **`audit_subjects` has its own retention** and a **narrowly scoped erasure path that deletes subject rows only**, and that path is tested.
10. **The UI shows "details expired"** where a subject row is gone.
11. **IP address and user agent are not recorded in the core scope.** Adding them would go in the side table with a retention rule.
12. **This is a design for discussing erasure requests. It is not legal advice and not a compliance claim.**

### Rules: what is recorded (S2)

13. **Taxonomy: `entity.action`.** The initial event set covers membership, role, invite, organization settings, plan change, and project created, renamed and deleted. Proposed names, finalized in the audit foundation step: `membership.added`, `membership.removed`, `role.changed`, `invite.created`, `invite.revoked`, `invite.accepted`, `organization.settings_changed`, `plan.changed`, `project.created`, `project.renamed`, `project.deleted`.
14. **Zod schemas in `packages/shared`, strict.** Each action has a schema for its metadata; unknown keys are rejected. Project events carry **ids only**; a rename records the project id, not the names. Settings events record which settings changed, not their values.
15. **Never recorded:** content, secrets, tokens (session, invite, reset; raw or hashed), passwords or hashes, Stripe keys or webhook secrets, card data, full request or response bodies, raw Stripe payloads (ADR 0006), email contents.
16. **Events with no human actor use the system actor type.**
17. **Authentication events** (such as failed logins) are outside this log because they have no organization. A separate security log is a possible stretch item.
18. **The query endpoint is permission-gated, organization-scoped and paginated.**

### Retention (decided in this ADR)

The audit log is never trimmed by `DELETE`. The mechanism is **time partitioning**:

- **Monthly range partitions on `occurred_at`** for `audit_logs` and `audit_subjects`.
- **Partitions are created several months ahead during deploy migrations**, and the maintenance command (run by the pipeline or a scheduler, outside request and worker code) keeps creating them ahead and **drops** partitions older than the retention period. Dropping a partition is table-level DDL under the table owner (the migration role). It touches no rows through the application and issues no `DELETE`.
- **Retention periods are configurable demo defaults, not a legal claim:** **24 months** for `audit_logs` and **12 months** for `audit_subjects`, so personal details expire earlier than the facts. Legal retention duties are out of scope.
- Because partitions are global by time, **retention is one period for all organizations.** Per-organization or per-plan retention is not possible with this mechanism, and is named as a limit.
- **Headroom check that alerts:** the maintenance command reports how many future partitions exist and **alerts** when too few remain.
- **A DEFAULT partition is a safety net** on both tables, so an audit insert never fails for lack of a partition (which, under rule 3, would fail the business change too). **A row landing in a DEFAULT partition is an alarm**: it means the headroom check failed or was ignored. This behavior is verified in the first sub-step of the audit foundation (assumption 33).
- **Resolving a DEFAULT-partition alarm uses no `DELETE`:** detach the default partition, create the missing partition, `INSERT ... SELECT` the detached rows back through the parent, and drop the detached table. It is a reviewed, exceptional maintenance act by the table owner.
- **Verification before building:** the partitioned-table behavior (composite foreign keys that include the partition key, triggers on partitions, the TRUNCATE guard, the DEFAULT partition) is checked in the first sub-step of the audit foundation with throwaway SQL against the real test PostgreSQL. **If it fails, the fallback is written in this ADR before anything is built.**

### Erasure path (accepted)

- A **maintenance command** runs under a dedicated, narrowly granted **erasure role** with `SELECT` and `DELETE` on `audit_subjects` only. It is **never an API route and never an application job.** Database privileges, not code, enforce its limits.
- It deletes the subject rows for **one person in one organization** per invocation, so each deleting statement stays scoped to an organization (ADR 0001, rule 5).
- It never touches `audit_logs`, and it returns the number of rows deleted.
- Finding every organization that holds a person's subject rows needs a lookup across organizations. This is **accepted as a narrow exception to ADR 0001, recorded here and not by editing ADR 0001**: a read-only `SELECT` on `audit_subjects` run by the maintenance command under the erasure role, reviewed SQL, with tests. It is listed in the brief's exceptions register, and the ADR index marks ADR 0001 as "amended by 0010 (erasure lookup)".

### Roles and privileges

| Role | `audit_logs` | `audit_subjects` |
|---|---|---|
| Runtime (API and worker) | `INSERT`, `SELECT` | `INSERT`, `SELECT` |
| Migration (table owner), via the maintenance command | partition create and drop (DDL only) | partition create and drop (DDL only) |
| Erasure (confirmed) | none | `SELECT`, `DELETE`; no privilege on any other table |
| Anyone | no `UPDATE`, `DELETE` or `TRUNCATE`, and the trigger blocks them even if granted | no `UPDATE` |

### When A1 or A3 would be the right call instead

- **A1 (convention only):** a throwaway prototype, or a non-security log where integrity does not matter.
- **A3 (hash chain):** tamper-evidence against the database owner or hosting provider is a requirement (regulated customers, contractual audit integrity), or an external write-once store is available. What A3 adds is **detection** of alteration by someone with owner-level access; A2 cannot show it happened. Cost of adding it later: a hash column and a verification job, with checkpoints preferred over a strict chain to avoid serializing writes. It is a listed **stretch item**.

### When P1, P3, S1 or S3 would be the right call instead

- **P1 (inline with one redaction exception):** one narrowly guarded `UPDATE` is acceptable and simplicity matters more than a strictly append-only log. **P3 (crypto-shredding):** erasure must work without deleting any row, and key management is affordable.
- **S1 (security and admin only):** a leaner scope is enough, with fewer event schemas to maintain. **S3 (everything including reads):** a compliance regime asks for access logging. That is an access log, with far more volume and personal data to protect.

### Confirmed defaults

- **Event shape:** an ordered id, `occurred_at` from the database clock, `organization_id`, `action`, `actor_type`, `actor_user_id` (no foreign key), `actor_label`, `actor_role` at the time, `target_type`, `target_id`, strict `metadata`, and a request correlation id.
- **Compile-time guard:** data-layer mutation functions for audited resources require an audit-event argument, so omitting one is a type error. Tests also assert the event exists for each auditable operation.
- **Reading the log:** an `audit:read` permission for **admins and owners only**, added to the ADR 0004 permission matrix at the authorization foundation step (ADR 0004 itself is not edited, since the matrix is data approved in that step); keyset pagination; filters by action, actor and time; and no free-text search over personal data. Exports are not in core.
- **Out of core scope:** user-level security events and hash checkpoints (both listed as stretch items in the brief).

Still proposed, not yet confirmed: **organization deletion is out of core scope.**

## Consequences

**Easier**
- The log's integrity does not depend on application discipline; the database refuses changes.
- Personal data is kept in one small, erasable place, so retention and erasure do not touch the log.
- Retention is a cheap metadata operation (dropping a partition), not a large delete.

**Harder**
- Every auditable write pays for two or three extra inserts in its transaction, and an audit failure fails the change by design.
- Partitioning adds a maintenance command, partition headroom monitoring, and constraints that must include the partition key.
- Reading history needs two tables and a "details expired" state in the UI.

**Known gaps (named, not hidden)**
- **The database owner, a superuser or the hosting provider can still alter rows undetected.** A3 would detect it.
- **Rows in the DEFAULT partition are an alarm, and cleaning them up is an exceptional act.** The safety net keeps audit writes from failing, but it must be watched. All of the partition behavior is unverified until the first audit-foundation sub-step (assumption 33).
- **Retention is one period for everyone**, not per plan or per organization.
- **A foreign key to a partitioned table** must include the partition key, so `audit_subjects` carries `occurred_at` and the composite foreign key is `(organization_id, audit_log_id, occurred_at)`. This is unverified and tracked in the brief.
- **The TRUNCATE guard on partitions** depends on how triggers behave on partitioned tables, which is unverified; privileges are the primary guard.
- **Keyset pagination can miss rows that commit late (accepted gap).** Transactions commit out of id order, so a late-committing row with a lower id can be missed on a page. A refresh shows it; this is fine for viewing, and exports are not in core.
- **Authentication events are not audited**, and neither are reads.
- **Cross-organization maintenance beyond erasure** (for example expired-invitation cleanup) is decided in the orgs-and-invites phase, with a new ADR (candidate 0011) created then. The audit foundation step does not depend on it.
- **Retention periods** are configurable demo defaults, not a legal claim.

**Required tests** (`CLAUDE.md` rule 6 and ADR 0008)
- **Grants:** as the runtime role, `UPDATE`, `DELETE` and `TRUNCATE` on `audit_logs` fail with privilege errors, and so does `UPDATE` on `audit_subjects`.
- **Trigger:** with the privileges deliberately granted in a throwaway database, the trigger still blocks `UPDATE`, `DELETE` and `TRUNCATE` on the log.
- **Rollback on audit failure:** a forced audit insert failure rolls back the business change, parameterized over every auditable operation.
- **Every auditable operation writes the right event** (action, actor type, actor, target), table-driven over the taxonomy; omitting the audit argument is a compile error (type test).
- **Actor types:** a user action records `user` with the actor id; a webhook-driven plan change and a system job record `system` with their label.
- **Leak suite (ADR 0001):** organization A cannot read organization B's events through the query endpoint, by cursor, filter or guessed id; a subject row cannot reference another organization's event (composite foreign key).
- **Permissions:** a member or viewer gets 403 on the audit query endpoint; an admin and an owner can read; results are organization-scoped.
- **Never recorded:** each event schema is strict; a fixture event with a token, a password or free text fails validation.
- **Personal data:** subject rows are written in the same transaction as the event and roll back with it; the erasure command deletes only that organization's subject rows for that person, leaves every `audit_logs` row unchanged, and does nothing for a different organization; the API marks expired details.
- **Retention:** the maintenance command creates upcoming partitions several months ahead and drops only expired ones, never issues a `DELETE` on the log, and alerts when headroom is too low.
- **DEFAULT partition:** an audit insert with no matching partition succeeds (it lands in the DEFAULT partition) and raises the alarm; the DEFAULT-partition resolution procedure uses no `DELETE`.
- **Partition behavior (first audit-foundation sub-step):** throwaway SQL against the real test PostgreSQL shows the composite foreign key including the partition key, the trigger on partitions and the TRUNCATE guard working as assumed.
- **Erasure role isolation:** the erasure role can read and delete `audit_subjects` rows, and cannot read or write any other table (including `audit_logs`), proven by attempting each as that role.
- **Erasure lookup:** the cross-organization lookup is read-only, runs only as the maintenance command under the erasure role, and no API route or job can invoke it.
- **Schema:** the audit tables have no IP address or user agent column; the ADR 0001 classification test knows both tables are tenant-owned.
- **Pagination:** keyset pagination returns each committed event exactly once across pages in a stable order.

## Diagram

Decision flow (source: [docs/diagrams/0010-audit-decision.mmd](../diagrams/0010-audit-decision.mmd)):

```mermaid
flowchart TD
    Q{"How is the audit log<br/>designed?"}
    Q --> A["Append-only enforcement"]
    Q --> P["Personal data"]
    Q --> S["What is recorded"]

    A --> AA["A2. Database-enforced:<br/>privileges + triggers"]
    A --> AO["A1. Convention only<br/>A3. A2 + hash chain"]
    P --> PA["P2. Side table audit_subjects"]
    P --> PO["P1. Inline with a redaction exception<br/>P3. Crypto-shredding"]
    S --> SA["S2. Security and admin events<br/>+ project lifecycle, ids only"]
    S --> SO["S1. Security and admin events only<br/>S3. Everything including reads"]

    AA ==>|"chosen (ADR 0010)"| RA["Runtime role: INSERT and SELECT only<br/>trigger blocks UPDATE, DELETE, TRUNCATE<br/>written in the caller's transaction, rollback on failure<br/>retention by dropping partitions, never DELETE"]
    PA ==>|"chosen"| RP["The log holds ids, types and roles only<br/>emails and display names in audit_subjects<br/>own retention and a narrow erasure path"]
    SA ==>|"chosen"| RS["entity.action taxonomy with Zod schemas<br/>no content, secrets, tokens or payloads"]

    AO -.->|"revisit if"| TA["A1: throwaway prototype<br/>A3: tamper-evidence against the database owner is required"]
    PO -.->|"revisit if"| TP["P1: one guarded exception is acceptable<br/>P3: erasure without any deletion is required"]
    SO -.->|"revisit if"| TS["S1: a leaner scope is enough<br/>S3: a compliance regime asks for access logging"]

    classDef chosen stroke-width:3px
    class AA,PA,SA chosen
```

Data shape (source: [docs/diagrams/0010-audit-er.mmd](../diagrams/0010-audit-er.mmd)). Both audit tables are monthly range partitioned on `occurred_at`. Column types are placeholders; the real schema is designed in the audit foundation step.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ AUDIT_LOGS : "owns"
    AUDIT_LOGS ||--o{ AUDIT_SUBJECTS : "has personal details in"

    ORGANIZATIONS {
        uuid id PK
        text name
    }
    AUDIT_LOGS {
        bigint id PK "ordered, part of the key with occurred_at"
        timestamptz occurred_at PK "database clock, monthly range partition key"
        uuid organization_id FK "NOT NULL, tenant-owned"
        text action "entity.action, for example membership.removed"
        text actor_type "user or system"
        uuid actor_user_id "null for system, no foreign key"
        text actor_label "for a system actor, for example stripe-webhook"
        text actor_role "role at the time, no personal data"
        text target_type
        uuid target_id
        jsonb metadata "strict per-action schema, ids and roles only"
        text correlation_id
    }
    AUDIT_SUBJECTS {
        bigint audit_log_id FK "composite FK with organization_id and occurred_at"
        timestamptz occurred_at FK "monthly range partition key"
        uuid organization_id FK "NOT NULL, tenant-owned"
        text subject_kind "actor or target"
        uuid subject_user_id
        text email "personal data, erasable"
        text display_name "personal data, erasable"
    }
```

An audited operation, with a user actor and a system actor (source: [docs/diagrams/0010-audited-operation-sequence.mmd](../diagrams/0010-audited-operation-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Browser
    participant API
    participant Job as Stripe processing job
    participant DB as PostgreSQL

    Note over API,DB: All writes run as the runtime role, INSERT and SELECT only on the audit tables
    Admin->>API: Remove a member (ADR 0002)
    API->>API: Authorize the permission (ADR 0004)
    API->>DB: BEGIN
    API->>DB: Delete the membership, scoped by organization_id
    API->>DB: Insert the audit_logs row (actor type user, ids and roles only)
    API->>DB: Insert audit_subjects rows (actor and target email and display name)
    alt Any statement fails, including an audit insert
        API->>DB: ROLLBACK, the removal does not happen
        API-->>Admin: Error
    else All statements succeed
        API->>DB: COMMIT
        API-->>Admin: 204 No Content
    end

    Note over Job,DB: An event with no human actor (ADR 0006)
    Job->>DB: BEGIN in organization context
    Job->>DB: Upsert the subscription mirror
    Job->>DB: Insert the audit_logs row (actor type system, label stripe-webhook, plan.changed with plan keys only)
    Job->>DB: COMMIT, or ROLLBACK if the audit insert fails
```

Retention and erasure (source: [docs/diagrams/0010-retention-erasure-sequence.mmd](../diagrams/0010-retention-erasure-sequence.mmd)). The erasure role and the narrow lookup exception are accepted.

```mermaid
sequenceDiagram
    autonumber
    participant Ops as Maintenance command from the pipeline or a scheduler
    participant Own as Migration role, the table owner
    participant Er as Erasure role
    participant DB as PostgreSQL

    Note over Ops,DB: Retention, never by DELETE on the log
    Ops->>Own: Run partition maintenance
    Own->>DB: Create monthly partitions several months ahead (also done in deploy migrations)
    Own->>DB: Drop partitions older than the retention period
    Own-->>Ops: Report headroom, alert if too few future partitions exist or the DEFAULT partition holds any row
    Note over DB: A DEFAULT partition catches rows with no matching partition, so an audit insert never fails

    Note over Ops,DB: Erasure request for one person, a maintenance command and never an API route or job
    Ops->>Er: Run erasure for the person
    Er->>DB: Look up which organizations hold subject rows for the person (the narrow ADR 0001 exception)
    Er->>DB: Delete audit_subjects rows for one organization and the person, repeated per organization
    Er-->>Ops: Count of deleted rows, audit_logs rows untouched
    Note over DB: The UI later shows details expired wherever a subject row is gone
```

## How I'd explain this in an interview

"The audit log is append-only enforced by the database, not by convention. The application's role can only insert and read the audit tables, and a trigger blocks update, delete and truncate even if someone grants those by mistake. Every audit row is written in the same transaction as the change it describes, and if the audit write fails the change rolls back, so nothing security-relevant happens without a record. The log itself holds only ids, event types and roles. People's emails and display names go in a separate side table, written in the same transaction, which has its own shorter retention and a narrow erasure path, so I can discuss erasure requests without ever editing the log. I'm clear that it's a design for discussing erasure, not a compliance claim. Retention works by dropping monthly partitions, never by deleting rows. The honest limit is that a database owner or hosting provider could still alter rows undetected; a hash chain with periodic checkpoints would detect that, and I'd add it if tamper-evidence were a requirement. Events with no human actor, like a Stripe webhook changing a plan, are recorded with a system actor type."

**Περίληψη:** Επιλέξαμε append-only που επιβάλλεται από τη βάση: ο runtime ρόλος έχει μόνο INSERT και SELECT, trigger μπλοκάρει UPDATE/DELETE/TRUNCATE, και η εγγραφή γίνεται στο ίδιο transaction με την αλλαγή, με rollback αν αποτύχει. Το log κρατά μόνο ids, τύπους γεγονότων και ρόλους, ενώ τα email και τα ονόματα μπαίνουν σε ξεχωριστό πίνακα audit_subjects με δική του διατήρηση και στοχευμένη διαδρομή διαγραφής. Η διατήρηση γίνεται με drop μηνιαίων partitions, ποτέ με DELETE. Κίνδυνος: ο ιδιοκτήτης της βάσης ή ο πάροχος μπορεί ακόμη να αλλοιώσει εγγραφές χωρίς ένδειξη, κάτι που θα ανιχνευόταν με hash chain (stretch). Δεν είναι νομική συμβουλή ούτε δήλωση συμμόρφωσης.

## Amendments

### 2026-10-21: the cross-organization maintenance ADR is candidate 0012

- **What changed:** "Known gaps" refers to a new ADR "(candidate 0011)" for cross-organization maintenance beyond erasure. ADR 0011 is now "Active organization selection", so that candidate is renumbered **0012**. Its content and timing (decided in the orgs-and-invites phase, created when the first such job is needed) are unchanged.
- **Caused by:** ADR 0011.
- **The original text above is unchanged.**

### 2026-10-21: the erasure path is a design for discussing erasure, not full erasure

- **What changed:** this ADR's erasure path deletes `audit_subjects` rows only. Stated plainly, it does **not** deliver full erasure of a person's data:
  - **Account deletion is out of scope** (ADR 0002). A person's `users` row, sessions and memberships remain after their audit subject rows are erased.
  - **Invitee emails have no user id to match on.** `audit_subjects` snapshots an invitee's email before any `users` row exists, and the erasure command identifies a person by user id, so those rows may not be found.
  - **Session device information is not covered.** `sessions.device_info` (ADR 0003) may hold a user agent or an IP address, and the erasure path does not touch it.
- **What this means:** the design supports a conversation about erasure requests. It is not full erasure, not legal advice and not a compliance claim. "Full account deletion and personal-data erasure" is on the optional stretch list in the project brief.
- **Caused by:** the consistency review finding C-10.
- **The original text above is unchanged.**

### 2026-10-23: the partitioned audit tables are hand-written SQL migrations, outside the generated diff (A1)

- **Original rule refined:** "Retention": "Monthly range partitions on `occurred_at` for `audit_logs` and `audit_subjects`" and "Partitions are created several months ahead during deploy migrations".
- **What changed:** `drizzle-kit` cannot express `PARTITION BY` (documented: open requests #2854 and #6235). The partitioned parents, their partitions, the DEFAULT partitions and the append-only triggers are therefore written as **hand-written SQL migrations** (`drizzle-kit generate --custom`), are **not described in `schema.ts`**, and are **left out of the generated diff**. The partitions that the maintenance command creates later are DDL outside the migration history and are likewise invisible to `generate`. Drift on these tables is seen by the catalog comparison of the migration check, not by `generate` (the two-prong check is the amendment of the same date to ADR 0007). `drizzle-kit push`, `pull` and `studio` are never run against a database that holds them. **This entry does not touch** the retention periods, the DEFAULT partition, how a partition is dropped or detached, or locking: those wait for the audit foundation's first sub-step (checklist S11, assumption 33), and candidate amendments A7 and A8 stay unapplied until then.
- **Evidence:** decision note N55 and `packages/db/test/migrations.test.ts` ("a hand-written PARTITION BY table survives drizzle-kit"): a second `generate` after the hand-written table says "No schema changes". **Negative control:** `push` without a `tablesFilter` dropped the partitions of the stand-in table and the row in them. **Limit:** the evidence is a stand-in partitioned table (`packages/db/spike/drizzle/0001_partitioned_stand_in.sql`), not `audit_logs` or `audit_subjects`.
- **What the spike showed:** The migration tool cannot describe partitioned tables and would delete their partitions if asked to sync, so we write the audit tables by hand and keep the tool away from them.
- **Caused by:** candidate amendment A1 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-11-02: the evidence for A1 was deleted with the spike and moves to S11 (evidence relocation)

- The evidence cited in the amendment of 2026-10-23 (`packages/db/test/migrations.test.ts`, "a hand-written PARTITION BY table survives drizzle-kit", and its stand-in table) was deleted with the database spike in data-foundation sub-step 4, so the claim has no running test until the first sub-step of the audit foundation (S11) re-proves it on the real audit tables; where to read the deleted test is in the Evidence relocation table of the project brief (note N134) (`main` at `91122cd` still has every deleted file (`git show 91122cd:<path>`)); the original text above is unchanged.

### 2026-11-13: the audit foundation's decisions, before any code (notes N255 to N258)

- **Original rules refined:** "Roles and privileges" (the erasure role's row, and what the runtime role may insert), rule 2 (the trigger), "Confirmed defaults" ("an ordered id"), "Retention" ("Partitions are created several months ahead during deploy migrations"), and rules 4 and 16 (when the writer for system actors is built). The owner's decisions D1 to D10 of the audit foundation plan; each has its strongest argument against in note N257.
- **What changed:**
  1. **A dedicated schema.** Both tables live in schema `audit`, owned by the migration role. The runtime and erasure roles get `USAGE` on it; `public` stays closed to the erasure role (brief note N90). The ADR 0001 classification declares each table of `audit` on its own line, and a schema-wide "infrastructure" declaration is refused for it (note N131 (c)).
  2. **Ids are uuid v4 (`gen_random_uuid()`), not an ordered id.** Brief note N10 allows no PostgreSQL-18-only feature, such as `uuidv7()`, and the data foundation's ids are v4. Reads are ordered by `(occurred_at, id)`, and `occurred_at` is already in the primary key. The late-commit gap of keyset pagination ("Known gaps") is unchanged.
  3. **The runtime role's `INSERT` on `audit_logs` is limited to a column list without `id` and `occurred_at`,** so the event's id and time come only from the database, and a caller cannot backdate an event into a partition about to be dropped. `SELECT` stays (rule 1).
  4. **The triggers.** On `audit_logs`, as rule 2: `UPDATE`, `DELETE` and `TRUNCATE` are refused for every role, the owner included. On `audit_subjects`, `UPDATE` and `TRUNCATE` are refused for every role, and `DELETE` for every role except the erasure role, named in the trigger and compared by a test with the names `ops bootstrap` creates. A statement-level `TRUNCATE` trigger is created on every partition, because statement triggers are not cloned to partitions (assumption 34). The owner can still disable a trigger ("Known gaps"; register row 3).
  5. **Partition maintenance** is the `apps/ops` command `ops audit-partitions`, under the migration role, and `ops migrate` runs its create-ahead part on every deploy. The hand-written migration creates the parents, the DEFAULT partitions, the triggers and the grants, and no dated partition, because dates written into a migration go stale. It is not an application job (the worker's runtime role has no DDL). It is register row 2, not cross-organization maintenance, so the reserved ADR 0012 is not needed. Scheduling it between deploys is a landing row of the hosting step. Defaults: 6 months ahead, an alarm under 3, retention 24 months for `audit_logs` and 12 for `audit_subjects` (unchanged demo defaults).
  6. **Snapshots are read by the writer.** The caller passes ids only; the writer reads the actor's and a target user's email and display name from `users` in the caller's transaction and writes the `audit_subjects` rows itself, so a caller cannot write a forged snapshot.
  7. **Project events are audited in this step:** `projects.create`, `rename` and `remove` take the required audit argument ("Compile-time guard").
  8. **System actors:** the columns and their CHECK constraint are built in this step; the writer for system actors lands with the first tenant job and with the Stripe step (a landing row), because nothing would call it before.
- **Unchanged:** rule 17 (authentication events stay outside this log; the design of a separate security-events table is a landing row of the hardening or polish step, the owner's decision D2), the retention periods, and the erasure rules. **Not decided here, waiting for S11 (the audit foundation's stop 1):** whether an expired partition is dropped or detached and then dropped, the lock handling of candidate amendment A7, and the foreign key between the two partitioned tables (candidate amendment A8). If S11 fails on the foreign key or on the drop, the fallback goes to the owner before it is written here.
- **Diagram:** the tables as planned (a dated snapshot, never edited; the living source is [docs/diagrams/audit-foundation-er.mmd](../diagrams/audit-foundation-er.mmd)):

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ AUDIT_LOGS : "owns, ON DELETE RESTRICT"
    ORGANIZATIONS ||--o{ AUDIT_SUBJECTS : "owns"
    AUDIT_LOGS ||--o{ AUDIT_SUBJECTS : "composite FK (organization_id, id, occurred_at)"

    ORGANIZATIONS {
        uuid id PK "public.organizations, the tenant root"
    }
    AUDIT_LOGS {
        uuid id PK "gen_random_uuid(), v4 (note N10); PK is (id, occurred_at)"
        timestamptz occurred_at PK "now(), partition key; not in the runtime INSERT grant"
        uuid organization_id FK "NOT NULL"
        text action "entity.action, format CHECK; the set is the registry's"
        text actor_type "user or system"
        uuid actor_user_id "user actors only, no foreign key"
        text actor_label "system actors only, short slug"
        text actor_role "one of ROLES, or null for a system actor"
        text target_type "format CHECK"
        uuid target_id "nullable"
        jsonb metadata "an object, at most 2 KB, strict per-action schema"
        uuid correlation_id "the request id or the job id"
    }
    AUDIT_SUBJECTS {
        uuid audit_log_id PK "with subject_kind and occurred_at"
        timestamptz occurred_at FK "equals the event's, through the composite FK"
        uuid organization_id FK "NOT NULL"
        text subject_kind PK "actor or target"
        uuid subject_user_id "null for an invitee; indexed for the erasure lookup"
        text email "personal data, erasable"
        text display_name "personal data, erasable"
    }
```

- **Caused by:** the audit foundation plan, approved by the owner on 2026-11-13 (notes N255 to N258).
- **The original text above is unchanged.**
- **Περίληψη:** οι πίνακες μπαίνουν σε ξεχωριστό schema `audit`· τα ids είναι uuid v4 (η N10 απαγορεύει το `uuidv7()`) και η ταξινόμηση γίνεται με `(occurred_at, id)`· ο runtime ρόλος δεν μπορεί να ορίσει `id` ή `occurred_at`· triggers αρνούνται κάθε αλλαγή, εκτός από το DELETE του ρόλου erasure στα subjects· η συντήρηση των partitions είναι εντολή `ops`, όχι job· τα snapshots τα διαβάζει ο writer από τους `users`. Το drop ή detach και το foreign key περιμένουν το S11.

### 2026-11-13: S11 settles the partition behaviour; retention is detach-then-drop (the owner's option A); A7 applied; A8 raised and settled (notes N259 and N260)

- **Original rule superseded:** "Retention": "the maintenance command ... **drops** partitions older than the retention period. Dropping a partition is table-level DDL under the table owner", and "Resolving a DEFAULT-partition alarm uses no `DELETE`: detach the default partition, create the missing partition, `INSERT ... SELECT` the detached rows back through the parent, and drop the detached table". Both are replaced by the rules below. Still in force: no `DELETE`, the retention periods, the DEFAULT partition as a safety net and an alarm, the headroom check.
- **What changed (the owner's option A, 2026-11-13):**
  1. **The composite foreign key stays.** S11 shows it works between the two partitioned tables: a subject that names another organization or another `occurred_at` than its event is refused (23503); a key without `organization_id` (the control) accepts the other organization's subject.
  2. **Retention, subjects before logs, always.** An `audit_subjects` partition is dropped directly (nothing references it). An `audit_logs` partition is removed by **`DETACH PARTITION` then `DROP TABLE`, in one explicit transaction**. Evidence: a plain `DROP` of an `audit_logs` partition is refused (2BP01, "other objects depend on it") **even when no row references it**, because the foreign key holds one constraint per referenced partition; `DETACH` is refused (23503) while any subject row references the partition, also from a detached subjects table, which keeps its own copy of the key. That refusal is a built-in check: logs retention cannot run ahead of subjects retention. A failure after the `DETACH` and before the `DROP` changes nothing.
  3. **The DEFAULT repair** runs in **one explicit transaction**: copy both DEFAULT partitions into `TEMPORARY ... ON COMMIT DROP` tables (session-private, never a plain table in any schema), detach and drop the subjects DEFAULT partition and then the logs DEFAULT partition, create the missed month partitions and new DEFAULT partitions, and insert the rows back through the parents. No `DELETE`. A failure after its first statement changes nothing and leaves no copy; after a commit no copy exists in any schema. **Finding:** the migration role as `ops bootstrap` creates it has no `TEMPORARY` privilege on the database (refused, 42501), so the repair needs that grant; the S11 test gives it on its clone only, and the decision is the owner's (note N259).
  4. **Candidate amendment A7, applied.** Creating, detaching and dropping a partition wait on any open insert, and DDL on `audit_logs` also waits on an insert into `audit_subjects`, so the order subjects-then-logs is also the lock order. `lock_timeout` is set with **`SET LOCAL` inside the explicit transaction**, never in one query with other statements: a `SET` sent together with a failing statement is rolled back with it, and a command written that way waits forever (it happened in the exploratory probe). A timeout (55P03) changes nothing. `DETACH ... CONCURRENTLY` is refused while a DEFAULT partition exists (55000), so it is not used. A statement-level `TRUNCATE` trigger is not cloned to partitions, so each partition gets its own; an `audit_logs` partition is refused `TRUNCATE` anyway by the foreign key (0A000).
  5. **Candidate amendment A8, raised and settled by option A:** the drop of a referenced partition failed as worded, and the answer is the retention mechanism above, not a change of the key.
  6. **Also shown:** privileges are checked on the parent only. The runtime role cannot read a partition directly (42501), so partitions need no grants; and `TRUNCATE` granted on a parent empties every partition, so the trigger, not a missing grant on a partition, is what refuses it.
- **Evidence:** `packages/db/test/audit-partitioning.test.ts` (S11, 23 tests on a clone of the real template, each result written next to its SQL, each guarantee with a control), and the mutation proofs of note N261.
- **Diagram:** retention and the repair as decided (a dated snapshot; the living source is [docs/diagrams/audit-retention-sequence.mmd](../diagrams/audit-retention-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    participant Ops as ops audit-partitions (migration role)
    participant DB as PostgreSQL

    Note over Ops,DB: Retention: subjects before logs, never DELETE
    Ops->>DB: BEGIN, SET LOCAL lock_timeout
    Ops->>DB: DROP TABLE audit_subjects_YYYYMM (older than 12 months, nothing references it)
    Ops->>DB: COMMIT
    Ops->>DB: BEGIN, SET LOCAL lock_timeout
    Ops->>DB: ALTER TABLE audit_logs DETACH PARTITION audit_logs_YYYYMM (older than 24 months)
    Note right of DB: a plain DROP is refused (2BP01): the foreign key holds one constraint per referenced partition.<br/>DETACH is refused (23503) while any subject row still references it: the built-in check
    Ops->>DB: DROP TABLE audit_logs_YYYYMM
    alt any statement fails, or the lock wait passes lock_timeout (55P03)
        Ops->>DB: ROLLBACK, nothing changed
    else
        Ops->>DB: COMMIT
    end

    Note over Ops,DB: The DEFAULT repair (a row landed in a DEFAULT partition): one transaction, no DELETE
    Ops->>DB: BEGIN, SET LOCAL lock_timeout
    Ops->>DB: CREATE TEMPORARY TABLE ... ON COMMIT DROP AS SELECT * FROM each DEFAULT partition
    Ops->>DB: DETACH and DROP audit_subjects_default, then audit_logs_default
    Ops->>DB: CREATE the missed month partitions and new DEFAULT partitions, with their TRUNCATE triggers
    Ops->>DB: INSERT the rows back through the parents
    Ops->>DB: COMMIT, the temporary copies are dropped with it (or ROLLBACK: nothing changed, no copy left)
```

- **Caused by:** S11, run in the audit foundation's stop 1, and the owner's choice of option A with four conditions (one transaction with a halfway-failure test; temporary copies only; `SET LOCAL lock_timeout` with a timeout test; the 23503 check test), all four tested.
- **The original text above is unchanged.**
- **Περίληψη:** το composite foreign key δουλεύει και μένει. Επειδή όμως ένα partition του audit_logs δεν γίνεται drop όσο υπάρχει το key (2BP01), η διατήρηση γίνεται με DETACH και μετά DROP σε ένα transaction, πάντα πρώτα τα subjects. Το DETACH αρνείται (23503) όσο υπάρχουν subjects που το αναφέρουν, άρα λειτουργεί και ως ενσωματωμένος έλεγχος. Η επισκευή του DEFAULT γίνεται σε ένα transaction με προσωρινά αντίγραφα ON COMMIT DROP, που χρειάζονται TEMPORARY για τον migration ρόλο (απόφαση του owner). Το lock_timeout μπαίνει με SET LOCAL. Το A7 εφαρμόστηκε, το A8 έκλεισε με την επιλογή A.

### 2026-11-13: partition maintenance as built (stop 3); the LOCK order corrected; TEMPORARY for the migration role (notes N267 to N269)

- **Original text refined:** the amendment of 2026-11-13 on S11, item 4 (A7): "DDL on `audit_logs` also waits on an insert into `audit_subjects`, so the order subjects-then-logs is also the lock order", and item 3 ("detach and drop the subjects DEFAULT partition and then the logs DEFAULT partition").
- **What changed:**
  1. **The retention ORDER stays subjects before logs; the LOCK order is logs, then subjects.** The audit writer inserts into `audit_logs` first and `audit_subjects` second. A maintenance transaction that locked `audit_subjects` first could hold it while waiting for `audit_logs`, which a writer half way through an event holds while it waits for `audit_subjects`: a deadlock, which PostgreSQL breaks by aborting one of the two, possibly the writer, and so the business change (rule 3). Shown: locking subjects first deadlocks with such a writer (40P01, a test); the built order makes the run wait holding nothing, the writer finishes, the run then succeeds (a test); and the subjects-first order as a mutation of the real module turns that test red (N268). Every maintenance transaction that changes something takes `LOCK TABLE audit.audit_logs, audit.audit_subjects IN ACCESS EXCLUSIVE MODE` first, under `SET LOCAL lock_timeout`. This item corrects a sentence I wrote in the amendment above; the amendment itself is not edited.
  2. **Two runs at once queue.** Each transaction takes a transaction-level advisory lock after its `SET LOCAL` statements: a second run waits for the first, bounded by the lock timeout, then finds nothing left to do or fails with 55P03 having changed nothing (tests for both).
  3. **The DEFAULT repair drops the subjects DEFAULT partition directly** (nothing references it, as for retention), then detaches and drops the logs one. Its copies live in `TEMPORARY ... ON COMMIT DROP` tables, and `ops bootstrap` now grants `TEMPORARY` on the database to the migration role (the owner's decision after S11's finding; `verifyAccess` checks it for all three roles).
  4. **A month the DEFAULT partition holds rows of is skipped** by the create-ahead (creating it would fail, 23514) and reported; the command exits non-zero until `repair-default` has run.
  5. **The command reports counts, months and SQLSTATEs only**, never a row or a driver message (a 23503 message carries key values).
- **Unchanged:** the retention periods, detach-then-drop for logs, no `DELETE`, the DEFAULT partition as a safety net and an alarm, the headroom alarm under 3 months, six months ahead.
- **Evidence:** `packages/db/test/audit-maintenance.test.ts`, `packages/db/test/schema-drift.test.ts` (the calendar normalised), the mutation proofs of note N268.
- **Diagram:** maintenance as built (a dated snapshot; the living source is [docs/diagrams/audit-retention-sequence.mmd](../diagrams/audit-retention-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    participant Ops as ops audit-partitions (migration role)
    participant DB as PostgreSQL

    Note over Ops,DB: Every transaction starts the same way
    Ops->>DB: BEGIN, SET LOCAL lock_timeout, SET LOCAL TimeZone UTC (each its own statement)
    Ops->>DB: pg_advisory_xact_lock (a second run waits here, up to lock_timeout, then 55P03)

    Note over Ops,DB: 1. Create ahead: the current month and 6 after it
    Ops->>DB: read the partitions, nothing missing: COMMIT, no table lock
    Ops->>DB: LOCK TABLE audit_logs, audit_subjects (the writer's order: no deadlock)
    Ops->>DB: per missing month: CREATE ... PARTITION OF, its own TRUNCATE trigger (skip a month the DEFAULT holds rows of)
    Ops->>DB: COMMIT

    Note over Ops,DB: 2. Subjects older than 12 months
    Ops->>DB: LOCK TABLE audit_logs, audit_subjects, then DROP TABLE audit_subjects_YYYYMM (nothing references it)
    Ops->>DB: COMMIT

    Note over Ops,DB: 3. Logs older than 24 months (only if step 2 did not fail)
    Ops->>DB: LOCK TABLE audit_logs, audit_subjects
    Ops->>DB: ALTER TABLE audit_logs DETACH PARTITION audit_logs_YYYYMM, then DROP TABLE
    alt a subject row still references it (23503), or a lock wait passes lock_timeout (55P03)
        Ops->>DB: ROLLBACK, nothing changed, the stage and its SQLSTATE are reported
    else
        Ops->>DB: COMMIT
    end

    Note over Ops,DB: 4. Report (no lock): headroom on both tables, rows in the DEFAULT partitions, exit 1 under 3 months or on any DEFAULT row

    Note over Ops,DB: repair-default (refuses when the DEFAULT partitions are empty), one transaction, no DELETE
    Ops->>DB: LOCK TABLE audit_logs, audit_subjects
    Ops->>DB: CREATE TEMPORARY TABLE ... ON COMMIT DROP AS SELECT * FROM each DEFAULT partition
    Ops->>DB: DROP audit_subjects_default, DETACH and DROP audit_logs_default
    Ops->>DB: CREATE the rows' months and new DEFAULT partitions, each with its TRUNCATE trigger
    Ops->>DB: INSERT the rows back through the parents, check the counts
    Ops->>DB: COMMIT, the temporary copies go with it (or ROLLBACK: nothing changed, no copy left)
```

- **Caused by:** audit foundation stop 3, and my own check of the lock order of the amendment above against the writer's (CLAUDE.md rule 16 on my own plans).
- **The original text above is unchanged.**
- **Περίληψη:** η σειρά διατήρησης μένει πρώτα τα subjects και μετά τα logs, αλλά η σειρά των locks γίνεται πρώτα audit_logs και μετά audit_subjects, όπως τα παίρνει ο writer, γιατί η αντίθετη σειρά προκαλεί deadlock (δείχτηκε με test)· δύο ταυτόχρονες εκτελέσεις μπαίνουν σε ουρά με advisory lock· η επισκευή του DEFAULT κάνει drop το subjects default απευθείας· ο migration ρόλος παίρνει TEMPORARY από το bootstrap· η εντολή τυπώνει μόνο πλήθη, μήνες και SQLSTATE.

### 2026-11-16: erasure as built (stop 7); what erasure means; the reader says "expired", not "erased" (notes N278 to N280)

- **Original text refined:** rules 9 and 10, "Erasure path", the roles table (the erasure role's row), and the amendment of 2026-10-21 that states the erasure path's limits. Nothing above is edited.
- **What was built:**
  1. **`ops erasure --user <uuid>`** (`apps/ops/src/commands/erasure.ts`) reads only `ERASURE_DATABASE_URL`, refuses a URL whose user is not `saas_erasure` (exit 78) and a missing or malformed id (exit 64), and calls the one module `packages/db/src/audit-erasure.ts` (register row 30), which opens its own client and refuses to run unless `current_user` is `saas_erasure`. The module has no other caller (a scan, and the `@saas/db/ops` import boundary).
  2. **The lookup** of register row 1 is one `SELECT DISTINCT organization_id FROM audit.audit_subjects WHERE subject_user_id = $1`, in a `READ ONLY` transaction. **Each organization found** is then erased in its own transaction, with `SET LOCAL lock_timeout`, by one `DELETE FROM audit.audit_subjects WHERE organization_id = $1 AND subject_user_id = $2`. An organization done is committed; after a failure the command exits 1, says what was already erased, and a second run finishes the rest.
  3. **Counts only:** the output names the rows deleted, the organizations, and the rows per organization in the lookup's order; never an id, an email, a name or a driver message. A second run reports zero (idempotent).
  4. **Locks:** an erasure transaction locks `audit_subjects` and nothing else (the role cannot even name `audit_logs`). A writer recording a new event inserts new rows and neither waits for the other; the maintenance command (`audit_logs`, then `audit_subjects`, `ACCESS EXCLUSIVE`) waits for an open erasure or makes it wait, and since the erasure never asks for `audit_logs` they cannot deadlock. Each order is a test.
- **What erasure means, plainly.** It removes the **personal snapshots** of past events, the email and display name that `audit_subjects` holds for that person, in every organization. It does **not**:
  - change any `audit_logs` row. Every event stays, byte for byte, with the person's **user id**: the log is pseudonymous, not anonymous. While the `users` row exists, whoever can join that id to `users` still knows who it was;
  - delete the account. The `users` row, sessions and memberships stay (account deletion is out of scope, a stretch item; the amendment of 2026-10-21);
  - prevent new snapshots. While the person still has an account, **a later event records a new snapshot**, which a later erasure removes again;
  - find invitee-only snapshots that have no user id (the amendment of 2026-10-21). No invitation exists yet, so there are none today.
- **The marker: "expired", not "erased". No new column and no tombstone.** Where a subject row is gone, the reader says `"expired"`, whether retention dropped it or erasure deleted it (ADR 0010 rule 10).
  - *Why:* (a) erasure leaves no trace by design. A distinct "erased" needs a record that an erasure happened: a tombstone row (the erasure role holds no `INSERT`, the subjects CHECK requires an email or a name, and the trigger forbids `UPDATE`) or a ledger table. Either is a new store of data about a person. (b) Showing an organization's admins "erased" tells them this person made an erasure request, which is itself information about the person.
  - *Strongest argument against:* on a recent event, "expired" is misleading. An auditor cannot tell a deliberate erasure from data lost to a bug or a mistaken retention run, and the word suggests time passed when it did not.
  - *Considered and rejected:* inferring "erased" when a subject is missing from an event younger than the subjects' retention. That needs no column, but it couples the reader to a configurable policy and stays ambiguous for older events.
  - Choosing "erased" instead is a new decision: it needs a tombstone or a ledger.
- **Evidence:** `packages/db/test/audit-erasure.test.ts`, `apps/ops/test/erasure.test.ts`, `tools/test/audit-erasure-callers.test.ts`, and the mutation proofs of note N279.
- **Diagram:** erasure as built (a dated snapshot; the living source is [docs/diagrams/audit-erasure-sequence.mmd](../diagrams/audit-erasure-sequence.mmd)):

```mermaid
sequenceDiagram
    %% Audit foundation stop 7: ops erasure as built (notes N278 to N280; ADR 0010 amendment of 2026-11-16).
    %% Source of the diagram embedded in docs/project-brief.md and, as a dated snapshot, in that amendment.
    autonumber
    actor Op as Operator
    participant Cmd as ops erasure (only ERASURE_DATABASE_URL)
    participant Er as audit-erasure.ts, its own client as saas_erasure
    participant DB as PostgreSQL

    Op->>Cmd: ops erasure --user <uuid>
    Cmd->>Cmd: a uuid, the URL's user is saas_erasure, else exit 64 or 78 and nothing changed
    Cmd->>Er: eraseAuditSubjects({ connectionString, userId })
    Er->>DB: SELECT current_user (must be saas_erasure)
    Er->>DB: BEGIN READ ONLY, SELECT DISTINCT organization_id FROM audit_subjects WHERE subject_user_id = $1, COMMIT
    Note over Er,DB: register row 1: the one read across organizations, read-only, audit_subjects only
    loop each organization found, its own transaction
        Er->>DB: BEGIN, SET LOCAL lock_timeout
        Er->>DB: DELETE FROM audit_subjects WHERE organization_id = $1 AND subject_user_id = $2
        Note right of DB: the subjects trigger lets only saas_erasure delete (D7)<br/>locks audit_subjects only: a writer never waits, maintenance waits or makes it wait, no deadlock
        Er->>DB: COMMIT
    end
    Er-->>Cmd: counts: organizations, rows per organization, total
    Cmd-->>Op: counts only, never an id, an email or a name, exit 0 (a second run reports 0)
    Note over Op,DB: unchanged: every audit_logs row with the person's user id, the users row, sessions and memberships.<br/>The reader shows "expired" where the snapshot was. A later event of the person records a new snapshot.
```

- **Caused by:** audit foundation stop 7, the owner's instruction of 2026-11-16 (that erasure be said plainly, and that a reader marker be decided).
- **The original text above is unchanged.**
- **Περίληψη:** η εντολή `ops erasure --user <uuid>` τρέχει μόνο ως ρόλος erasure. Βρίσκει, μόνο με ανάγνωση, τους οργανισμούς που κρατούν snapshots του προσώπου και τα σβήνει έναν οργανισμό τη φορά. Τυπώνει μόνο πλήθη, και μια δεύτερη εκτέλεση βγάζει μηδέν. Το erasure σβήνει τα email και τα ονόματα των παλιών events. Κάθε γραμμή του audit_logs μένει όπως ήταν, με το user id του προσώπου (ψευδωνυμία, όχι ανωνυμία). Ο λογαριασμός μένει, και ένα νέο event γράφει νέο snapshot. Ο reader δείχνει "expired" και όχι "erased": το "erased" θα χρειαζόταν tombstone ή ledger και θα αποκάλυπτε ότι το πρόσωπο ζήτησε διαγραφή.

### 2026-11-23: the writer checks that the target belongs to the organization (ADR 0014 D7; orgs-and-invites stop 2)

- **What changed:** `scope.audit.record` (rule 5 of `src/repositories/audit.ts`) now refuses a target that is not in the context's organization. The landing row of note N271 ("`scope.audit.record` does not check that a target id belongs to the organization") is closed.
  - **The check, by target kind:**
    - a `user` target must have a membership in the organization;
    - an `invitation` or a `project` target must be a row of it;
    - an `organization` target is the context's own organization, as before.
  - **Where it runs:** inside the writer's one statement. The event `INSERT` became `INSERT ... SELECT ... WHERE (the check)`, so a missing target writes nothing at all, neither event nor subjects, and the call fails with `TARGET_NOT_FOUND`.
  - **What a caller cannot learn from it:** an id of another organization behaves exactly like an id of nothing. The check reads no column of the target and takes no lock.
- **What it asks of every caller:** an `INSERT` or `UPDATE` first, then `record`; `record` first, then a `DELETE`. The one deleting caller today, `projects.remove`, now locks its row (`SELECT ... FOR UPDATE`), records, then deletes.
  - The locks are taken in the same order as before the reorder: the project row, then `audit_logs` and `audit_subjects`.
  - A forced interleaving shows two removes of one project giving one `true`, one `false`, one event and no error (`test/projects-remove-order.test.ts`).
- **Tests:**
  - `[audit.record-target]` in the leak suite, as all four roles of organization A: B's project, B's member, B's invitation and a random id are each refused with `TARGET_NOT_FOUND`, and neither organization's events nor the invitations change. The control accepts the same three kinds of target in A.
  - The tests that used to record events about made-up ids now name real projects, seeded as the table owner so their event counts are unchanged.
  - Each branch of the check, and its organization filter, is broken on purpose and turns these tests red (brief note N337).
- **Strongest argument against (from ADR 0014 D7):** the writer is now coupled to three tenant tables, and the order binds every caller.
- **Stated limit:** the check sees the target as it is when the statement runs. A target deleted by another transaction after the check but before this one commits leaves an event about a row that is gone. The organization lock of stop 3 orders the membership and invitation paths, and `projects.remove` holds its row lock.
- **Diagram** (source: [docs/diagrams/0010-record-target-check.mmd](../diagrams/0010-record-target-check.mmd)):

```mermaid
%% ADR 0010 amendment of 2026-11-23: scope.audit.record checks the target inside its one statement (ADR 0014 D7, orgs-and-invites stop 2).
%% Source of the diagram embedded in docs/adr/0010-audit-log-design.md. Keep the copies in sync.
flowchart TD
    I(["record(input, request) with a VerifiedContext"]) --> S{"Shape, action, metadata,<br/>correlation id and target id valid?"}
    S -->|no| X1["INVALID_INPUT before any statement"]
    S -->|yes| K{"The event's target kind"}
    K -->|organization| O["the target IS the context's organization<br/>(no id from the input)"]
    K -->|user| U["EXISTS a membership of this organization<br/>with user_id = target"]
    K -->|invitation| V["EXISTS an invitation of this organization<br/>with id = target"]
    K -->|project| P["EXISTS a project of this organization<br/>with id = target"]
    O --> W["ONE statement: INSERT event SELECT ... WHERE (the check),<br/>then the subjects from the event's RETURNING"]
    U --> W
    V --> W
    P --> W
    W --> R{"An event row came back?"}
    R -->|yes| OK["The event and its subjects, in the caller's transaction"]
    R -->|no| X2["TARGET_NOT_FOUND: nothing at all was written<br/>(an id of organization B is the same as an id of nothing)"]
    OK -.-> ORD["Callers keep one order: an INSERT or UPDATE, then record;<br/>record, then a DELETE (projects.remove: lock the row, record, delete)"]
    classDef deny fill:#fde2e2,stroke:#c9141e,color:#1d1d1f
    class X1,X2 deny
```

- **Caused by:** ADR 0014 D7 and the instruction for stop 2 (brief notes N335 and N336).
- **Περίληψη:** ο writer του audit ελέγχει πλέον, μέσα στο ίδιο statement, ότι ο στόχος ενός event ανήκει στον οργανισμό του context. Αν δεν ανήκει, δεν γράφεται τίποτε και η κλήση αποτυγχάνει με `TARGET_NOT_FOUND`. Κάθε caller καταγράφει μετά από INSERT και πριν από DELETE. Γι' αυτό το `projects.remove` κλειδώνει τη γραμμή, καταγράφει και μετά διαγράφει.

**The original text above is unchanged.**

### 2026-11-23: the invitee's snapshot (orgs-and-invites stop 4a; ADR 0014 D8)

- **What changed in the writer:** for an event whose target is an `invitation`, the same one statement also writes a `target` subject row. Its address is copied from the invitation row of the event's organization; it has no user id and no name. A caller cannot supply or forge it, and the event is refused (`TARGET_NOT_FOUND`) when the invitation is not a row of the context's organization (D7, unchanged).
- **Why no schema change:** `audit_subjects` already allows a null `subject_user_id` and a null `display_name` when an address is present (migration 0005).
- **The read:** `scope.audit.list` now expects a snapshot for an invitation target as for a user target. It shows `{ email, displayName: null }`, or `"expired"` when the row is gone (retention or erasure).
- **Not in this stop:** erasure of an invitee's snapshot by address (`ops erasure --email-stdin`, D8) is stop 4b; until then such a row is removed only by retention.
- **Tests:** `invitations.test.ts` (the snapshot of `invite.created` and of `invite.revoked`, which outlives the deleted row; the read and its "expired"); `leak/audit.test.ts` (`[audit.record-target]`, unchanged).
- **Caused by:** ADR 0014 D8 and the instruction for stop 4a (brief note N348).
- **Περίληψη:** όταν ο στόχος ενός event είναι πρόσκληση, ο writer αντιγράφει τη διεύθυνση του προσκεκλημένου από τη γραμμή της πρόσκλησης, χωρίς id χρήστη και χωρίς όνομα. Η διαγραφή κατά διεύθυνση έρχεται στο stop 4b.

**The original text above is unchanged.**

### 2026-11-24: erasure of an invitee's snapshots by address (orgs-and-invites stop 4b; ADR 0014 D8)

- **What was built:** `eraseInviteeSnapshots` in `packages/db/src/audit-erasure.ts` and `ops erasure --email-stdin`. An invitee who never had an account has snapshots with no user id and the address the writer copied from the invitation row.
- **How it runs:** the same module and rules as erasure by user id:
  - the erasure role only;
  - a read-only lookup (`lower(email) = lower($1) AND subject_user_id IS NULL`, the second lookup of register row 1);
  - one `DELETE` per organization, each in its own transaction, with the address bound as a parameter;
  - counts only in the result.
- **What it never touches:** a row that names a user. That person is erased by user id.
- **Where the address comes from:** standard input (its first line, trimmed, at most 1024 characters), never the command line, so it is in no shell history and no process list. An address given as an argument is refused (64) before standard input is read.
- **Stated limit:** `audit_subjects` has no index on `lower(email)`, so the lookup scans every partition of the table. This is acceptable for a rare operator command, and measured nowhere.
- **Tests:** `invitee-erasure.test.ts` (two organizations erased, another address's rows and user-linked rows kept, one `DELETE` per organization, no address in a statement; the real command with standard input, a second run reporting 0, the address on the command line refused); `apps/ops/test/erasure.test.ts`.
- **Caused by:** ADR 0014 D8 and the instruction for stop 4b (brief note N356).
- **Περίληψη:** τα snapshots ενός προσκεκλημένου χωρίς λογαριασμό διαγράφονται κατά διεύθυνση, έναν οργανισμό τη φορά, με τη διεύθυνση από το standard input και ποτέ από τη γραμμή εντολών.

**The original text above is unchanged.**
