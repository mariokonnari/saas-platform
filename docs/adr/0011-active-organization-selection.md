# ADR 0011: Active organization selection

- **Status:** Accepted
- **Date:** 2026-10-21

## Context

A person can belong to several organizations (ADR 0002), so every organization-scoped request needs a clear answer to "which organization is this request acting on?". Until now that was deferred: ADR 0001 rule 3 said how the active organization is selected would be decided in the orgs-and-invites phase. The consistency review (`docs/adr-consistency-review.md`, finding C-01) showed that the scoped data layer, the route registry, the audit and authorization foundations, and many required tests all need this answer *before* that phase, so it is decided here, before the data-and-tenancy step.

Constraints from earlier ADRs:

- **ADR 0001 rule 3:** the organization is derived from the authenticated context *after verifying the user's membership*. A client-supplied organization id is never trusted as-is.
- **ADR 0002:** absence of a membership row means no access (fail closed), and membership is looked up on every request.
- **ADR 0003 rule 1:** sessions are identity-only. They never hold an organization or a role. Same-site cookies, with a CSRF defence.
- **ADR 0004:** every route declares a policy (a permission, "public", or "authenticated with no organization"), and CI enumerates the route table.
- **ADR 0005:** job payloads carry `organizationId`. **ADR 0007:** Fastify route hooks. **ADR 0008:** the leak suite and the route-by-role matrix are generated from the route registry.

Everyday analogy: an office building with many companies' offices. You carry **one key card** (your login session). The question is how the building knows **which office you are walking into** right now.
- **A.** The office number is printed on each door, and every door reader checks your card against that number every time.
- **B.** You tell the guard the office number each time you walk in.
- **C.** The guard remembers "this visitor is in office 12" until you say otherwise, which fails when you open two doors at once (two browser tabs).

## Options

### Option A: Organization id in the URL path
- How it works: organization-scoped routes look like `/organizations/:organizationId/projects`. The server verifies the user's membership for that id on every request.
- Pros: explicit and stateless; safe with several tabs; keeps ADR 0003 untouched; the route registry can check the structure; shareable links; leak tests parameterize over paths.
- Cons: every request carries a user-controlled id that must be verified; ids appear in every URL and log line; nested routes carry two ids; the frontend must put the id in every call and link.

### Option B: Organization id in a request header
- How it works: the client sends `X-Organization-Id` on paths such as `/projects`.
- Pros: clean URLs; stateless.
- Cons: the organization is hidden from the route table, so structural checks are harder; links are not shareable; it moves the same trust problem into a header.

### Option C: Active organization stored on the server or in a cookie
- How it works: a switch endpoint sets the active organization, held in the session or in a cookie.
- Pros: URLs and calls carry no id.
- Cons: the **session variant contradicts ADR 0003 rule 1** and would need an amendment; both variants let one tab silently change another tab's organization, so a user can act on the wrong organization.

A **subdomain per organization** (`acme.app.example.com`) was considered and not offered: it needs wildcard DNS and TLS, and ADR 0003's host-only session cookies would mean a separate session per organization.

## Decision

**Option A: the organization id is in the URL path, identified by UUID only.**

- **Recommendation at the time:** A, with UUIDs.
- **Strongest argument against A:** every request carries an attacker-controlled organization id, so the membership check is the only thing between that id and someone else's data. A handler that used the path parameter directly would leak. Ids appear in every URL and log line, nested routes carry two ids, and the frontend must thread the id through every call. B hides this from URLs but only moves the same trust problem into a header and loses the structural check.
- **Why we accepted that risk:** the design makes the safe path the only path. One pre-handler builds the verified context, handlers and the data layer receive only that context, and CI checks that every organization-scoped route has the pre-handler.

### Rules

