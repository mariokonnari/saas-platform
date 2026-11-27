# ADR 0002: User, organization and membership data model

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

ADR 0001 chose a shared schema with `organization_id` on tenant-owned tables. This ADR decides how people relate to organizations: can one person belong to several organizations, where does their role live, and what happens to the relationship when they leave.

This choice sits underneath login, password reset, invites, RBAC, the audit log and every "who can see what" question, so it is expensive to change later.

Constraints:

- PostgreSQL (ADR 0001).
- Every table is classified tenant-owned or global (ADR 0001, rule 6).
- `CLAUDE.md` rules 5 and 6: tenant queries are scoped, security behavior is tested.

Everyday analogy: a gym chain. You have one membership card (your identity) and can hold memberships at several gyms. Each gym decides your access level there.

## Options

### Option A: Global users + memberships (many-to-many)
- How it works: `users` (one row per person), `organizations`, and `memberships(organization_id, user_id, role, …)` linking them.
- Pros: one identity for login, password reset and OAuth; one person can be in many organizations; invites to an existing email just add a membership; per-org state (role, join date) has a natural home.
- Cons: highest complexity (active-organization selection, a membership check on every request, last-owner rule); `users` is a global table and cannot be org-scoped like everything else, which creates a cross-tenant leak and email-enumeration risk.

### Option B: One organization per user
- How it works: `users.organization_id`.
- Pros: simplest scoping and the least code.
- Cons: one person cannot be in two organizations; inviting an email that already has an account is a conflict; moving to A later is painful.

### Option C: Per-organization user accounts
- How it works: a separate `users` row per organization; email is unique only within an organization.
- Pros: strong workspace separation.
- Cons: no global identity, so login and password reset need an organization first; the same person has several passwords; accounts are painful to merge later.

## Decision

**Option A: global `users`, tenant-owned `memberships`, role stored on the membership.** On leave or removal, the membership row is **hard-deleted** and a `membership.removed` audit event is written in the same transaction.

- **Recommendation at the time:** A. It is how most real B2B SaaS works, and it keeps login, reset, OAuth and invites on one identity.
- **Strongest argument against:** A is the most complex option and adds a tenancy risk B does not have. `users` is a global table, so any "list members" or "find user by email" code that reads `users` directly, without going through `memberships`, can leak across tenants. It also makes email enumeration easier, because "does this email have an account?" becomes a cross-tenant question. B has neither problem and is legitimate for a smaller product.
- **Why we accepted that risk:** the access rules below close those paths structurally (membership-only access to users, uniform invite responses, an allowlist of returned fields), and each rule has a test. The ability to be in several organizations is the normal case for consultants and agency staff, and the regret in this area runs from B to A, not the other way.

### Table classification (ADR 0001, rule 6)

| Table | Class | Reason |
|---|---|---|
| `users` | **global** | A person's identity spans organizations. |
| `organizations` | tenant root | Defined in ADR 0001. |
| `memberships` | **tenant-owned** | Carries `organization_id`; `UNIQUE (organization_id, user_id)`. |
| `audit_logs` | tenant-owned | Table and in-transaction writer ship at the start of the Teams phase; classified here in advance. |
| `invitations` | tenant-owned | Designed in the orgs-and-invites phase. Pending invites are **not** memberships. |

### Rules

