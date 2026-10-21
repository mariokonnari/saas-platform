# ADR 0001: Tenancy model

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

This is a multi-tenant B2B SaaS. Many organizations (tenants) share one product, and none may ever see another's data. Tenant isolation is the central skill this project demonstrates, so how tenants share infrastructure shapes everything else: the schema, the data layer, the tests, and the migrations.

Constraints:

- **PostgreSQL is a given.** It is not an open decision. The ORM / query layer is decided in ADR 7 (repo structure and frontend setup); there is no separate database ADR.
- `CLAUDE.md` rule 5: every query on tenant-owned data is scoped to an organization.
- `CLAUDE.md` rule 6: every tenancy behavior has a test.
- Solo project: operational complexity has a real cost.

Everyday analogy: several companies share office space. Either they share one filing room where every folder is stamped with a company name (A), each gets its own labelled cabinet in that room (B), or each gets its own building (C).

## Options

### Option A: Shared database, shared schema (`organization_id` column)
- How it works: one database, one set of tables. Every tenant-owned table has a non-null `organization_id`. Isolation is enforced in application code.
- Pros: simplest ops; one migration path; one connection pool; easy cross-tenant billing and admin queries; the scoping and its tests are the skill being demonstrated.
- Cons: a missing filter is a cross-tenant leak and nothing in the database stops it; no per-tenant restore; noisy-neighbor risk.

### Option B: Schema per tenant
- How it works: one database, one PostgreSQL schema per organization, selected with `search_path`.
- Pros: stronger namespace separation; per-tenant dump is easier.
- Cons: migrations run N times with partial-failure risk; connection pooling gets awkward; schema count grows; a wrong `search_path` still leaks; hides rather than teaches the scoping problem.

### Option C: Database per tenant
- How it works: a separate database (and credentials) per organization.
- Pros: strongest isolation; per-tenant backup, restore and residency are easy.
- Cons: highest cost and operational load; N migrations; cross-tenant queries are hard; hides the scoping problem entirely.

## Decision

**Option A: shared database, shared schema, `organization_id` on every tenant-owned table.**

- **Recommendation at the time:** A. It is the default for B2B SaaS at this scale, keeps ops simple, and makes isolation something we build and test rather than something infrastructure hides.
- **Strongest argument against:** isolation is only as good as discipline. One forgotten `WHERE organization_id = ?` leaks data, and nothing in the database stops it. Enterprise customers who need hard isolation, dedicated data or per-tenant restore are **hard** to serve later from this model.
- **Why we accepted that risk:** the risk is mitigated by structure (one scoped data layer, database-enforced constraints, a classification check in CI) and by tests that attack the boundary directly. The simplicity gain is real, and the limits are named below rather than hidden.

### Rules that follow from the decision

1. **`organization_id` on tenant-owned tables.** Non-null, with a foreign key to `organizations`.
2. **One scoped data layer.** All tenant data access goes through a single layer. Handlers and services never write tenant queries themselves.
3. **Where the organization comes from.** The organization is derived from the authenticated context *after verifying the user's membership*. A client-supplied organization id is never trusted as-is. How the active organization is selected (URL, header, session) is decided in the orgs-and-invites phase, not here.
4. **Per-organization uniqueness.** Uniqueness constraints on tenant data are `UNIQUE (organization_id, <field>)`, never globally unique, unless the value is truly global. Composite indexes lead with `organization_id`.
5. **No cross-tenant references.** A child row must not reference a parent in another organization. Parents expose `UNIQUE (organization_id, id)`, and children use composite foreign keys on `(organization_id, parent_id)` (or an equivalent database-enforced mechanism).
6. **Every table is classified** as either *tenant-owned* or *global*, with a reason. Classified here: `organizations` (tenant root) and `projects` (tenant-owned). Tables for users, memberships, plans and the rest are classified in their own ADRs or steps; the CI check below makes that mandatory.
7. **No raw SQL in tenant code.** Raw SQL is banned outside the data layer by a lint rule enforced in CI (tool chosen in ADR 7 / 8). Any exception needs an explicit, reviewed allowlist entry.
8. **RLS is not decided here.** Postgres Row-Level Security remains an optional stretch (see the project brief). Because all tenant access goes through one scoped layer, RLS can be added later as a second lock without rewriting queries. We do not commit to it now.

