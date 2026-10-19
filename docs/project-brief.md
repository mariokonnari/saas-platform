# Project Brief

## Purpose

A multi-tenant B2B SaaS built as a portfolio project to prepare for interviews. The product domain is deliberately secondary; the value is in demonstrating production-grade handling of the hard parts of SaaS: tenant isolation, access control, authentication, billing, and reliability.

## Scope

### Core

- **Organizations** (tenants) and membership
- **Invites** (create, send, accept, expire, revoke)
- **Roles and permissions** (RBAC with a fixed set of roles)
- **Stripe subscriptions** with webhooks
- **Usage limits per plan**
- **Audit log**
- **Transactional emails**

### Optional stretch (only if core is done, tested and documented)

- **OAuth** login (core auth is email/password with sessions or tokens, per ADR)
- **Custom roles** (core RBAC uses a fixed role set)
- **Postgres RLS** as a second layer of tenant isolation (core isolation is org-scoped queries in application code)

Stretch items are not built by default. If we skip them, they are named in interviews as known extensions, with an explanation of how we would add them.

## Demo domain: projects

The tenant-owned resource is **projects**: `id`, `organization_id`, `name`, timestamps.

- The table lands in the schema during the **data and tenancy** step (Identity phase), so tenant-isolation tests have a real target from the start.
- Its API and UI come later, in the **projects and audit log** step (Teams phase).
- It also gives usage limits something concrete to count (e.g. projects per plan).

## Skills to demonstrate

| Area | Specifics |
|---|---|
| Multi-tenancy | Tenant isolation, org-scoped queries, cross-tenant access tests |
| RBAC | Roles, permissions, enforcement points, permission tests |
| Auth | Sessions vs JWT, refresh tokens, password reset (OAuth is stretch) |
| Stripe | Subscriptions, webhooks, idempotency, out-of-order and duplicate events |
| Background jobs | Emails, webhook processing, retries |
| Rate limiting | Auth endpoints, API, per-tenant limits |
| DB migrations | Versioned, reversible where possible, safe for live data |
| Validation | Zod schemas at every boundary |

## Build order

Four phases, each step is one reviewable unit of work.

1. **Foundation:** decisions (ADRs), scaffold, design foundation (creates `docs/design-principles.md`)
2. **Identity:** data and tenancy (incl. `projects` schema), auth, jobs and email
3. **Teams:** orgs and invites, RBAC, projects (API/UI) and audit log
4. **Money and ship:** Stripe, usage limits, security hardening, polish and deploy

```mermaid
flowchart LR
    subgraph P1["1. Foundation"]
        direction TB
        A1[Decisions / ADRs] --> A2[Scaffold] --> A3[Design foundation]
    end
    subgraph P2["2. Identity"]
        direction TB
        B1[Data and tenancy<br/>incl. projects schema] --> B2[Auth] --> B3[Jobs and email]
    end
    subgraph P3["3. Teams"]
        direction TB
        C1[Orgs and invites] --> C2[RBAC] --> C3[Projects API/UI<br/>and audit log]
    end
    subgraph P4["4. Money and ship"]
        direction TB
        D1[Stripe] --> D2[Usage limits] --> D3[Security hardening] --> D4[Polish and deploy]
    end
    P1 --> P2 --> P3 --> P4
    S[/"Optional stretch:<br/>OAuth, custom roles, Postgres RLS"/]:::stretch -.-> P2
    S -.-> P3
    classDef stretch stroke-dasharray: 5 5
```

Source: [docs/diagrams/build-order.mmd](diagrams/build-order.mmd). Keep the two in sync.

## Feature-to-skill map

| Feature | Phase | Skills exercised |
|---|---|---|
| Organizations | Teams | Multi-tenancy, migrations, Zod |
| Invites | Teams | Auth, RBAC, background jobs (email), token security and expiry |
| Roles and permissions | Teams | RBAC, tenancy tests |
| Projects | Identity (schema), Teams (API/UI) | Tenant-owned data, isolation tests |
| Audit log | Teams | Tenancy, RBAC (who can read it), append-only design |
| Transactional emails | Identity | Background jobs, retries, templating |
| Stripe subscriptions | Money and ship | Webhooks, idempotency, background jobs |
| Usage limits | Money and ship | Plan enforcement, rate limiting, tenancy |

## Non-negotiable rules

(Full list in `CLAUDE.md`.)

- Every query on tenant-owned data is scoped to an organization.
- Every security-relevant behavior (auth, permissions, tenancy) has a test.
- Every ADR and feature has a Mermaid diagram in `docs/diagrams/`.
- No architecture decision is made without presenting options and getting the owner's choice.

## Decisions deferred

Nothing below is decided. Each becomes an ADR (Foundation phase, or when the relevant step starts) with options presented first.

- Language, framework, runtime
- Database and ORM / query layer
- Tenancy model (shared schema with `organization_id`, schema-per-tenant, DB-per-tenant)
- Session vs JWT strategy and refresh token handling
- Background job system and queue
- Rate limiting approach and storage
- Email provider
- Hosting and CI
- Frontend stack (direction will live in `docs/design-principles.md`, created in the design foundation step)

## Risks and gaps

- **Stripe comes last.** It is the most interview-visible feature and also the one that depends on everything before it. If time runs short, it is Stripe and hardening that get squeezed. Mitigation: keep each earlier step small, and decide early whether a thin Stripe slice (checkout, one webhook, idempotency) can be pulled forward if the schedule slips.
- **Eight skill areas is still a lot.** Marking OAuth, custom roles and RLS as stretch helps, but the core is substantial. We cut from the end of a phase, not by weakening tests or diagrams.
- **Stripe needs test mode and a way to receive webhooks locally.** This adds tooling (e.g. Stripe CLI) that we have not chosen yet.
- **Production concerns beyond a solo project** (scale, multi-region, compliance) are out of reach. We name them as known limits rather than imply otherwise.
- **No UI before the design foundation step.** `CLAUDE.md` rule 11 references `docs/design-principles.md`, which does not exist until then. Any UI work before it would have nothing to follow, so the order above must hold.

## Process

1. For each step: explain, present options for any architecture choice, wait for the owner's choice, implement one small step, test, diagram, stop for review.
2. Record each decision as an ADR from `docs/adr/0000-template.md`.

## Out of scope for now

Anything not listed under Scope (for example: SSO/SAML, custom domains, data export/GDPR tooling, an admin back-office, multi-region). These can be revisited later and should be named as extensions in interviews, not built.
