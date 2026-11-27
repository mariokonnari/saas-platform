# ADR 0015: Projects and the audit log's screen

- **Status:** Accepted
- **Date:** 2026-11-27

## Context

The last step of the Teams phase builds the API and the screens of two things that already exist in the data layer: **projects** (the tenant-owned demo resource, ADR 0001; the table since the data foundation, its three audited writes since the audit foundation's stop 4) and **the audit log's read** (`GET /organizations/:organizationId/audit-events`, built in the authorization foundation's stop 3, N297). No table is created (the brief's "Tables by step").

Everyday analogy: a shared workshop. Every member may see every workbench (`project:read`), and anyone but a visitor may set up a new one (`project:create`). You may relabel your own bench; a supervisor may relabel or clear away any bench (`project:update:own`, `:any`, `project:delete`, ADR 0004). The logbook at reception (the audit log) records who did what by badge number only, never by the bench's label, so it can be shown to the supervisors without copying labels into a book that is kept for a year.

What makes this step more than plumbing:

1. **Renaming is the first own-scoped route.** ADR 0004 rule 3: `authorize` without the resource refuses an `:own` permission to every role, so the group's hook can only ask the weaker question ("could this role ever rename a project?", `holdsAtSomeScope`), and the handler must ask the real one with the row it loaded. Decision D5 of the authorization foundation built a runtime guard (`ownershipGuard`) that turns a success that never asked into a 500; its stated limit is that it proves the question was asked, not that the right row was passed (the landing row of N308).
2. **The audit log records a project by id only** (ADR 0010 rule 14: no name in an event). The screen must still tell an owner which project an event is about.
3. **Some details of the data layer were left for this step:** `projects.get` and `projects.list` are the last two entries of the frozen list of unwrapped query functions; `projects.rename` sets `updated_at` from the application's clock (landing row of N197).

The decisions were made by the owner on 2026-11-27 (brief, note N398), from the options of the plan (note N397). D0 (the housekeeping pull request) and D1 (the browser suite's rate-limit ledger) are test and process decisions, recorded in the brief only.

## Options

### D2: where a rename's `updated_at` comes from

#### Option A: the database's `now()`
- How it works: the update sets `updated_at` with `now()` through Drizzle's `sql` tag; the file gains a registered exception (the exceptions register), as the auth repositories have.
- Pros: one clock for every timestamp of the row (`created_at` defaults to `now()`); no skew between API instances; the same rule as the auth tables (ADR 0013).
- Cons: a raw-SQL exception for a column that is only displayed.

#### Option B: record that a project's `updated_at` is informational
- How it works: keep `new Date()`, and state the limit.
- Pros: no code and no exception.
- Cons: two clocks on one row; with more than one instance, `updated_at` can be earlier than `created_at`.

### D3: a rate limit on project writes

#### Option A: one per-user bucket, `project-write-user`, 120 an hour, on create, rename and delete
- How it works: the bucket of ADR 0013 D4, keyed by the user, declared on the three routes' `rateLimit`.
- Pros: every write records an event, and nothing else bounds how fast a member can fill the audit log with renames; usage limits (the next stage) will cap how many projects exist, not how often they change.
- Cons: the number is a guess with no traffic data; one more bucket and its tests.

#### Option B: none until the hardening step
- Pros: nothing to build now. Cons: the audit log can be flooded by one member until then.

### D4: how the audit screen names a project

#### Option A: the kind and a short id
- Pros: nothing to load. Cons: an owner cannot tell which project without a second lookup.

#### Option B: the screen also loads the projects list and names a project by id
- How it works: the audit screen loads `GET …/projects` (every holder of `audit:read`, owners and admins, holds `project:read`) and shows the project's **current** name, or the words "a deleted project" when the id is not in the list.
- Pros: `scope.audit.list` stays untouched (its statement count, keyset plan and lock proofs stand); no name enters the log; one more read the screen already has a route for.
- Cons: the name is the current one, so both sides of a rename show the new name; it relies on the list being complete, which is true only while the list is unpaged (D5).

#### Option C: the audit read returns the project's current name through a LEFT JOIN
- Pros: one read, decided on the server; works with a paged list.
- Cons: changes a protected, carefully proven read (statement count, plan, the locks it takes); still the current name, not the historical one.

#### Option D: record the name in the event's metadata at write time
- Pros: the historical name. Cons: reverses rule 14; a name may hold personal data and erasure does not reach metadata.

### D5: paging the projects list

#### Option A: unpaged, ordered by `created_at` then `id`, as a stated limit
- Pros: simple; it makes D4 = B complete. Cons: "what about 10,000 projects?" has a policy answer (usage limits cap the count) and not an engineering one.

#### Option B: keyset paging now
- Pros: the engineering answer. Cons: built before any plan limit says how many projects exist; it breaks D4 = B.

## Decision

- **D2 = A:** the database's `now()`, with its registered exception and a test that moves the process clock and compares with the database.
- **D3 = A:** `project-write-user`, 120 an hour, keyed by the user, on `POST`, `PATCH` and `DELETE`.
- **D4 = B (the owner changed the recommendation from C):** the audit screen loads the projects list and names a project by id: its current name, or "a deleted project". `scope.audit.list` stays untouched. **Trigger for C:** the projects list becomes paged, so it is no longer complete (a landing row in the brief).
- **D5 = A:** unpaged, a stated limit.

**The routes**, all in the organization group (`policy: "organization"`; ADR 0011):

| Route | Permission | Who may (ADR 0004 matrix) | Answers besides 401, the one 404, the one 403 |
|---|---|---|---|
| `GET /projects` | `project:read` | every role | 200 `{ projects }` |
| `POST /projects` | `project:create` | owner, admin, member | 201; 400; 409 `project_name_taken`; 429 |
| `GET /projects/:projectId` | `project:read` | every role | 200; 404 (also another tenant's id) |
| `PATCH /projects/:projectId` | `project:update:own`, `ownership: "resource"` | the creator if a member; any for admin and owner | 200; 400; 404; 409; 429 |
| `DELETE /projects/:projectId` | `project:delete` | admin, owner | 204; 404; 429 |

**The own-scoped rename** (the sequence below): the hook admits the role by `holdsAtSomeScope`, so a viewer gets 403 before any project is read; the handler, in one transaction of the organization scope, reads the row (404 when it is not this organization's), calls `authorizeOwnedResource(request, row)` (403 when it says no, nothing written), and only then renames. `created_by_user_id` cannot change (the runtime role may update only `name` and `updated_at`), so the input of the check cannot change between the check and the write. A member gets 403 on another member's project and 404 on an id that does not exist; that is not an existence oracle, because `project:read` lists every project to them.

**What each row offers is computed on the server** (the ADR 0014 amendment of 2026-11-26, the pattern of orgs-and-invites stop 6b): `projectView(row, viewer)` in `packages/shared` returns `id`, `name`, `createdAt`, `updatedAt`, `createdByYou`, `canRename` and `canDelete`, each decided by `authorize` with the row, never by a role name. This is display data, not a filter: the list is authorized by `project:read` alone (ADR 0004 rule 9).

- **Recommendation at the time:** D2 A, D3 A, D4 C, D5 A.
- **Strongest argument against the chosen options:** D4 = B couples the audit screen to the projects list and to D5: the day the list is paged, every project the first page does not hold would read "a deleted project", a wrong statement on an audit screen. The trigger row makes that day a decision, not an accident.
- **Why we accepted that risk:** it keeps the audit read, the most carefully proven statement of the audit foundation, untouched for a display concern, and the condition that would break it is named and recorded.

## Consequences

- **Easier:** the first own-scoped route proves D5's guard on a real resource; the screens follow patterns that exist (the permission list for page-level controls, server-computed actions per row, the 404 probe rule of stop 6a).
- **Harder:** every write route of projects now declares a rate limit; the audit screen makes two reads.
- **Known risks and limits:** a project's name is unique per organization **case-sensitively** ("Alpha" and "alpha" may both exist); the list is unpaged (D5); the audit screen shows current names only (D4); a member demoted during one request can still complete that request's rename (the context lives one request, ADR 0011); a removed member who re-joins regains own rights over projects they created (ADR 0004, accepted); row actions are as fresh as the last read, and the server's 403 is the backstop.
- **Required tests:** every route as every role with its negative control, through real HTTP and real sessions; a member renaming another member's project gets 403 and the row and the log are unchanged, the same member renames their own (control), an admin and an owner rename any, and a failure forced right after the check leaves no write; the generated cross-tenant attacks cover the five routes, plus B's project id on A's path for `GET`, `PATCH` and `DELETE` (the one 404, B's row unchanged); one event per write and none for a refused one; the exhaustive view test of `projectView`, every viewer role by creator or not, written by hand; the screens hide what the server refuses, each display test beside the server's refusal; "details expired" and "a deleted project" in words; mutation proofs of the real files.

## Diagram

The own-scoped rename (source: [docs/diagrams/0015-project-rename-sequence.mmd](../diagrams/0015-project-rename-sequence.mmd)):

```mermaid
%% ADR 0015 (2026-11-27): renaming a project, the first own-scoped route (project:update:own; ADR 0004 rules 3 and 8; decision D5 of the authorization foundation, N297).
%% Source of the diagram embedded in docs/adr/0015-projects-and-audit-screen.md. Keep the two in sync.
sequenceDiagram
    autonumber
    actor P as Person (browser)
    participant H as Organization group hook (preParsing)
    participant R as PATCH /projects/:projectId handler
    participant DB as Data layer (organization scope, one transaction)
    participant G as ownershipGuard (onSend)
    P->>H: PATCH name, session cookie, CSRF token
    Note over H: root guards ran first: CSRF, then the session (401 if none)
    H->>DB: verifyMembership(user, path organization)
    alt no membership, unknown organization or malformed id
        H-->>P: 404, the body of an unknown route
    else member
        Note over H: holdsAtSomeScope(role, project:update:own)<br/>viewer: no, member: yes (own), admin and owner: yes (any)
        alt viewer
            H-->>P: 403, one fixed body
        else member, admin or owner
            H->>R: request.organization = the context, for this request only
            R->>R: parse the body (400) and the id (404)
            R->>DB: rate limit project-write-user (429), then withOrganization
            DB->>DB: projects.get(id), restricted by organization first
            alt no such project in this organization (another tenant's id included)
                R-->>P: 404
            else the row
                R->>R: authorizeOwnedResource(request, row)<br/>authorize(context, project:update:own, created_by_user_id)
                alt a member and another member's project
                    R-->>P: 403, nothing written, no event
                else allowed
                    R->>DB: projects.rename(id, name, audit)<br/>updated_at = now(), event project.renamed (ids only)
                    alt the name is taken in this organization (23505)
                        R-->>P: 409 project_name_taken, the transaction rolled back
                    else renamed
                        DB-->>R: the row, committed
                        R->>G: 200 with projectView(row, context)
                        Note over G: a success of an own-scoped route that never asked<br/>authorizeOwnedResource becomes a 500
                        G-->>P: 200 {id, name, createdByYou, canRename, canDelete, ...}
                    end
                end
            end
        end
    end
```

What a row and the page offer, and how the audit screen names a project (source: [docs/diagrams/0015-project-controls-decision.mmd](../diagrams/0015-project-controls-decision.mmd)):

```mermaid
%% ADR 0015 (2026-11-27): what a project row offers, and how the audit screen names a project (D4 = B). The server decides every flag; the web only displays it.
%% Source of the diagram embedded in docs/adr/0015-projects-and-audit-screen.md. Keep the two in sync.
flowchart TD
    subgraph ROW["A project row: projectView(row, viewer) in packages/shared, on the server"]
        direction TB
        V["viewer = the request's context"] --> C1{"authorize(viewer,<br/>project:update:own,<br/>{ createdByUserId })?"}
        C1 -->|"yes: admin or owner (any),<br/>or the member who created it"| R1["canRename: true<br/>the rename form is rendered"]
        C1 -->|no| R0["canRename: false<br/>the form is HIDDEN, not disabled<br/>(design principles section 6)"]
        V --> C2{"authorize(viewer,<br/>project:delete)?"}
        C2 -->|yes: admin or owner| D1["canDelete: true<br/>danger button, alert dialog<br/>that starts on Cancel (R25)"]
        C2 -->|no| D0["canDelete: false<br/>hidden"]
        V --> C3{"created_by_user_id<br/>= viewer?"}
        C3 -->|yes| B1["createdByYou: true<br/>the badge: Created by you"]
        C3 -->|no| B0["no badge"]
    end
    subgraph PAGE["Page-level controls: GET .../membership permissions, read through can()"]
        direction TB
        P1{"project:create?"} -->|yes: owner, admin, member| N1["'New project' shown"]
        P1 -->|no: viewer| N0["hidden"]
        P2{"audit:read?"} -->|yes: owner, admin| A1["'Audit log' in the navigation"]
        P2 -->|no: member, viewer| A0["no entry point; a typed URL<br/>gets the no-access state,<br/>the route answers 403"]
    end
    subgraph AUDIT["A project as an audit target (D4 = B): ids only in the log (ADR 0010 rule 14)"]
        direction TB
        T["target.type = project, target.id"] --> T1{"the id in the projects list<br/>(GET .../projects, complete<br/>because it is unpaged, D5)?"}
        T1 -->|yes| T2["its CURRENT name"]
        T1 -->|no| T3["'a deleted project'"]
        T2 -.-> TR["trigger for option C: the projects list<br/>becomes paged, so the list is no longer complete"]
        T3 -.-> TR
    end
    S["The server refuses what the screens hide:<br/>403 for a role without the permission, tested beside each display test"]
    ROW --> S
    PAGE --> S
```

## How I'd explain this in an interview

"Projects were my first resource where permission depends on the row: a member may rename only what they created. My route gate can't know that before loading the project, so it asks a weaker question first (could this role ever rename?) and the handler asks the real one with the loaded row, before it writes. A guard turns any success that skipped that question into a 500, and a test proves a member gets 403 on someone else's project. The screens never read a role: the server sends each row's actions. For the audit log I record ids only, so the screen names a project by looking it up in the current list, which is complete because the list isn't paged. I wrote down that paging it is the moment to move the name lookup into the server."

**Περίληψη (Greek summary):** Η μετονομασία project είναι η πρώτη διαδρομή όπου η άδεια εξαρτάται από τη γραμμή: το hook ρωτά αν ο ρόλος θα μπορούσε ποτέ, και ο handler ρωτά με το project που φόρτωσε, πριν γράψει. Το `updated_at` παίρνει το ρολόι της βάσης, οι εγγραφές έχουν όριο 120 την ώρα ανά χρήστη, η λίστα μένει χωρίς σελιδοποίηση, και η οθόνη του audit ονομάζει ένα project από την τρέχουσα λίστα («a deleted project» αν λείπει)· όταν η λίστα αποκτήσει σελίδες, η ονομασία περνά στον server (επιλογή C).