### When B or C would be the right call instead

- **Contractual hard isolation or regulated customers** (security questionnaires that require dedicated data): C, or B at minimum.
- **Data residency** (a tenant's data must live in a specific region): C.
- **Per-tenant backup, restore or deletion** as a product requirement: C (B is workable).
- **Very large tenants or noisy neighbors** that need their own resources: C.
- **Per-tenant encryption keys**: C.
- **Tenants needing different schema versions or customizations**: B or C.

Cost of switching later: N-times migrations, connection pooling changes, and a data-migration project. The scoped data layer is what limits the blast radius of that change.

## Consequences

**Easier**
- One migration path and one connection pool.
- Cross-tenant billing, admin and analytics queries.
- Simple local development and CI.

**Harder**
- Isolation depends on the scoped layer, the database constraints and the tests, so these are load-bearing and must never be bypassed.
- No per-tenant restore; one tenant's heavy usage can affect others.

**Required tests** (`CLAUDE.md` rule 6)
- A user in org A cannot read, update or delete org B's rows through every access path.
- Per-organization uniqueness: the same value is allowed in two organizations and rejected within one.
- The scoped layer rejects a call with no organization context.
- A client-supplied organization id for an organization the user is not a member of is rejected.
- Cross-tenant reference: inserting a child in org A that points at a parent in org B fails at the database level.
- Classification: a CI test introspects the database catalog and **fails if any table is not declared tenant-owned or global**. Tenant-owned tables must have a non-null `organization_id` with a foreign key.
- Background-job path: jobs carry `organization_id`, run through the scoped layer, fail without organization context, and a job for org A cannot touch org B's data.
- Raw SQL ban: the lint rule fails CI on raw SQL in tenant code, verified with a deliberately violating fixture.

**Follow-ups**
- Membership data model: ADR 2.
- ORM / query layer and lint tooling: ADR 7 (and ADR 8 for testing).
- Active-organization selection: orgs-and-invites phase.

## Diagram

Decision flow (source: [docs/diagrams/0001-tenancy-model-decision.mmd](../diagrams/0001-tenancy-model-decision.mmd)):

```mermaid
flowchart TD
    Q{"How do tenants share<br/>infrastructure?"}
    Q --> A["A. Shared database + shared schema<br/>organization_id on tenant tables"]
    Q --> B["B. Schema per tenant"]
    Q --> C["C. Database per tenant"]

    A ==>|"chosen (ADR 0001)"| L["One scoped data layer<br/>per-org uniqueness<br/>composite FKs, table classification"]
    L -.->|"optional stretch, not decided"| RLS["Postgres RLS<br/>as a second lock"]

    B -.->|"revisit if"| RB["Namespace separation needed<br/>on shared infrastructure"]
    C -.->|"revisit if"| RC["Contractual hard isolation, data residency,<br/>per-tenant restore, noisy neighbors,<br/>per-tenant encryption keys"]

    classDef chosen stroke-width:3px
    class A chosen
```

Data shape (source: [docs/diagrams/0001-tenancy-model-er.mmd](../diagrams/0001-tenancy-model-er.mmd)). `EXAMPLE_CHILD` is illustrative only: it is not part of the schema, it just shows the composite foreign key that stops a child from pointing at a parent in another organization. Column types are placeholders; ID type and the ORM are decided later.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ PROJECTS : owns
    PROJECTS ||--o{ EXAMPLE_CHILD : "illustrative only"

    ORGANIZATIONS {
        uuid id PK
        text name
        timestamptz created_at
        timestamptz updated_at
    }
    PROJECTS {
        uuid id PK "also UNIQUE (organization_id, id)"
        uuid organization_id FK "NOT NULL"
        text name "UNIQUE (organization_id, name)"
        timestamptz created_at
        timestamptz updated_at
    }
    EXAMPLE_CHILD {
        uuid id PK
        uuid organization_id FK "NOT NULL"
        uuid project_id FK "composite FK (organization_id, project_id) to projects (organization_id, id)"
    }
```

## How I'd explain this in an interview

"All tenants share one Postgres database and one set of tables, and every tenant-owned row carries an `organization_id`. The risk with that model is a forgotten filter leaking data, so I don't rely on discipline: all tenant queries go through a single scoped data layer, the organization comes from the authenticated session after a membership check and never from the request, uniqueness and foreign keys are per-organization so even the database refuses cross-tenant links, and CI fails if a new table isn't classified as tenant-owned or global. I chose it over schema-per-tenant or database-per-tenant because it's the simplest to operate and migrate, and I can say exactly when I'd move away from it: contractual isolation, data residency, per-tenant restore, or a tenant big enough to need its own resources. Because everything funnels through one layer, Postgres RLS could be added as a second lock later without rewriting queries."

**Περίληψη:** Επιλέξαμε κοινή βάση και κοινό schema με `organization_id` σε κάθε πίνακα tenant. Ο κίνδυνος είναι ένα ξεχασμένο φίλτρο που διαρρέει δεδομένα, γι' αυτό όλα περνούν από ένα scoped data layer, τα unique constraints και τα foreign keys είναι ανά organization, κάθε πίνακας ταξινομείται ως tenant-owned ή global, και τα tests ελέγχουν τα όρια. Το schema-per-tenant ή database-per-tenant θα ήταν σωστό αν χρειαστεί αυστηρή απομόνωση, data residency ή restore ανά tenant. Το RLS μένει προαιρετικό για αργότερα.

## Amendments

### 2026-10-21: active-organization selection is decided by ADR 0011, before the data-and-tenancy step

- **What changed:** rule 3 and the "Follow-ups" say how the active organization is selected is decided in the orgs-and-invites phase. ADR 0011 decides it earlier: organization-scoped routes live under `/organizations/:organizationId/...`, one pre-handler verifies the user's membership on every request and sets the organization context, and the scoped data layer uses only that context. The rule that a client-supplied organization id is never trusted as-is is unchanged.
- **Caused by:** the consistency review (`docs/adr-consistency-review.md`, finding C-01) and ADR 0011.
- **The original text above is unchanged.**

### 2026-10-21: calls with no organization go through an explicit unscoped context

- **What changed:** the required test says the scoped layer rejects a call with no organization context. That stays true. Routes and jobs that act with no organization use a distinct, explicit **unscoped context**, defined in the project brief: it reaches only an allowlist of global tables and, for a short list of API routes, named user-scoped functions that are registered as exceptions. "No context at all" is still an error.
- **Caused by:** the consistency review finding C-04 and the unscoped-context definition in the project brief.
- **The original text above is unchanged.**

### 2026-10-21: ADR 0005 adds an "infrastructure" classification

- **What changed:** rule 6 says every table is either tenant-owned or global. ADR 0005 classifies pg-boss's tables as **infrastructure**: a global table with a stated reason and an explicit allowlist entry in the classification test. Any other unclassified table still fails CI.
- **Caused by:** ADR 0005 (rule 5) and the consistency review finding C-07.
- **The original text above is unchanged.**

### 2026-10-21: ADR 0010 adds a narrow erasure lookup (and partition maintenance DDL)

- **What changed:** the rule that every tenant query is scoped to an organization has a narrow exception for the erasure lookup that finds which organizations hold a person's `audit_subjects` rows. It is a maintenance command under the erasure role, never an API route or job. Partition maintenance on the audit tables is table-level DDL under the migration role. Both are entries in the exceptions register in the project brief.
- **Caused by:** ADR 0010.
- **The original text above is unchanged.**

### 2026-10-21: exceptions are listed in the exceptions register

- **What changed:** `CLAUDE.md` rule 5 now reads "No exceptions except those listed in the exceptions register in the brief". The register lists every exception to this ADR's scoping rule and to ADR 0005's system-context rule with its ADR, reason and guard, including the data-migration role and the other candidates found by the consistency review.
- **Caused by:** the consistency review finding C-06.
- **The original text above is unchanged.**
