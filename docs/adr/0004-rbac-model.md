# ADR 0004: RBAC model

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

Once the app knows who someone is (ADR 0003) and which organization they belong to (ADR 0002), it must decide what they may do. This ADR chooses how permissions are modelled and enforced.

Constraints from earlier ADRs and the brief:

- **ADR 0002:** the role lives on `memberships` and is read from the database on every request. The last owner of an organization can never be demoted, removed or leave.
- **ADR 0003:** sessions are identity-only, so a role is never trusted from a cookie or token.
- **ADR 0001:** authorization ("may this member do X?") and scoping ("which rows?") are two separate checks, and both are always required.
- **Brief:** core RBAC uses a fixed role set. Custom roles are an optional stretch.

Everyday analogy: badges in an office building.
- Fixed roles in code are a few pre-printed badge colours that every door reader already knows.
- Roles in the database are a badge printer where an admin designs new badge types.
- A policy engine is a security guard with a rulebook who judges each person, door and situation.
Whichever is used, a door should check what a badge **may do**, not what colour it is.

## Options

### Option A: Fixed roles + permission matrix in code
- How it works: `memberships.role` is one of a fixed set. A single file maps each role to its permissions. One authorization function is used everywhere.
- Pros: smallest design, fully testable, one source of truth; permission changes are visible in code review; teaches the real RBAC ideas (roles, permissions, enforcement points, deny by default, escalation).
- Cons: changing what a role can do needs a deploy; no custom roles per organization; no per-resource rules beyond the single `own` / `any` example below.

### Option B: Roles and permissions tables
- How it works: `roles`, `permissions` and `role_permissions` tables, with `memberships.role_id`. System roles are seeded.
- Pros: data-driven; custom roles are natural; permission changes need no deploy.
- Cons: more tables and tests now; per-organization roles raise tenant-scoping questions; a bad role edit can silently over-grant; needs a role-editing surface; extra effort away from the skills at the centre of this project.

### Option C: ABAC / ReBAC (policy engine)
- How it works: rules are evaluated per user, resource and context (Casbin, Cerbos, OpenFGA, or hand-rolled).
- Pros: most flexible ("share this project with that user", team-based and hierarchical access).
- Cons: biggest concept and tooling load; hard to review; far beyond the current scope.

## Decision

**Option A: fixed roles with a permission matrix in code. The roles are `owner`, `admin`, `member` and `viewer`.**

- **Recommendation at the time:** A, with checks on permissions rather than role names.
- **Strongest argument against:** interviewers often expect `roles`, `permissions` and `role_permissions` tables, and a matrix in code can look hard-coded rather than "real" RBAC. Changing what a role can do needs a deploy, which suits a product with customer-defined roles poorly. If custom roles become core, moving to B is a schema migration, a data backfill, new tenant-scoped tables and a role-editing UI, and every permission test must be reviewed again. The cost is bounded, but it is real.
- **Why we accepted that risk:** A shows the enforcement discipline interviewers actually probe (deny by default, escalation, server as source of truth, tests per role) with the least surface to get wrong. Because every check goes through one authorization function, moving to B changes where the matrix is read from, not the handlers.

### Rules