1. **Identity.** `users` is global. Email is **globally unique and case-insensitive**, enforced by the database (for example `citext` or a unique index on `lower(email)`; the exact mechanism follows the ORM choice in ADR 7).
2. **Membership.** `memberships` carries a non-null `organization_id` and `UNIQUE (organization_id, user_id)`. A person may have memberships in many organizations.
3. **Roles live on memberships.** A role is a property of a person *in an organization*, never of the user. The role model (fixed set vs table) is decided in ADR 4.
4. **Users are reached only through memberships.** Org member listings go through `memberships`, scoped by `organization_id`, and return a **minimal, allowlisted set of user fields** (the exact list is defined with the members API; it never includes anything about the user's other organizations). There is **no global user search** for organization admins, and no endpoint that looks up a user by email outside an invite.
5. **Invites must not reveal whether an email has an account.** The invite response is the same whether or not the email exists. Invites are a separate table; a pending invite grants no access.
6. **Absence of a membership row means no access (fail closed).** Every organization-scoped request resolves the membership from the database. A token or session identifies the *user*; it never grants organization access or a role on its own.
7. **Removal is immediate.** On leave or removal the membership row is hard-deleted. Because of rule 6, the removed person loses access on their very next request, **including existing sessions and tokens**. Membership must not be cached in a way that survives removal (any cache is invalidated in the removal transaction).
8. **Removal is audited atomically.** In the same database transaction as the delete, a `membership.removed` event is written to the audit log with a snapshot of the person's email and role at that time, plus the actor. If the audit write fails, the removal rolls back.
9. **Last owner (accepted).** Every organization always has at least one owner. Leaving, removal and **demotion** of the last owner are rejected, and the check is safe under concurrent requests. The mechanism (for example a lock inside the transaction) is decided in the orgs phase.

### When B or C would be the right call instead

- **B:** every login is for exactly one company and multi-organization use will never be needed (for example a single-company internal tool).
- **C:** strictly isolated workspaces that must share no identity at all.

### When soft delete would be the right call instead

Soft delete (`status` + `removed_at`) is the alternative to revisit if the product needs **former-member lists, suspension/reactivation, or retention requirements** for membership history. The cost of switching: every membership query gains a status filter and the unique constraint needs care (for example a partial unique index on active rows).

## Consequences

**Easier**
- One identity across login, password reset, OAuth and invites.
- Per-organization state has a natural home on `memberships`.
- Simple, fast removal logic: no status filters, and absence of a row is the whole access rule.

**Harder**
- `users` is the one table that is not org-scoped, so access to it is deliberately narrow and must be tested.
- Every request pays a membership lookup, so membership cannot be trusted from a token.
- History of past membership lives only in the audit log snapshot.

**Constraints this ADR places on later decisions**
- **ADR 3 (auth):** sessions and tokens may identify the user only. Organization membership and role are not trusted claims; they are resolved from the database on each request. Revocation-by-expiry is therefore not enough for removal, and the DB check is what makes it immediate.
- **ADR 4 (RBAC):** the role lives on the membership; ADR 4 chooses the model. Role changes must respect the last-owner rule (demoting the last owner is rejected).
- **Build order (resolved):** removal writes its audit event in the same transaction, so the audit table and the in-transaction writer ship at the start of the Teams phase, before orgs-and-invites. The audit query endpoint and UI stay in the later audit step. The audit log design itself is ADR 0010.

**Known gaps**
- The audit snapshot stores an email address, which is personal data. What to record, minimization of the snapshot, and retention are decided in ADR 0010 (audit log design).
- Sign-up, login and password-reset responses can also reveal whether an email exists. This is an explicit item for the auth phase (listed in the project brief); this ADR constrains the invite flow only.
- Account deletion is out of scope. If added, it must go through leaving every organization, so the last-owner rule applies.

**Required tests** (`CLAUDE.md` rule 6)
- Organization A's members and admins cannot list, read or remove organization B's memberships, including by guessing user or membership ids.
- The member listing returns only the allowlisted user fields, and nothing about other organizations.
- No endpoint exposes a global user search; an organization admin cannot learn whether an email exists via any non-invite path.
- Inviting an existing email and a non-existing email produce an identical response.
- A pending invite grants no access.
- Email uniqueness is case-insensitive (`A@x.com` conflicts with `a@x.com`).
- `UNIQUE (organization_id, user_id)`: a duplicate membership is rejected, while the same user in two organizations is allowed.
- Absence of a membership row yields no access on **every** organization-scoped route (parameterized over the route list).
- Removal: the row is deleted and a `membership.removed` event with the email, role and actor snapshot is written in the same transaction; a forced audit-write failure rolls the removal back.
- A removed member's existing session or token is rejected on the next organization-scoped request.
- Last owner: removing, leaving or demoting the last owner fails; two owners removing (or demoting) each other concurrently leaves at least one owner.
- The ADR 0001 classification test knows `users` is global and `memberships` is tenant-owned.

## Diagram

Decision flow (source: [docs/diagrams/0002-user-org-membership-decision.mmd](../diagrams/0002-user-org-membership-decision.mmd)):

```mermaid
flowchart TD
    Q{"How are users related<br/>to organizations?"}
    Q --> A["A. Global users + memberships<br/>(many-to-many)"]
    Q --> B["B. One organization per user"]
    Q --> C["C. Per-organization user accounts"]

    A ==>|"chosen (ADR 0002)"| M["users: global<br/>memberships: tenant-owned<br/>role lives on memberships<br/>email globally unique, case-insensitive"]
    B -.->|"revisit if"| RB["Every login is for exactly one company<br/>and multi-org is never needed"]
    C -.->|"revisit if"| RC["Strictly isolated workspaces<br/>with no shared identity"]

    M --> L{"Member leaves<br/>or is removed"}
    L ==>|"chosen"| H["Hard delete the membership row<br/>+ membership.removed audit event<br/>in the same transaction"]
    L -.->|"alternative"| S["Soft delete<br/>status + removed_at"]
    S -.->|"revisit if"| RS["Former-member lists, suspension / reactivation,<br/>retention requirements"]

    classDef chosen stroke-width:3px
    class A,H chosen
```

Data shape (source: [docs/diagrams/0002-user-org-membership-er.mmd](../diagrams/0002-user-org-membership-er.mmd)). `AUDIT_LOGS` is shown only to illustrate the removal snapshot; its real shape is settled in ADR 0010 (audit log design). Credential columns are decided in ADR 3, and column types are placeholders.

```mermaid
erDiagram
    USERS ||--o{ MEMBERSHIPS : "belongs to orgs via"
    ORGANIZATIONS ||--o{ MEMBERSHIPS : "has members via"
    ORGANIZATIONS ||--o{ AUDIT_LOGS : "illustrative only"

    USERS {
        uuid id PK
        text email "globally unique, case-insensitive"
        text name
        timestamptz created_at
        timestamptz updated_at
    }
    ORGANIZATIONS {
        uuid id PK
        text name
        timestamptz created_at
        timestamptz updated_at
    }
    MEMBERSHIPS {
        uuid id PK
        uuid organization_id FK "NOT NULL"
        uuid user_id FK "UNIQUE (organization_id, user_id)"
        text role "storage type decided in ADR 4"
        timestamptz created_at
    }
    AUDIT_LOGS {
        uuid id PK
        uuid organization_id FK "NOT NULL"
        uuid actor_user_id "no FK, survives user deletion"
        text event_type "e.g. membership.removed"
        jsonb payload "snapshot: email, role"
        timestamptz created_at
    }
```

Member removal flow (source: [docs/diagrams/0002-member-removal-sequence.mmd](../diagrams/0002-member-removal-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant API
    participant Layer as Scoped data layer
    participant DB as PostgreSQL
    actor Member as Removed member

    Admin->>API: Remove member (org, user)
    API->>Layer: Verify admin membership and permission in org
    Layer->>DB: Select admin membership where organization_id and user_id
    DB-->>Layer: Membership with role
    API->>Layer: removeMember(org, user)
    Layer->>DB: BEGIN
    Layer->>DB: Check last-owner rule (concurrency-safe, mechanism decided in orgs phase)
    alt Target is the last owner
        Layer->>DB: ROLLBACK
        Layer-->>API: Error last owner
        API-->>Admin: 409 Conflict
    else Target can be removed
        Layer->>DB: Select target membership (snapshot email and role)
        Layer->>DB: Delete membership where organization_id and user_id
        Layer->>DB: Insert audit event membership.removed with snapshot and actor
        Layer->>DB: COMMIT
        API-->>Admin: 204 No Content
    end

    Note over Member,DB: Later, the removed member sends a request with a still-valid session
    Member->>API: Request for the org
    API->>Layer: Resolve membership (org, user)
    Layer->>DB: Select membership where organization_id and user_id
    DB-->>Layer: No row
    API-->>Member: 403 Forbidden (fail closed)
```

## How I'd explain this in an interview

"A person is one global user, and they join organizations through a membership row that carries their role in that organization. That mirrors how real products work: a consultant can be in several workspaces with one login. The risk is that the users table isn't tenant-scoped, so I never read it directly for tenant features. Member lists go through memberships, return only a few allowlisted fields, there's no global user search, and invites respond identically whether or not an email already has an account. Access is fail-closed: no membership row means no access, and tokens only identify the user, so removing someone takes effect on their next request even with a valid session. Removal hard-deletes the row and writes an audit event with a snapshot in the same transaction, so history survives without keeping dead rows around. If the product later needs former-member lists or suspension, I'd switch to soft delete, and I know what that costs."

**Περίληψη:** Επιλέξαμε global χρήστες με πίνακα memberships ανά organization, και ο ρόλος ζει στο membership. Ο πίνακας `users` είναι global, άρα η πρόσβαση γίνεται μόνο μέσω memberships, με περιορισμένα πεδία, χωρίς global user search και με ίδια απάντηση στα invites είτε υπάρχει το email είτε όχι. Όποιος αφαιρείται χάνει πρόσβαση άμεσα, γιατί η απουσία γραμμής σημαίνει κανένα δικαίωμα (fail closed), και η διαγραφή γίνεται hard delete με audit event στο ίδιο transaction. Το soft delete μένει ως εναλλακτική αν χρειαστούν λίστες πρώην μελών ή αναστολή.

## Amendments

### 2026-10-21: a non-member gets 404, not 403

- **What changed:** the member-removal sequence diagram ends with "403 Forbidden (fail closed)" for a removed member, and the fail-closed wording elsewhere implies a 403 for a user with no membership row. ADR 0011 decides that on organization-scoped routes a user with no membership gets the **same 404 as an unknown organization**, so the response is not an existence oracle. A **403 remains for a member who lacks a permission.** The access rules are unchanged: absence of a membership row still means no access (rule 6), and removal is still immediate (rule 7).
- **Caused by:** ADR 0011 (active organization selection).
- **The original text and the sequence diagram above are unchanged;** the diagram shows the original 403.

### 2026-10-21: the email snapshot is stored in `audit_subjects`, not in the audit log

- **What changed:** rule 8, the removal test, the removal sequence diagram and the ER diagram describe a `membership.removed` event written to the audit log "with a snapshot of the person's email and role" (the ER diagram shows an `AUDIT_LOGS.payload` holding the email, with a uuid id). ADR 0010 decides that the audit log holds ids, event types and roles only, and that emails and display names are written, in the same transaction, to the separate `audit_subjects` table with its own retention and erasure path. The audit log also has a bigint id and is partitioned by `occurred_at`. The atomic write and the rollback when the audit write fails (rule 8) are unchanged.
- **Caused by:** ADR 0010 and the consistency review finding S-01.
- **The original text and the diagrams above are unchanged.**

### 2026-10-23: case-insensitive email is a unique index on `lower(email)` (A13)

- **Original rule refined:** rule 1 ("Email is **globally unique and case-insensitive**, enforced by the database (for example `citext` or a unique index on `lower(email)`; the exact mechanism follows the ORM choice in ADR 7)").
- **What changed:** The mechanism is a **unique index on `lower(email)`** on a plain `text` column, accepted by the owner on 2026-10-22. The rule itself is unchanged: email is globally unique and case-insensitive, and `A@x.com` conflicts with `a@x.com`. The stored case is kept as typed. Every lookup is written `lower(email) = lower(input)`, and one data-layer function owns the email lookup and the upsert; the mechanism and its costs are in the amendment of the same date to ADR 0007. The ER diagram line "globally unique, case-insensitive" stays true.
- **Evidence:** decision notes N58 and N66 and `packages/db/test/capabilities.test.ts` (5a, 5b): `ann@example.COM` is rejected after `Ann@Example.com` (23505), a different address is accepted, and the stored case is kept; a plain equality lookup on the column finds nothing for a different case (shown), which is why one function owns the lookup. **Not tested:** the real `users` table (the data-and-tenancy step creates it).
- **What the spike showed:** Two ways of ignoring capital letters in emails both work; we picked the one that needs no database add-on, and a test with mixed-case input will guard the lookup.
- **Caused by:** candidate amendment A13 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text above is unchanged.**

### 2026-11-02: the evidence for the `lower(email)` rule moved (evidence relocation)

- The evidence cited above (`packages/db/test/capabilities.test.ts`, 5a and 5b) was deleted with the database spike in data-foundation sub-step 4; the unique index on `lower(email)` is now shown on the real `users` table by `packages/db/test/schema-constraints.test.ts`, the upsert findings are re-shown in sub-step 5, and the rest is where the Evidence relocation table of the project brief (note N134) says (`main` at `91122cd` still has every deleted file (`git show 91122cd:<path>`)); the original text above is unchanged.

### 2026-11-23: the mechanism of rule 9, the last owner (orgs-and-invites stop 3; ADR 0014 D5)

- **What was decided and built.** Rule 9 left the mechanism to the orgs phase. It is a row lock on the organization (ADR 0014 D5, the owner's choice of 2026-11-20).
  - Every write that changes a membership, an invitation or the organization's settings first takes the `organizations` row `FOR UPDATE`.
  - It then reads the actor's role again and counts the owners under that lock.
  - It refuses with `last_owner` any change that would leave none: `removesLastOwner` in `packages/shared/src/authorization.ts`, the one module where role names may be compared.
  - No retry on a deadlock (40P01). Two writes in one organization run one after the other, so the count cannot change between the check and the commit.
- **Shown by:**
  - `packages/db/test/membership-writes.test.ts`: the only owner can neither leave nor be demoted; with two owners, one may go, and the last may not.
  - `packages/db/test/membership-races.test.ts`: two owners demote each other at once, forced to interleave on the lock, and exactly one owner remains.
  - Mutation M3 (the check dropped) turns those tests red (brief note N344).
- **A consequence, stated as a limit (ADR 0014 D11):** a sole owner cannot leave until organization deletion exists. Promoting someone else to owner first is the way out.
- **Diagram:** the decision path of every membership write, with the lock first, is in ADR 0014 (its amendment of 2026-11-23, stop 3) and in [docs/diagrams/0014-membership-change-decision.mmd](../diagrams/0014-membership-change-decision.mmd).
- **Περίληψη:** ο κανόνας του τελευταίου owner επιβάλλεται με lock στη γραμμή του οργανισμού και καταμέτρηση των owners κάτω από αυτό, χωρίς retry. Ένας μόνος owner δεν μπορεί να φύγει μέχρι να υπάρξει διαγραφή οργανισμού.

**The original text above is unchanged.**