1. **Organization-scoped routes live under `/organizations/:organizationId/...`.**
2. **A single pre-handler applied to every organization-scoped route** verifies the user's membership for that organization on each request (ADR 0002) and sets the organization context.
3. **After the pre-handler, the scoped data layer uses only the context, never the raw path parameter** (ADR 0001). The verified context is a **branded type that only the pre-handler can construct**, and a **lint rule bans casting to it**.
4. **A non-member gets the same 404 as an unknown organization.** A **member without the permission gets 403** (settled in the authorization step). An unauthenticated request gets 401 before any of this.
5. **The route registry marks each route as organization-scoped or not, and CI fails if an organization-scoped route lacks the pre-handler.**
6. **Nested resource ids are looked up with both ids** (composite keys, ADR 0001): a project is selected by the context organization *and* the project id, so a project id from another organization is not found.
7. **Routes with no organization are kept on an explicit list:** login, password reset, webhooks and "list my organizations", plus sign-up, email verification, logout, the current user, creating an organization and accepting an invitation. **CI fails on any no-organization route that is not on the list**, so adding one is a deliberate change. The split between public routes and authenticated routes with no organization is the initial classification and is finalized when each route is built. These routes run in the **unscoped context** defined in the [project brief](../project-brief.md#unscoped-context).
8. **The frontend mirrors the path.** A remembered last-used organization is a client-side convenience only, never authority: it is verified like any other id.
9. **Organization ids are UUIDs only.** An unguessable id is **not authorization; the membership check is.**
10. **A human-readable slug is a stretch item.** If ever added, it must be cosmetic and non-authoritative (not globally unique), so it cannot become an organization-name enumeration oracle.

### Confirmed defaults

- **One membership query and no separate "does the organization exist" query.** The pre-handler runs a single lookup of the user's membership in that organization. An unknown organization and a non-member therefore take the identical code path, which keeps the response, and its timing, identical.
- **The reverse CI check:** a route under `/organizations/:organizationId/` must be marked organization-scoped, and a route marked organization-scoped must live under that prefix.
- **A branded verified-context type** that only the pre-handler can construct, with a lint rule against casting to it (rule 3), so the scoped data layer cannot be called with a raw string.
- **The additional no-organization routes** in rule 7 are on the explicit list, and CI fails on any no-organization route that is not on it. Creating an organization and accepting an invitation are designed in the orgs-and-invites step.
- **Landing after login:** with exactly one membership, go straight to that organization; with several, show an organization chooser; with none, show "create an organization or accept an invite".
- **A removed member's open tab** gets 404 on the next request, and the frontend returns them to the organization list.

### When B or C would be the right call instead

- **B (header):** clients that cannot put an id in the path, for example some public API clients or a server-to-server integration. Cost of switching: the pre-handler reads the header instead of the path, and the registry must record the header as the organization source; the structural URL check is lost.
- **C (stored active organization):** a strictly single-organization-at-a-time product where tabs never act independently. The **session variant would require amending ADR 0003 rule 1** (sessions identity-only). The cookie variant needs no amendment but stays untrusted and has the same multi-tab risk.
- **A subdomain per organization:** a product that wants workspace-style addresses and accepts wildcard DNS and TLS, with a per-organization session or a shared parent-domain cookie.
- **A slug in URLs:** user-facing URLs matter for sharing and branding. It must stay cosmetic and non-authoritative, as in rule 10, with rename and redirect handling.

## Consequences

**Easier**
- The organization of every request is visible in the route, the logs, the tests and the audit trail.
- "Organization-scoped route" is now a structural, checkable class, which unblocks the route registry, the leak suite and the authorization foundation.
- Several organizations can be open in several tabs safely.

**Harder**
- Every request carries a user-controlled id that the pre-handler must verify, and every nested route carries two ids.
- The frontend and API must keep their route shapes in step (the frontend mirrors the path).
- ADRs 0002, 0003 and 0004 described a `403` for "no membership row"; they are amended to `404` for the non-member case (see their Amendments).

**Known gaps (named, not hidden)**
- **The pre-handler is the single trust point.** A route wrongly marked "no organization" that touches tenant data would not be caught by the presence check alone. The second guard is that the scoped data layer accepts only the verified context type, so such a route cannot reach tenant tables.
- **Routes with no organization run in the unscoped context.** Which tables and functions they can reach is defined in the [project brief](../project-brief.md#unscoped-context), outside this ADR.
- **Ids are not secrets.** They appear in URLs, logs, history and referrers. That is acceptable because rule 9 does not rely on them being secret.
- **A member without permission learns the organization exists** (403), which is acceptable because they are a member.
- **The 404 for a removed member** can confuse a user whose tab was open; the frontend handles it by returning to the organization list.

**Required tests** (`CLAUDE.md` rule 6 and ADR 0008)
- **Identical non-member response:** for every organization-scoped route (parameterized over the route registry), a non-member and an unknown organization id get the same status and the same body.
- **One lookup:** a request for an unknown organization and one for a real organization of which the user is not a member each run exactly one membership query and no organization-existence query.
- **403 versus 404:** a member without the permission gets 403 and never 404; an unauthenticated request gets 401 and never 404.
- **Pre-handler presence:** a fixture route marked organization-scoped without the pre-handler fails CI; a fixture route under the prefix that is not marked organization-scoped fails CI.
- **Verified context only:** a fixture that passes a raw path string to the scoped data layer fails type checking or lint, and a fixture that casts a value to the verified-context type fails lint.
- **Both ids:** a project id belonging to organization B requested under organization A's path returns 404 for a member of A, and the same project under B's path returns 200 for a member of B.
- **No-organization list:** CI fails on any route marked as having no organization that is not on the explicit list in rule 7 (a fixture route proves it).
- **Multi-tab:** two requests in one session with different organization ids act on their own organizations, with no server state between them.
- **Removed member:** after removal, the next request to that organization returns 404, and the frontend returns to the organization list (component test).
- **Landing after login:** zero memberships show "create an organization or accept an invite", one goes straight to that organization, and several show the chooser (component tests).
- **Remembered last organization:** a remembered organization the user no longer belongs to grants nothing (404) and the app falls back to the chooser.
- **No slug:** the schema has no slug column in the core scope.

## Diagram

Decision flow (source: [docs/diagrams/0011-org-selection-decision.mmd](../diagrams/0011-org-selection-decision.mmd)):

```mermaid
flowchart TD
    Q{"How does a request say which<br/>organization it acts on?"}
    Q --> A["A. Organization id in the URL path"]
    Q --> B["B. Organization id in a request header"]
    Q --> C["C. Active organization stored<br/>on the server or in a cookie"]

    A ==>|"chosen (ADR 0011)"| R["/organizations/:organizationId/...<br/>one pre-handler verifies membership on every request<br/>the data layer sees only the verified context<br/>non-member gets 404, member without permission gets 403"]
    B -.->|"revisit if"| RB["Clients cannot put ids in paths,<br/>for example some public API clients"]
    C -.->|"revisit if"| RC["A strictly single-organization-at-a-time product,<br/>and for the session variant ADR 0003 is amended"]

    A --> I{"What identifies an organization<br/>in URLs?"}
    I ==>|"chosen"| U["UUID only<br/>an id is not authorization, the membership check is"]
    I -.->|"stretch"| SL["Cosmetic slug, not globally unique,<br/>never authoritative"]

    classDef chosen stroke-width:3px
    class A,U chosen
```

One request through the pre-handler (source: [docs/diagrams/0011-request-sequence.mmd](../diagrams/0011-request-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor User as Browser
    participant API
    participant Pre as Organization pre-handler
    participant DB as PostgreSQL
    participant H as Handler and scoped data layer

    User->>API: GET /organizations/ORG_ID/projects/PROJECT_ID
    API->>DB: Resolve the session to a user (ADR 0003)
    alt No valid session
        API-->>User: 401 Unauthorized
    else Valid session
        API->>Pre: Run the pre-handler for this organization-scoped route
        Pre->>DB: One query for the membership of this user in ORG_ID
        DB-->>Pre: Membership with role, or no row
        alt No membership row, an unknown organization or a non-member
            Pre-->>User: 404 Not Found, identical for both cases
        else Member
            Pre->>H: Verified organization context, never the raw path parameter
            H->>H: Authorize the route permission (ADR 0004)
            alt The role lacks the permission
                H-->>User: 403 Forbidden
            else Allowed
                H->>DB: Select the project by the context organization and PROJECT_ID
                DB-->>H: Project, or no row
                H-->>User: 200 OK, or 404 when the project belongs to another organization
            end
        end
    end
```

Route classes and the CI checks (source: [docs/diagrams/0011-route-classes.mmd](../diagrams/0011-route-classes.mmd)). This ADR creates no tables, so it has no ER diagram.

```mermaid
flowchart TD
    R["Every route in the registry<br/>declares exactly one class"]
    R --> P["Public<br/>login, sign-up, email verification,<br/>password reset, webhooks"]
    R --> N["Authenticated, no organization<br/>list my organizations, logout, current user,<br/>create organization, accept invitation"]
    R --> O["Organization-scoped<br/>under /organizations/:organizationId/<br/>pre-handler + permission policy"]

    O --> C1["CI fails when an organization-scoped route<br/>lacks the pre-handler or a permission,<br/>or a route under the prefix is not organization-scoped"]
    P --> C2["CI fails on any no-organization route<br/>that is not on the explicit list in ADR 0011"]
    N --> C2
```

## How I'd explain this in an interview

"A user can belong to several organizations, so every request has to say which one it acts on. I put the organization id in the URL path, `/organizations/:organizationId/...`, rather than in a header or in server-side session state. That keeps the session identity-only, it's safe when someone has two tabs open on two organizations, and it makes 'organization-scoped route' something CI can check structurally. A single pre-handler on those routes verifies the membership on every request and produces a verified context; after that the data layer only ever sees that context, never the raw path parameter, and nested resources are looked up by both the organization and the resource id, so a project id from another organization simply isn't found. A non-member gets the same 404 as for an organization that doesn't exist, so the response can't be used to probe which organizations exist, and a member without permission gets a 403. The ids are UUIDs, but I'm explicit that an unguessable id is not authorization; the membership check is. The cost is that every request carries a user-controlled id, which is exactly why the verification lives in one place and is enforced by types and a CI check."

**Περίληψη:** Επιλέξαμε το organization id να βρίσκεται στο URL (`/organizations/:organizationId/...`), με UUID μόνο. Ένας κεντρικός pre-handler ελέγχει το membership σε κάθε αίτημα και δίνει στους handlers και στο data layer μόνο το επαληθευμένο context, ποτέ την ωμή παράμετρο. Ο μη-μέλος παίρνει το ίδιο 404 με ένα άγνωστο organization, ενώ ένα μέλος χωρίς δικαίωμα παίρνει 403. Το route registry σημαδεύει τα org-scoped routes και το CI αποτυγχάνει αν λείπει ο pre-handler. Το slug είναι stretch και δεν πρέπει να είναι authoritative. Αυτό αλλάζει το 403 των ADR 2, 3 και 4 σε 404 για τον μη-μέλος, μέσω Amendments.

## Amendments

### 2026-10-23: the membership check is an `onRequest` hook, not a `preHandler` (A14)

- **Original rule refined:** rule 2 ("A single pre-handler applied to every organization-scoped route verifies the user's membership ... on each request and sets the organization context"), rule 5 (CI fails if an organization-scoped route lacks the pre-handler), rule 4 (a non-member gets the same 404; an unauthenticated request gets 401 first) and the request sequence diagram.
- **What changed:** "Pre-handler" in these rules means **one Fastify `onRequest` hook** on the organization group's plugin (a plain plugin with the prefix `/organizations/:organizationId`), **not Fastify's `preHandler` stage**. The `onRequest` stage runs **before the request body is parsed and validated**, so a non-member gets the identical 404 whatever the body contains. At the `preHandler` stage the body is parsed and validated first, so a stranger who sends malformed JSON gets a **400** instead of the 404 and learns that the organization exists, which breaks rule 4. Everything else in rules 2 to 5 is unchanged: the verified context is built from the membership row and never from the path parameter, there is one membership lookup and no existence query, a member without the permission still gets 403, and the registry still marks each route as organization-scoped. **One consequence, not tested:** the session has to be resolved at or before the same stage, so that the 401 of rule 4 still comes before the membership lookup; the spike used a stub user, so this is shown only once real sessions exist (the auth step). The amended sequence is below. The original diagram above is unchanged and still shows the stage-neutral flow.
- **Evidence:** decision note N68 and `apps/api/test/spike/organization-group.test.ts` ("the hook runs before the body is parsed, which is why it is an onRequest hook"), on Fastify 5.12.7: a stranger sending malformed JSON or an invalid body gets the 404 at `onRequest` and a 400 at `preHandler`. The same file shows, with controls, that one hook covers GET, DELETE and PATCH on one path and POST beside them without a duplicate-route error (Fastify issue #1333 does not reproduce), that a non-member, a member of another organization, an unknown id and a malformed id get an identical response after exactly one lookup, and that a route registered outside the group really is unprotected and is flagged by the registry. **Mutation:** moving the hook to `preHandler` turned 2 tests red. Limits: membership and authentication were stubs, and the lint rule against casting to the verified-context type is not built.
- **What the spike showed:** The door check has to happen before the request body is opened, or a stranger who sends broken data gets a different answer from one who sends good data, and can tell that the organization exists.
- **Amended diagram** (source: [docs/diagrams/0011-request-sequence-amended.mmd](../diagrams/0011-request-sequence-amended.mmd)). Rendered with mermaid-cli 11.4.2 (offline) and viewed on 2026-10-23. The original diagram above is not edited:

```mermaid
sequenceDiagram
    %% ADR 0011, amended 2026-10-23 (candidate amendment A14): the membership check is a Fastify onRequest hook.
    %% Source of the diagram embedded in the Amendments section of docs/adr/0011-active-organization-selection.md.
    %% The original diagram, 0011-request-sequence.mmd, is unchanged. Keep this one and its embedded copy in sync.
    autonumber
    actor User as Browser
    participant API
    participant Hook as Membership hook (onRequest)
    participant DB as PostgreSQL
    participant Body as Body parsing and validation
    participant H as Handler and scoped data layer

    User->>API: POST /organizations/ORG_ID/projects (body, valid or malformed)
    API->>DB: Resolve the session to a user (ADR 0003)
    Note over API,DB: This also has to finish at the onRequest stage, before the hook. Not tested with real sessions.
    alt No valid session
        API-->>User: 401 Unauthorized
    else Valid session
        API->>Hook: Run the membership hook for this organization-scoped route, before the body is read
        Hook->>DB: One query for the membership of this user in ORG_ID
        DB-->>Hook: Membership with role, or no row
        alt No membership row, an unknown organization or a non-member
            Hook-->>User: 404 Not Found, identical for both cases, whatever the body contains
        else Member
            Hook->>Body: Verified organization context, built from the membership row, never from the path parameter
            alt The body is malformed or invalid
                Body-->>User: 400 Bad Request, only ever seen by members
            else The body is valid
                Body->>H: Verified organization context and the parsed body
                H->>H: Authorize the route permission (ADR 0004)
                alt The role lacks the permission
                    H-->>User: 403 Forbidden
                else Allowed
                    H->>DB: Write or read by the context organization and the resource id
                    DB-->>H: Row, or no row
                    H-->>User: 200 OK, or 404 when the resource belongs to another organization
                end
            end
        end
    end

    Note over User,H: Control, a stranger at the preHandler stage: the body is parsed and validated first, so a stranger who sends malformed JSON gets 400, not 404, and learns that the organization exists
```

- **Caused by:** candidate amendment A14 of the project brief, status "ready to apply" after the runnable spike (sub-step G), applied in the amendments pass of 2026-10-23.
- **The original text and the original sequence diagram above are unchanged.**