1. **One authorization function.** All permission checks go through a single function, for example `authorize(user, membership, permission, resource?)`. Handlers never inspect role names (no `role === 'admin'`) and never reimplement checks. Because everything funnels through it, a data-driven role store (Option B) can replace the matrix later **without touching handlers**.
2. **Deny by default.** Unknown roles, unknown permissions and any request the matrix does not explicitly grant are denied. **Every route must declare its policy**: a permission, or an explicit marker for public routes, or an explicit marker for authenticated routes with no organization context. A route with no declared policy is **rejected at runtime, and CI fails** (a test enumerates the route table).
3. **Permissions with an `own` scope.** Permissions are named `resource:action`, and may carry a scope: `project:update:own` and `project:update:any`. The `own` scope is resolved by comparing the resource's creator with the current user. Holding `:any` satisfies an `:own` check. If an `own`-scoped check is made without the resource, it is denied. This is the **single example** of a resource-dependent rule; no general attribute or relationship rules are added.
4. **Role-assignment rules are part of the model.** Roles are ordered `owner` > `admin` > `member` > `viewer`. **Nobody can assign a role above their own.** The last-owner rule from ADR 0002 (no demotion, removal or leaving of the last owner) applies to every role change. The finer admin and owner boundaries are specified in the permission-matrix step (see below), not here.
5. **The UI uses permissions for display only; the server is the source of truth.** The frontend may receive the member's permissions to show or hide buttons, but every request is authorized again on the server. Hiding a control is never a protection.
6. **Authorization and scoping stay separate** (ADR 0001): the authorization function says whether the action is allowed; the scoped data layer says which rows can be touched. A role in organization A grants nothing in organization B.
7. **Roles are database-constrained.** `memberships.role` accepts only the four known values, enforced by the database (an enum or a `CHECK`, which follows the migration tooling chosen in ADR 0007). Adding a role is a migration plus a matrix change.
8. **Projects record their creator.** To support the `own` scope, `projects` gets a non-null, never-changing `created_by_user_id` referencing `users`. This extends the demo domain in the brief.
9. **`own` applies to single-resource actions only.** List and bulk endpoints are authorized with `:any` permissions only; `own` is never used to filter lists after the fact.

### Permission-matrix step (authorization foundation, start of the Teams phase)

The concrete role-to-permission matrix, the admin and owner boundaries, and the rest of the role-assignment rules are designed in the **authorization foundation** step, which comes right after the audit foundation and before orgs-and-invites. The matrix is exported as data with a snapshot test, and **the owner approves it at that step**.

### Confirmed defaults (to be approved in the matrix step)

- **Billing and subscription management is owner-only.**
- **Admins manage only members and viewers.** Only an owner can grant, revoke or change `owner`, and admins cannot manage other admins.
- **Role changes are audit events** (what is recorded is decided in ADR 0010).
- **`viewer` is read-only in every area.**
- Rule 9 (list and bulk endpoints use `:any` permissions only) is confirmed.

### When B or C would be the right call instead

- **B (roles and permissions tables):** customers need to **define their own roles**; enterprise buyers ask for a role-admin UI; permissions need to change **without a deploy**; the number of roles grows beyond a handful. Cost of switching: new tenant-scoped tables, a backfill from `memberships.role` to `role_id`, a role-editing surface, and a re-review of permission tests. The single authorization function limits the change to its data source.
- **C (ABAC / ReBAC):** **per-resource sharing** (share this project with that person), **resource hierarchies** (folders, workspaces, teams), access based on **relationships** ("members of team X can edit projects owned by team X"), or a need to audit policies themselves. Engines such as OpenFGA suit relationships; Cerbos or Casbin suit attribute rules. Cost of switching: a new concept and tooling, plus modelling every resource relationship.

## Consequences

**Easier**
- A small, fully testable, reviewable permission surface.
- One place to read, change and snapshot what each role can do.
- A clear interview story about enforcement, escalation and the migration path to B.

**Harder**
- Permission changes need a deploy and a migration for new roles.
- Every new route must declare a policy; forgetting one fails CI by design.
- Frontend and backend must agree on permission names, which is a small coupling risk (the server remains the source of truth).

**Build order (resolved).** Invites assign roles, so role-assignment rules exist from the first invite. The **authorization foundation** (roles on memberships, the authorization function, the permission matrix, the route registry and the deny-by-default CI test) therefore ships at the start of the Teams phase, right after the audit foundation and before orgs-and-invites. Member management and invites are built behind it from day one. The owner approves the matrix at that step.

**Known gaps (named, not hidden)**
- **Re-joining (accepted, documented, not fixed):** a person removed from an organization (ADR 0002 hard-deletes the membership) who later re-joins regains `own` rights on projects they created before, because `created_by_user_id` still points at them. "Transfer or reassign a removed member's projects" is on the optional stretch list in the brief.
- No custom roles, no per-resource sharing, no teams. These are named as extensions, not built.
- `project:update:own` is the only resource-dependent rule. Anything richer would be a move to Option C.
- ADR 0001's ER diagram shows `projects` without `created_by_user_id`. It is an accepted ADR and is left unchanged, and this ADR's ER diagram carries the new column.

**Required tests** (`CLAUDE.md` rule 6)
- **Matrix:** a parameterized test over every role × every permission asserts the exact allow or deny result, and a snapshot of the exported matrix makes any permission change deliberate.
- **Deny by default:** an unknown role, an unknown permission and an empty permission set are all denied. A test enumerates the route table and fails if any route lacks a declared policy; a deliberately undeclared route fixture is rejected at runtime.
- **Own vs any:** a member can update their own project but not another member's; an admin can update any project; a viewer can update none; an `own`-scoped check with no resource is denied.
- **Scoping stays separate:** an owner in organization A gets 404 or 403 for organization B's projects on every action (overlaps the ADR 0001 tests).
- **Escalation:** a member cannot assign `admin` or `owner`; an admin cannot assign `owner`; nobody can assign a role above their own. Per the confirmed defaults (finalized in the matrix step), an admin cannot change or remove another admin or an owner.
- **Last owner:** demoting the last owner is rejected through the role-change path (ADR 0002 rule), including under concurrent requests.
- **Freshness:** a role change or removal takes effect on the very next request with the same session (ADR 0002 and 0003).
- **Server is the source of truth:** a request for an action whose button the UI hides still returns 403.
- **No role-name checks outside the authorization module:** a lint rule (tool chosen in ADR 0007 and 0008) fails on role-name comparisons in handlers.
- **Database constraint:** inserting a role outside the four values fails at the database level.

## Diagram

Decision flow (source: [docs/diagrams/0004-rbac-decision.mmd](../diagrams/0004-rbac-decision.mmd)):

```mermaid
flowchart TD
    Q{"How are permissions decided?"}
    Q --> A["A. Fixed roles +<br/>permission matrix in code"]
    Q --> B["B. Roles and permissions<br/>in database tables"]
    Q --> C["C. ABAC / ReBAC<br/>policy engine"]

    A ==>|"chosen (ADR 0004)"| D["Roles: owner, admin, member, viewer<br/>one authorize function, deny by default<br/>own vs any scope for projects<br/>UI shows, server decides"]
    B -.->|"revisit if"| RB["Customers must define their own roles,<br/>or permissions change without a deploy"]
    C -.->|"revisit if"| RC["Per-resource sharing, resource hierarchies,<br/>team-based or relationship-based access"]

    D -.->|"bounded migration"| B

    classDef chosen stroke-width:3px
    class A chosen
```

Authorization of one request (source: [docs/diagrams/0004-authorization-sequence.mmd](../diagrams/0004-authorization-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor User as Browser
    participant API
    participant Authz as Authorization function
    participant DB as PostgreSQL

    User->>API: Update a project in an org (cookie and CSRF defence)
    API->>API: Route declares permission project:update (no declaration means rejected)
    API->>DB: Resolve session to user (ADR 0003)
    API->>DB: Select membership where organization_id and user_id (ADR 0002)
    DB-->>API: Membership with role, or no row
    alt No membership row
        API-->>User: 403 Forbidden (fail closed)
    else Member
        API->>DB: Load the project through the scoped layer (organization_id)
        DB-->>API: Project with created_by_user_id, or not found
        API->>Authz: authorize(user, role, project:update, project)
        alt Role has project:update:any
            Authz-->>API: Allow
        else Role has project:update:own and project creator is this user
            Authz-->>API: Allow
        else Neither, or the resource is missing for an own-scoped check
            Authz-->>API: Deny (default)
        end
        alt Allowed
            API->>DB: Update the project (scoped by organization_id)
            API-->>User: 200 OK
        else Denied
            API-->>User: 403 Forbidden
        end
    end
```

Data shape (source: [docs/diagrams/0004-rbac-er.mmd](../diagrams/0004-rbac-er.mmd)). Column types are placeholders.

```mermaid
erDiagram
    USERS ||--o{ MEMBERSHIPS : "has"
    ORGANIZATIONS ||--o{ MEMBERSHIPS : "has"
    ORGANIZATIONS ||--o{ PROJECTS : "owns"
    USERS ||--o{ PROJECTS : "created"

    USERS {
        uuid id PK
        text email "global (ADR 0002)"
    }
    ORGANIZATIONS {
        uuid id PK
        text name
    }
    MEMBERSHIPS {
        uuid id PK
        uuid organization_id FK "NOT NULL"
        uuid user_id FK "UNIQUE (organization_id, user_id)"
        text role "database-enforced: owner, admin, member or viewer"
    }
    PROJECTS {
        uuid id PK
        uuid organization_id FK "NOT NULL"
        text name
        uuid created_by_user_id FK "NOT NULL, never changes, drives the own scope"
    }
```

## How I'd explain this in an interview

"Each membership has one of four fixed roles, and a single permission matrix in code maps roles to permissions. Every check goes through one authorization function, and handlers ask for permissions like `project:update`, never role names, so I could swap the matrix for database tables later without touching handlers. It's deny by default: every route must declare its policy, and CI fails if one doesn't. For the one resource-dependent rule I support an `own` scope: a member can update projects they created, an admin can update any. Role assignment is part of the model: nobody can assign a role above their own, and the last owner can never be demoted. The UI only uses permissions to show or hide controls; the server re-checks everything. I chose a matrix over roles tables because it's the smallest design I can test exhaustively, and I know when I'd move to tables: customer-defined roles or permissions that change without a deploy. If the product needed sharing or hierarchies, that's a policy engine."

**Περίληψη:** Επιλέξαμε σταθερούς ρόλους (owner, admin, member, viewer) με μήτρα δικαιωμάτων σε κώδικα και μία συνάρτηση authorization που χρησιμοποιούν όλοι οι handlers, χωρίς έλεγχο ονομάτων ρόλων. Ισχύει deny by default, με υποχρεωτική δήλωση πολιτικής ανά route (αλλιώς αποτυγχάνει το CI), scope `own` και `any` για τα projects, κανόνες ανάθεσης ρόλων (κανείς δεν δίνει ρόλο ανώτερο από τον δικό του) και server ως πηγή αλήθειας, ενώ το UI δείχνει μόνο τα δικαιώματα. Οι πίνακες ρόλων (B) ή policy engine (C) ταιριάζουν αν χρειαστούν custom ρόλοι ή κοινή χρήση ανά resource.

## Amendments

### 2026-10-21: the role column is created with `memberships` in the data-and-tenancy step

- **What changed:** this ADR's "Build order (resolved)" lists "roles on memberships" as part of the authorization foundation. In the revised build order, the `memberships` table is created in the data-and-tenancy step and includes its `role` column with the four-value database constraint (rule 7). The authorization foundation still adds the permission matrix, the authorization function, the route registry and the deny-by-default CI test, and still ships after the audit foundation and before orgs and invites.
- **Caused by:** the consistency review (`docs/adr-consistency-review.md`, section 7) and the build-order resolution in the project brief.
- **The original text above is unchanged.**

### 2026-10-21: no membership row gives 404, a missing permission gives 403

- **What changed:** the authorization sequence diagram shows "403 Forbidden (fail closed)" for "No membership row", and the "Scoping stays separate" test accepts "404 or 403". ADR 0011 decides that a user with no membership (a non-member, or an unknown organization) gets the same **404**, and a member who lacks the permission gets **403**. So the "Scoping stays separate" test now expects 404 for another organization's resources. Deny by default and the rest of the model are unchanged.
- **Caused by:** ADR 0011 (active organization selection).
- **The original text and the diagram above are unchanged.**

### 2026-11-17: the permission matrix, `authorize` and the role-assignment rules (authorization foundation, stop 1)

- **What changed:** the step this ADR left open ("Permission-matrix step") is built. The matrix the owner approved (decision D3, brief note N297) is data in `packages/shared/src/authorization.ts`, together with `authorize`, the one authorization function of rule 1, and the role-assignment rules of rule 4. The lint ban of "Required tests" (no role compared by name outside the authorization module) is `authz:role-name`. The handlers, the route registry and the organization group that call `authorize` come in the next stops of the same step (ADR 0011 amendment of stop 2).
- **The matrix** (✓ allowed, — denied; `own`: the resource's `created_by_user_id` is the caller; holding `:any` satisfies `:own`):

  | Permission | owner | admin | member | viewer |
  |---|---|---|---|---|
  | `project:read` (lists use it, rule 9) | ✓ | ✓ | ✓ | ✓ |
  | `project:create` | ✓ | ✓ | ✓ | — |
  | `project:update:any` | ✓ | ✓ | — | — |
  | `project:update:own` | ✓ (through any) | ✓ (through any) | ✓ | — |
  | `project:delete` (`any` only: rule 3 allows one `own` rule) | ✓ | ✓ | — | — |
  | `member:read` | ✓ | ✓ | ✓ | ✓ |
  | `member:update_role` | ✓ | ✓ † | — | — |
  | `member:remove` | ✓ | ✓ † | — | — |
  | `member:leave` (oneself; the last-owner rule applies) | ✓ | ✓ | ✓ | ✓ |
  | `invitation:read` | ✓ | ✓ | — | — |
  | `invitation:create` | ✓ | ✓ † | — | — |
  | `invitation:revoke` | ✓ | ✓ † | — | — |
  | `settings:read` | ✓ | ✓ | — | — |
  | `settings:update` (the organization's name) | ✓ | ✓ | — | — |
  | `organization:delete` | ✓ | — | — | — |
  | `billing:manage` (owner only, confirmed default) | ✓ | — | — | — |
  | `audit:read` (ADR 0010: admins and owners only) | ✓ | ✓ | — | — |

  † The role-assignment rules: an admin acts only on members and viewers and grants only `member` or `viewer`; only an owner grants, revokes or changes `owner` and acts on admins; nobody grants a role above their own.
- **How `authorize` decides** (the diagram below): an unknown permission or an unknown role is denied (own-property checks, so `__proto__` or `constructor` is unknown, not inherited). An unscoped or `:any` permission is allowed when the role lists it, and a resource passed with it changes nothing. **An `:own` check without the resource is denied for every role, the owner included:** rule 3 says so without exception, and it makes a handler load the resource before it asks. With the resource, the `:any` twin allows it; otherwise the role must list `:own` and the creator must equal the actor's user id (both non-empty strings, compared exactly). The matrix is frozen to its last array, so nothing can add a permission at run time. `authorize` is built by `createAuthorizer(matrix)`: a test builds one over an empty matrix (rule 2's "empty permission set"), and a move to option B changes only where that matrix comes from.
- **How the role-assignment rules decide:** `mayInvite`, `mayRevokeInvitation`, `mayChangeRole` (act on the current role, grant the new one) and `mayRemoveMember` first ask the matrix for the action's permission, then check a frozen reach table (`ROLE_ASSIGNMENT`), and then, independently of that table, that neither the target role nor the new role is above the actor's own. The rank check is proven on its own by a test that feeds an over-granting table. Three readings of the approved text, written down so they can be corrected: **(1)** an admin revokes only invitations for `member` or `viewer` ("acts only on members and viewers"); **(2)** an admin cannot change their own role through `member:update_role` (they act only on members and viewers), and leaves with `member:leave`; **(3)** an owner may act on another owner. Acting on oneself and the last owner (ADR 0002) need the organization's data and are enforced in the orgs-and-invites step.
- **The lint ban** (`authz:role-name`, `eslint-rules/role-name.js`, its own block in `eslint.config.js` so no profile block replaces it, like note N121): in every code file except `packages/shared/src/authorization.ts` (an exact path) and the test files, it flags a role name (one of the four, as a string or a template without expressions) or a role value (an identifier or property named `role` or ending in `Role`) on either side of `==`, `===`, `!=` or `!==`, in a `case` or a `switch` discriminant, in `Object.is`, and as an argument of `includes`, `indexOf`, `lastIndexOf` or `has` or an element of the array they are called on. A role value compared with `null` or `undefined` is not flagged. **Known gaps:** a role value under another name, a lookup keyed by role, a regex or `startsWith`; their second guard is that permissions only come from `authorize`, whose test pins every cell. A role name compared with something that is not a role (`kind === "member"`) is flagged and must be reworded (there is no inline exception, note N26).
- **Tests:** `packages/shared/src/authorization.test.ts`, 341 tests: the matrix by hand, compared cell by cell with `authorize` for every role by every permission with no resource, the actor's own and someone else's (204 cells), and printed as a table; the matrix and the reach table pinned; deny by default (unknown roles and permissions, an empty and a partial matrix); own vs any; every invitation, revocation, removal and the 64 role changes; escalation. `tools/test/role-name-rule.test.ts` (28) and the fixtures of `tools/test/lint-boundaries.test.ts` for the lint ban. Both new files are protected suites.
- **Caused by:** the authorization foundation's plan and decision D3 (brief notes N296 to N298).
- **The original text and the diagrams above are unchanged.**

Decision flow of `authorize` and of the role-assignment rules (source: [docs/diagrams/0004-authorize-decision.mmd](../diagrams/0004-authorize-decision.mmd)):

```mermaid
flowchart TD
    subgraph AUTH["authorize(actor, permission, resource?)"]
        A0(["A permission check"]) --> A1{"Permission one of the 17 known?"}
        A1 -->|no| DENY1["Deny"]
        A1 -->|yes| A2{"Role one of the four,<br/>and listed in the matrix?"}
        A2 -->|no| DENY1
        A2 -->|yes| A3{"Scoped :own?"}
        A3 -->|"no (unscoped or :any)"| A4{"Role lists it?"}
        A4 -->|yes| ALLOW1["Allow<br/>(a resource passed is ignored)"]
        A4 -->|no| DENY1
        A3 -->|yes| A5{"Resource given?"}
        A5 -->|"no, for every role"| DENY1
        A5 -->|yes| A6{"Role lists the :any twin?"}
        A6 -->|yes| ALLOW1
        A6 -->|no| A7{"Role lists :own, and<br/>created_by_user_id is the actor?"}
        A7 -->|yes| ALLOW1
        A7 -->|no| DENY1
    end

    subgraph ASSIGN["mayInvite / mayRevokeInvitation / mayChangeRole / mayRemoveMember"]
        B0(["An action on someone's role"]) --> B1{"Actor's role holds the action's permission<br/>(invitation:create, invitation:revoke,<br/>member:update_role, member:remove)?"}
        B1 -->|no| DENY2["Deny"]
        B1 -->|yes| B2{"Target role and new role<br/>not above the actor's own?"}
        B2 -->|no| DENY2
        B2 -->|yes| B3{"Reach table: acts on the target role,<br/>grants the new role?<br/>owner: every role; admin: member, viewer;<br/>member and viewer: none"}
        B3 -->|no| DENY2
        B3 -->|yes| ALLOW2["Allow<br/>(the last-owner rule needs data:<br/>orgs-and-invites step)"]
    end

    MATRIX[("PERMISSION_MATRIX<br/>frozen data, 4 roles x 17 permissions")] -.-> A2
    MATRIX -.-> B1
    LINT["Lint authz:role-name:<br/>no role compared by name<br/>outside authorization.ts"] -.-> AUTH
```

**Περίληψη:** η μήτρα δικαιωμάτων που ενέκρινε ο owner υλοποιήθηκε ως δεδομένα, μαζί με τη μία συνάρτηση `authorize` και τους κανόνες ανάθεσης ρόλων. Ό,τι δεν είναι γνωστό απορρίπτεται· ένας έλεγχος `own` χωρίς το resource απορρίπτεται για κάθε ρόλο· κανείς δεν δίνει ρόλο πάνω από τον δικό του, ακόμη κι αν ο πίνακας το επέτρεπε. Ένας κανόνας lint απαγορεύει τη σύγκριση ονομάτων ρόλων έξω από το authorization module.

### 2026-11-24: two new permissions, `organization:read` (D10) and `member:read_email` (D13) (orgs-and-invites stop 5)

- **What changed** (ADR 0014 D10 and D13; brief notes N325 and N364 to N370): the matrix goes from 17 to 19 permissions; the cell-by-cell test now has 228 cells (19 by 4 roles by 3 contexts) and pins the exported matrix.
  - **`organization:read`, all four roles.** It is the permission of `GET …/membership`, which returns the caller's role and the permissions `authorize` grants it, so the app shell does not depend on `member:read`.
  - **`member:read_email`, owner and admin**, the roles that manage members. The member list returns `userId`, `name`, `role` and `joinedAt` to every member, and adds `email` only when `authorize(viewer, "member:read_email")` grants it. The `email` key is absent otherwise, not empty.

| permission | owner | admin | member | viewer |
|---|---|---|---|---|
| `member:read_email` (D13) | ✓ | ✓ | — | — |
| `organization:read` (D10) | ✓ | ✓ | ✓ | ✓ |

- **Both are reads**, so ADR 0004's confirmed default "the viewer holds nothing but reads and leaving" still holds.
- **Where the decision is made** (the owner's decision at stop 5, N365): the member list and the membership answer are built by `memberListView` and `membershipView` in `packages/shared`.
  - The address rule is `authorize` on the permission, never a comparison of role names.
  - No file of `apps/*/src` reads a role: the guard of `tools/src/policy/authorization-reach.ts` sees `.role`, and since this stop a destructured `role` too.
  - An exhaustive test runs every role by every view.
- **The diagram** (source: [docs/diagrams/0004-member-email-decision.mmd](../diagrams/0004-member-email-decision.mmd)):

```mermaid
%% ADR 0004 amendment of 2026-11-24 (orgs-and-invites stop 5; D10 and D13): who sees what of the member list and of the caller's membership.
%% Source of the diagram embedded in docs/adr/0004-rbac-model.md (its amendment of 2026-11-24). Keep the copies in sync.
flowchart TD
    REQ(["GET …/members or GET …/membership"]) --> HOOK{"The group's hook: a member,<br/>and the route's ONE permission<br/>(member:read, organization:read: every role)"}
    HOOK -->|"stranger"| N404["404, identical for every stranger"]
    HOOK -->|"passes"| WHICH{"which route"}
    WHICH -->|"…/membership (D10)"| MV["membershipView(context): the organization, the role,<br/>PERMISSIONS.filter(authorize): what this role holds"]
    WHICH -->|"…/members"| D13{"authorize(viewer, member:read_email)<br/>(D13: owner and admin)"}
    D13 -->|"yes"| WITH["each member: userId, name, role, joinedAt, email"]
    D13 -->|"no"| WITHOUT["each member: userId, name, role, joinedAt<br/>(the email KEY is absent, not empty)"]
    NOTE["Built in packages/shared (memberListView, membershipView): no file of apps/*/src reads a role,<br/>and the decision is the permission, never a role name (the owner's decision N365)"]
    WITHOUT ~~~ NOTE
    classDef deny fill:#fde2e2,stroke:#c9141e,color:#1d1d1f
    class N404 deny
```

- **Caused by:** ADR 0014 D10 and D13, the instruction for orgs-and-invites stop 5 (brief note N364).
- **Περίληψη:** δύο νέα δικαιώματα: `organization:read` για όλους τους ρόλους και `member:read_email` μόνο για owner και admin. Η απόφαση για το email παίρνεται από το `authorize`, ποτέ από το όνομα του ρόλου.

**The original text above is unchanged.**
