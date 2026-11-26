# ADR 0014: Organizations and invitations: memberships, the last owner, invitation tokens and the first tenant job

- **Status:** Accepted
- **Date:** 2026-11-20

ADR 0002 decided the data model (global users, memberships carrying the role, invitations as a separate tenant-owned table) and left four things to this step: the mechanism of the last-owner rule (rule 9, "decided in the orgs phase"), the member list's field allowlist (rule 4, "defined with the members API"), the invitations table, and how an invited person joins. ADR 0004's matrix (amendment of 2026-11-17) left self-actions and the last owner to this step. ADR 0005 designed the tenant `JobContext` and left it to "the first real tenant job". This ADR decides them. The plan was presented on 2026-11-20 with options and the strongest argument against each recommendation; the owner approved it with the answers recorded below (brief notes N322 to N326). The visual identity (the plan's D1) is an ADR 0009 amendment, written in stop 1 when its contrast pairs are measured; the two new permissions (D10, D13) are an ADR 0004 amendment, written in the stop that changes the matrix; TanStack Query (D12) is what ADR 0013 D8 already said ("Query arrives with the first list screen").

## Context

Everyday analogy: a shared office building.
- **The register at the front desk** (memberships) says who works on which floor and who holds which keys. Anyone on the floor can read the list of names, but only the floor managers see everyone's phone number (D13).
- **The last keyholder** (the last owner) cannot hand in their key, because then nobody could ever open the floor again. Two keyholders handing in their keys at the same instant must not both succeed: the desk deals with one floor's key changes one at a time (the organization row lock, D5).
- **An invitation** is a sealed envelope with a one-time key code, posted by a courier (the worker). The desk keeps only a fingerprint of the code (its hash), so a stolen register opens no door. The envelope is addressed to one person (D3), cannot make anyone a floor manager-in-chief (D4), expires in a week, and the courier does not deliver it if the person who sent it has left the building (D15).

Constraints: ADR 0001 (every tenant query is scoped), ADR 0002 rules 4 to 9, ADR 0004 (the matrix and the role-assignment rules), ADR 0005 rules 3, 4 and 8 and its job-context design, ADR 0010 rules 7 to 9, 13 and 15, ADR 0011 rules 6 and 7, ADR 0013 (tokens, enumeration, the lock order, D1 B), `CLAUDE.md` rules 5, 6, 15 and 16, and the brief's exceptions register (rows 8, 10, 11, 12, 23 and 24).

## Options and decisions

Each decision lists the options, the choice, and the **strongest argument against** it.

### D2: how a person with no account joins

- **A. The invitation link counts as proof of the mailbox, and `POST /invitations/register {token, name, password}` creates the account** (chosen). One transaction creates or adopts the user, marks the address verified, stores the credential, inserts the membership and records the event. No session is created: the person logs in next (ADR 0013: no automatic login after a link).
- **B. Sign up first, then reopen the invitation link.** Two emails and two clicks; the link may expire meanwhile.
- **C. Carry the token through sign-up.** Rejected: the secret would wait in the browser across the verification round trip.
- **Strongest argument against A:** a second path that sets a password, register row 12 grows to reach `users`, `auth_tokens` and `user_credentials`, and a token holder learns whether the invited address already has a verified account (the `409 log_in_to_accept`).
- **Why accepted:** the token holder has proven the mailbox, which is exactly what verification proves, and they are the only person who can see the 409; the organization's admins learn nothing (ADR 0002 rule 5 holds at create).
- **The owner's condition: an address with an UNVERIFIED account** (signed up, never verified, no credential: ADR 0013 "an unverified user can do nothing"). **Stated behaviour:** register **adopts** that row. The user id stays, so nothing else that points to it breaks. `email_verified_at` is set, the credential is the invitee's password, and the name becomes the one the invitee typed (whoever signed up first may not be the mailbox's owner: the pre-hijacking class of ADR 0013 D1, so the first name is not trusted). Every live token of that user is deleted in the same transaction, so the old verification email no longer works. The answer is the same `201` as for a brand-new person, so the token holder cannot tell the two cases apart. **Lock order:** the invitation is read with no lock (an unknown token stops before any lock), then the users row is found or inserted by `lower(email)` and locked, then `auth_tokens` and `user_credentials`, then the organization (the order of ADR 0013, then this ADR's). **Races, each a forced interleaving:**
  - **Verification wins:** the person clicks the old verification link while register runs. Register finds the row verified, rolls back and answers `409 log_in_to_accept`, and the invitation stays.
  - **Register wins:** the old link then answers ADR 0013's one `400`.
  - **Sign-up against register for a new address:** one users row; the loser adopts or answers as above.
  - **No `40P01`, no retry.**
- **A verified account** (verified implies a credential, ADR 0013 D1 B; pinned as an assertion of the tests) gets `409 log_in_to_accept`, and the invitation stays.

### D3: the invitation is bound to the invited address

- **Chosen:** `POST /invitations/accept {token}` needs a session whose user's `lower(email)` equals the invitation's. A different account gets `403 invitation_for_another_account`, which never shows the invited address.
- **Alternative:** any signed-in holder of the link may accept (a forwarded link becomes a membership).
- **Strongest argument against:** a person with two addresses cannot accept with the other one; the admin must invite that address instead.

### D4: an invitation never grants owner

- **Chosen:** the `role` CHECK allows `admin`, `member` and `viewer`; an owner is made by promotion (`member:update_role`) of an existing member.
- **Strongest argument against:** the approved role-assignment rules allow an owner to grant `owner`, so this narrows them on purpose for one path. **Why accepted:** a leaked or forwarded link must never become ownership.

### D5: the last-owner rule, enforced with data

- **A. Lock the organizations row `FOR UPDATE` at the start of every transaction that changes memberships or invitations** (chosen). Under the lock, re-read the actor's and the target's memberships (the hook's role was read outside the transaction, F7) and count the owners before demote, remove and leave. A change that would leave zero owners is `409 last_owner`.
- **B. SERIALIZABLE with a retry.** Correct, but a retry loop hides deadlocks and makes every path's tests probabilistic.
- **C. Lock every owner row.** Narrower, but it misses an INSERT path, so the order of locks depends on the data.
- **Strongest argument against A:** it serializes every membership and invitation write of one organization. **Why accepted:** these writes are rare and human-paced. One mutex per organization gives one order that a reviewer can check by reading.
- **Self-actions:**
  - An admin cannot change their own role (the reading of ADR 0004's amendment).
  - Nobody removes themselves through `member:remove`: leaving is `DELETE …/membership` (`member:leave`).
  - An owner may demote or remove another owner while one owner remains.

### D6: auditing writes that have no verified context

- **Chosen:** `createOrganization` and the accept and register paths record through a writer that is **private to the data package**. It takes the membership row the transaction has just inserted as the actor (organization, user, role), never caller values. A scan limits its callers to those functions.
- **Alternative:** a second issuer of `VerifiedContext` (row 23 widened).
- **Strongest argument against:** a second way into the writer. **Why accepted:** it widens nothing that a request can reach, and the actor still comes from a row, not from input.

### D7: the writer checks the target

- **Chosen:** in the same statement, `scope.audit.record` checks the target:
  - a `user` target must have a membership in the context's organization;
  - an `invitation` or `project` target must be a row of that organization.
  - Otherwise nothing is written and the call fails.
- **The ordering rule this brings:** every caller records **after** an INSERT or UPDATE and **before** a DELETE, so the target exists when it is recorded. `projects.remove` is reordered to match.
- **Strongest argument against:** it couples the writer to three tenant tables, and the ordering rule binds every caller. **Why accepted:** the landing row (N271) asked for the check "once, inside record", and a wrong order fails at once in tests.

### D8: the invitee's snapshot and its erasure

- **Chosen:** for an `invitation` target, the writer copies the address from the invitation row in the same statement. There is no user id, so a caller cannot forge the snapshot.
- **Erasure:** `ops erasure --email-stdin` reads the address from standard input, never from the command line or the shell history. It adds a second lookup, `lower(email) = lower($1) AND subject_user_id IS NULL`, and still deletes one organization at a time.
- **Not possible:** filling the user id later. `audit_subjects` refuses UPDATE for every role (F5).
- **Alternative:** no address snapshot for an invitee, which needs an amendment to ADR 0010 rule 8.
- **Strongest argument against:** an operator types a person's address into a terminal.

### D9: no cleanup sweep now

- **Chosen:** accepting and revoking delete the invitation row (the audit log keeps the history). An expired row stays and is shown as "Expired". It is replaced when the same address is invited again (in the same transaction), or revoked. No cross-organization job is built: register row 8 stays Pending, and ADR 0012 stays reserved.
- **Strongest argument against:** an expired invitation keeps a person's address indefinitely.
- **The owner's addition:** a landing row for the hardening step. Cleaning expired invitations is cross-organization maintenance, the ADR 0012 decision.

### D11: `organization:delete` is not built in this step

- An organization with any audit event cannot be hard-deleted (`audit_logs.organization_id` is `RESTRICT` and the log is append-only, F4). Deleting one needs soft deletion, audit retention running out, Stripe cancellation and session effects: its own ADR, after the Stripe step.
- **Stated limit:** a sole owner cannot leave (D5), so they cannot leave a workspace they no longer want.
- **Strongest argument against:** that limit is visible to a user and is an obvious interview question.

### D13: who sees members' email addresses

- **The owner's change to the plan:**
  - The member list returns `userId`, `name`, `role` and `joinedAt` to every member.
  - It adds `email` only for a role holding a new permission, `member:read_email` (owner and admin, the roles that manage members).
  - The permission is added in the same ADR 0004 amendment as `organization:read` (D10) and pinned by the matrix test.
- **ADR 0002 rule 4's allowlist is therefore per permission:**
  - The API builds the response from the permission, never from a role name (the `authz:role-name` ban).
  - A test asserts that a member's and a viewer's response has no `email` key at any depth.
- **Strongest argument against:** two shapes of one route, and a member cannot tell two people who share a name apart.

### D14 and D15

- **D14:** this ADR, plus dated amendments of 0004, 0005, 0009, 0010 and 0011, each written in the stop that builds it.
- **D15:** if the inviter was removed, or lost `invitation:create`, before the job ran, `verifyActor()` returns `null` and nothing is sent. The invitations list shows "Not sent" (the row has no token hash). **Strongest argument against:** a valid invitation silently never arrives; an admin must revoke it and invite again.

## The data

`invitations`, tenant-owned (diagram 1). What each column and constraint prevents:

| Column or constraint | Prevents |
|---|---|
| `UNIQUE (organization_id, id)` | An id from another organization found by a lookup in this one (ADR 0011 rule 6) |
| `organization_id` NOT NULL, FK `RESTRICT` | A row with no tenant |
| `email`, the `users` CHECK (no whitespace or control characters, 3 to 254 characters) | Header and log injection, oversized input |
| `UNIQUE (organization_id, lower(email))` | Two live invitations to one address: an email-bombing amplifier (`409 invitation_pending`) |
| `role` CHECK in `admin`, `member`, `viewer` | A link that makes an owner (D4) |
| `token_hash bytea` UNIQUE, `octet_length = 32`, nullable until the job issues it | A database leak producing working links; a token in a job payload (ADR 0005 rule 3) |
| `invited_by_user_id` FK `users RESTRICT`, from the context | A forged inviter |
| `expires_at` = `created_at + 7 days` on the database clock, `CHECK (expires_at > created_at)` | A client choosing the expiry |

- **Grants for the runtime role:** `SELECT`, `INSERT`, `UPDATE (token_hash)` and `DELETE`, nothing else (the grants manifest).
- **memberships:** `UPDATE (role)` and `DELETE`, after a check of what migration 0002 already grants.
- **The new index:** on `memberships (user_id)`, for `listMyOrganizations`, plus a catalog test that lists every foreign-key column no index leads with, against an allowlist with reasons.

**Single use and expiry.** Accept and register select the live row (`token_hash = $1 AND expires_at > now()`) `FOR UPDATE` under the organization lock, then delete it in the same transaction. A second accept of the same token waits for the lock, then finds nothing, and gets the one `400`.

**The one lock order** (diagram 3):
1. The users row, then `auth_tokens`, `user_credentials` and `sessions` (ADR 0013; the register path only).
2. The organizations row, `FOR UPDATE`: the organization's mutex, taken by every write of memberships, invitations or the organization's settings.
3. The organization's memberships and invitations, in each path's statement order. Every path that takes these row locks holds the mutex, so they cannot cross.
4. `audit_logs`, then `audit_subjects` (the writer).
- **The invitation job** takes only its invitations row (`UPDATE token_hash`) and holds nothing else, so it can wait but never closes a cycle.
- **No retry on `40P01`.** A path that breaks this order must fail loudly.

## Flows, routes and what a stranger learns

| Route | Policy | Answers |
|---|---|---|
| `GET /organizations` | session, no organization | the caller's memberships only (register row 10) |
| `POST /organizations {name}` | session, no organization | `201`; the creator is the owner and `membership.added {role: owner}` is recorded (row 11; no new event, F6) |
| `POST /invitations/preview {token}` | public | the organization's name and the role, or the one `400` |
| `POST /invitations/accept {token}` | session, no organization | `200 {organizationId}`, `403 invitation_for_another_account`, `409 already_member` (unreachable today, tested on a seeded row; the invitation stays), or the one `400` |
| `POST /invitations/register {token, name, password}` | public | `201` (new or adopted), `409 log_in_to_accept`, the one `400`, the password rules of ADR 0013 |
| `GET …/membership` | `organization:read` (all four roles) | the caller's role and the permissions `authorize` grants it |
| `GET …/members` | `member:read`; `email` with `member:read_email` | the D13 allowlist |
| `PATCH …/members/:userId {role}`, `DELETE …/members/:userId`, `DELETE …/membership` | `member:update_role`, `member:remove`, `member:leave` | `204`, `403`, `409 last_owner` |
| `GET`, `POST …/invitations`, `DELETE …/invitations/:invitationId` | `invitation:read`, `invitation:create`, `invitation:revoke` | `201` identical for an address with or without an account; `409 already_member` and `409 invitation_pending` (both reveal only what an admin can already see) |
| `GET`, `PATCH …/settings {name}` | `settings:read`, `settings:update` | `organization.settings_changed {changed: ["name"]}` |

**A stranger learns nothing new:**
- Any organization path gives the same 404.
- Every bad, expired, revoked or used token gives one `400 invalid_or_expired_invitation`.
- Nobody holding the link is ever shown the invited address.
- The preview shows only the organization's name and the role.

**Rate limits**, in the existing Postgres limiter, with constants in `packages/shared`:

| Bucket | Limit |
|---|---|
| Invitation create, per organization | 50 per day |
| Invitation create, per actor | 20 per hour |
| Organization create, per user | 10 per day |
| Preview, accept and register, per client address | 30 per 15 minutes |

**The first tenant job.** `invitation.send {organizationId, invitationId}` is enqueued in the create transaction, with the `organizationId` taken from the context.
- The job layer issues a `JobContext`: the organization only, no user, no role, recorded in a private `WeakSet`, refused if forged, cast or copied (register row 24).
- The handler loads the invitation in that organization; one that is gone or expired is a no-op.
- It calls `verifyActor(invited_by)` (D15).
- It makes a 32-byte token, stores its SHA-256, and sends `/invitations/accept#token=…`. The token is in the fragment, as in ADR 0013 D1 rule 1. A retry replaces the hash, so only the newest link works.
- No audit event is written by the job, so the system-actor writer stays open for the Stripe step.

## Consequences

- **Easier:** every membership change has one decision path (diagram 3) and one lock order; the leak test generated from the registry attacks every new organization route automatically.
- **Harder:**
  - every new membership or invitation path must take the organization lock first, and keep the "record after an insert, before a delete" order;
  - the member list has two shapes;
  - a sole owner is stuck until organization deletion exists.
- **Known risks and gaps:**
  - The invitation and registration path is the riskiest code of the step.
  - Expired invitations keep addresses (a hardening landing row, ADR 0012).
  - Organization deletion is later (D11).
  - Resending an invitation means revoke, then invite again.
  - Ownership transfer means promote, then leave.
- **Required tests** (each with a negative control and a mutation of the real file):
  - **Cross-tenant:** the leak model for `invitations` (get, list, revoke and token issue, attacked from organization B); the generated HTTP attacks on every route under the prefix; hand-written cross-user tests for the five routes outside it.
  - **The last owner, under forced interleavings:** two owners demoting each other leave one owner; the same for leave against remove; accept against revoke; two accepts of one token; two creates for one address. Lock order pinned, and no `40P01`.
  - **Escalation:** an admin cannot invite, promote to or act on `owner` or `admin`; an invitation never changes an existing member's role.
  - **The invitation response:** identical with and without an account (ADR 0002 rule 5).
  - **D2's unverified-account adoption** and its three races.
  - **D3:** a different account cannot accept.
  - **D13:** no email key for a member or a viewer.
  - **The `JobContext`:** forged, cast and copied contexts refused; the issuer scan; the removed-actor test (D15).
  - **D7:** a target of another organization refused inside `record`.
  - **D8:** an invitee's snapshot found and erased, with another organization's rows untouched.
  - **Rate limits:** each limit's 429.

## Diagrams

**1. The data** (source: [docs/diagrams/0014-invitations-er.mmd](../diagrams/0014-invitations-er.mmd)):

```mermaid
%% ADR 0014: the data of organizations, memberships and invitations (decided 2026-11-20, built from stop 2 of the orgs-and-invites step).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
erDiagram
    users ||--o{ memberships : "joins through"
    organizations ||--o{ memberships : "has"
    organizations ||--o{ invitations : "has pending"
    users ||--o{ invitations : "invited_by"
    organizations ||--o{ audit_logs : "records"
    audit_logs ||--o{ audit_subjects : "snapshots"

    users {
        uuid id PK
        text email "unique on lower(email)"
        text name
        timestamptz email_verified_at "null until the mailbox is proven"
    }
    organizations {
        uuid id PK
        text name "non-blank, at most 200"
        timestamptz updated_at
    }
    memberships {
        uuid id PK
        uuid organization_id FK "RESTRICT"
        uuid user_id FK "RESTRICT, a new index leads with it"
        text role "owner, admin, member, viewer"
        timestamptz created_at "joined date"
    }
    invitations {
        uuid id PK "UNIQUE (organization_id, id) for composite lookups"
        uuid organization_id FK "RESTRICT"
        text email "the users CHECK, UNIQUE (organization_id, lower(email))"
        text role "admin, member, viewer: never owner (D4)"
        bytea token_hash "SHA-256, 32 bytes, UNIQUE, null until the job issues it"
        uuid invited_by_user_id FK "RESTRICT, from the context, never the body"
        timestamptz created_at "database clock"
        timestamptz expires_at "created_at + 7 days, CHECK expires_at > created_at"
    }
    audit_logs {
        uuid id PK
        uuid organization_id FK "RESTRICT: an organization with an event cannot be hard-deleted (F4)"
        text action "membership.added, role.changed, invite.created, ..."
    }
    audit_subjects {
        uuid audit_log_id FK
        uuid subject_user_id "null for an invitee with no account"
        text email "the invitee's address, copied by the writer from the invitation row (D8)"
    }
```

**2. An invitation end to end** (source: [docs/diagrams/0014-invitation-sequence.mmd](../diagrams/0014-invitation-sequence.mmd)):

```mermaid
%% ADR 0014: an invitation end to end: create, the first tenant job, accept or register (decided 2026-11-20).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
sequenceDiagram
    autonumber
    actor A as Admin or owner
    participant API as API (organization group)
    participant DB as PostgreSQL
    participant W as Worker (JobContext)
    participant M as Mailbox
    actor I as Invitee

    A->>API: POST /organizations/:id/invitations {email, role}
    Note over API: hook: session, membership, invitation:create
    API->>DB: BEGIN, lock the organizations row FOR UPDATE
    API->>DB: re-read the actor's membership under the lock, mayInvite on that fresh role
    API->>DB: already a member? 409 already_member. Live invitation? 409 invitation_pending
    API->>DB: INSERT invitation (token_hash null), audit invite.created, enqueue invitation.send {organizationId, invitationId}
    API->>DB: COMMIT
    API-->>A: 201, identical whether the address has an account or not
    W->>DB: the job layer finds the organization and issues a JobContext (no user, no role)
    W->>DB: load the invitation in that organization, gone or expired: no-op
    W->>DB: verifyActor(invited_by): removed or no invitation:create? send nothing (D15)
    W->>DB: UPDATE token_hash = SHA-256(new 32 random bytes), a retry replaces it
    W->>M: email with /invitations/accept#token=... (the fragment never reaches a server)
    M-->>I: opens the link, the page reads the token and scrubs the address bar
    alt signed in as the invited address
        I->>API: POST /invitations/accept {token} with a session
        API->>DB: BEGIN, lock organizations, SELECT invitation WHERE token_hash AND live FOR UPDATE
        API->>DB: INSERT membership with the invited role, audit invite.accepted, DELETE invitation, COMMIT
        API-->>I: 200 {organizationId}
    else signed in as another address
        API-->>I: 403 invitation_for_another_account (the invited address is never shown)
    else no account, or an unverified one (D2)
        I->>API: POST /invitations/register {token, name, password}
        API->>DB: BEGIN, read the live invitation by token_hash with no lock (unknown: 400 before any lock)
        API->>DB: find or insert the users row by lower(invited email), lock it FOR NO KEY UPDATE
        API->>DB: verified already? ROLLBACK, 409 log_in_to_accept (the invitation stays)
        API->>DB: delete the row's live verification tokens, set the name, the credential and email_verified_at
        API->>DB: lock organizations, SELECT invitation WHERE live FOR UPDATE, INSERT membership, audit, DELETE invitation, COMMIT
        API-->>I: 201, the same for a new and an adopted row, no session: log in next
    else bad, expired, revoked or used token
        API-->>I: one 400 invalid_or_expired_invitation
    end
```

**3. How a membership write decides, and the lock order** (source: [docs/diagrams/0014-membership-change-decision.mmd](../diagrams/0014-membership-change-decision.mmd)):

```mermaid
%% ADR 0014: how every membership or invitation write decides, and the one lock order (decided 2026-11-20, D5 and D7).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
flowchart TD
    S(["A write under /organizations/:organizationId:<br/>change a role, remove, leave,<br/>invite, revoke, rename"]) --> H{"The group's hook:<br/>session, membership, permission<br/>(read outside the transaction)"}
    T(["Accept or register: outside the group,<br/>the token decides (the invited role,<br/>never owner: no role rule to check)"]) --> U
    H -->|"stranger"| N404["404, identical for every stranger"]
    H -->|"member without the permission"| N403["403, one fixed body"]
    H -->|"passes"| U{"BEGIN. Does the path touch a users row?<br/>(register only)"}
    U -->|yes| LU["Lock users, then auth_tokens<br/>and user_credentials (ADR 0013 order)"] --> LO
    U -->|no| LO["Lock the organizations row FOR UPDATE<br/>(the organization's one mutex)"]
    LO --> RR["Re-read the actor's and the target's memberships<br/>under the lock: the hook's role may be stale (F7)"]
    RR --> RA{"Role-assignment rules on the fresh rows:<br/>mayChangeRole, mayRemoveMember,<br/>mayInvite, mayRevokeInvitation"}
    RA -->|no| F403["403, nothing written"]
    RA -->|"yes (accept and register<br/>skip to the write)"| LOW{"Demote, remove or leave:<br/>would the organization<br/>have zero owners afterwards?"}
    LOW -->|yes| F409["409 last_owner, nothing written"]
    LOW -->|no| WR["The write and its event, ordered so the target exists when recorded:<br/>an INSERT or UPDATE, then scope.audit.record<br/>or scope.audit.record, then a DELETE"]
    WR --> AU["The writer checks the target exists in this organization (D7)<br/>and snapshots an invitee's address from the invitation row (D8)"]
    AU --> C["COMMIT: audit_logs, then audit_subjects<br/>are locked last, by the writer"]
    J(["invitation.send job"]) --> JL["Locks ONLY its invitations row<br/>(UPDATE token_hash) and holds nothing else:<br/>it may wait, it cannot form a cycle"]
    classDef deny fill:#fde2e2,stroke:#c9141e,color:#1d1d1f
    class N404,N403,F403,F409 deny
```

## How I'd explain this in an interview

"Organizations, memberships and invitations look like CRUD, but three things make them security code.
- **The last-owner rule is a race.** Two owners demoting each other at the same moment must not leave zero. I take a row lock on the organization at the start of every membership write, re-read the roles under that lock (the role checked at the door may be stale), and only then count owners. One mutex per tenant gives one lock order I can prove with forced interleavings, at the cost of serializing writes that are rare anyway.
- **An invitation is a credential.** Only its SHA-256 is stored, it is single-use, expires in a week, is bound to the invited address and can never grant owner. It travels in the URL fragment so no server logs it. The invite response is identical whether the address has an account, and a stranger sees one 400 for every bad token.
- **The email is the first tenant background job.** The job gets an organization-bound context with no user and no role, and re-checks the inviter at run time. If they were removed, nothing is sent.
- **The edge case I'd mention:** an address that someone signed up but never verified. Registering through the invitation proves the mailbox, so it adopts that row, replaces the name and deletes the old verification link, and the answer is identical to a brand-new account's."

**Περίληψη (Greek summary):** Ο κανόνας του τελευταίου owner επιβάλλεται με lock στη γραμμή του οργανισμού και ξαναδιάβασμα των ρόλων μέσα στο transaction· έτσι υπάρχει μία σειρά κλειδωμάτων σε όλο το βήμα. Η πρόσκληση είναι διαπιστευτήριο. Αποθηκεύεται μόνο το hash της, χρησιμοποιείται μία φορά, λήγει σε 7 ημέρες, δεσμεύεται στη διεύθυνση και δεν δίνει ποτέ ρόλο owner. Το email της είναι το πρώτο tenant job, με `JobContext` χωρίς χρήστη και χωρίς ρόλο. Ένας νέος άνθρωπος γράφεται μέσω του link της πρόσκλησης· αν η διεύθυνσή του έχει ήδη λογαριασμό που δεν επιβεβαιώθηκε ποτέ, ο λογαριασμός αυτός υιοθετείται με νέο όνομα και κωδικό. Τίμημα: όλες οι αλλαγές μελών ενός οργανισμού γίνονται σειριακά, και ο μόνος owner δεν μπορεί να φύγει μέχρι να υπάρξει διαγραφή οργανισμού.

## Amendments

### 2026-11-23: stop 2 as built: two migrations, the grants that wait for their code, the frozen list, and the ER diagram as built

- **What was built** (brief notes N334 to N339):
  - migration `0006_orgs_invites_tables` (generated from `src/schema/tables.ts`, reviewed, comments only): the `invitations` table with every column and constraint of "The data" above, and `memberships_user_id_idx`;
  - migration `0007_orgs_invites_grants` (hand-written): the runtime role's access to `invitations`;
  - `INVITATION_ROLES` in `packages/shared`, the single source of the role CHECK;
  - the table classified tenant-owned, the grants manifest and the expected catalog updated;
  - a catalog test of foreign keys that no index leads with, against an allowlist with a reason per entry;
  - the audit writer's target check (D7; ADR 0010 amendment of today).
- **Two migrations, not one.** The plan said "migration 0006". Each earlier step kept the generated tables and the hand-written grants in separate files, so that the access review is its own file (0001 and 0002, 0003 and 0004), and this step follows that precedent.
- **The grants, more precise than the text above.**
  - "Runtime gets `SELECT`, `INSERT`, `UPDATE(token_hash)` and `DELETE`" is built with a column-level `INSERT` on the four columns a new invitation is given (`organization_id`, `email`, `role`, `invited_by_user_id`).
  - So the id, `created_at` and `expires_at` can come only from their defaults (the database's clock), and no row is born with a token hash.
- **A finding against this ADR (rule 16), with what was done.**
  - "memberships: the grants gain `UPDATE(role)` and `DELETE`, after a check of what 0002 already grants" was incomplete. The check shows that 0002 grants `memberships` only `SELECT`.
  - Creating an organization and accepting an invitation also need `INSERT` on `memberships`, and `organizations` needs `INSERT` and `UPDATE (name, updated_at)`.
  - None of those writes exists before stop 3, and 0002 records that the runtime role gets what a step's code uses. Existing tests also pin the refusals.
  - So these grants come with the code of stop 3, in its own migration, and nothing was granted early.
- **The leak suite's frozen list, back for invitations.**
  - `invitations` has no repository until stop 4. It is in `NOT_YET_REACHED` (the conditions of N265, which come from the auth step's frozen list):
    - frozen at birth;
    - failing as soon as a repository names the table or a scope key is named after it;
    - to be empty by stop 4.
  - One read is named on purpose and pinned by its count: the audit writer's existence check for an invitation target (D7). It reads no column and returns no row, and `[audit.record-target]` attacks it from organization B.
- **The ER diagram, as built:**
  - **Structure:** the tables, columns, keys and constraints are those of the snapshot above.
  - **What the build adds:** which columns the runtime role may write, and the name of the new index.
  - **Where it lives:** the current diagram is in [docs/diagrams/0014-invitations-er.mmd](../diagrams/0014-invitations-er.mmd), copied below. The snapshot above is not edited (CLAUDE.md rule 10).

```mermaid
%% ADR 0014: the data of organizations, memberships and invitations (decided 2026-11-20; AS BUILT in stop 2, 2026-11-23: migrations 0006 and 0007).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
erDiagram
    users ||--o{ memberships : "joins through"
    organizations ||--o{ memberships : "has"
    organizations ||--o{ invitations : "has pending"
    users ||--o{ invitations : "invited_by"
    organizations ||--o{ audit_logs : "records"
    audit_logs ||--o{ audit_subjects : "snapshots"

    users {
        uuid id PK
        text email "unique on lower(email)"
        text name
        timestamptz email_verified_at "null until the mailbox is proven"
    }
    organizations {
        uuid id PK
        text name "non-blank, at most 200"
        timestamptz updated_at
    }
    memberships {
        uuid id PK
        uuid organization_id FK "RESTRICT"
        uuid user_id FK "RESTRICT, memberships_user_id_idx leads with it (0006)"
        text role "owner, admin, member, viewer"
        timestamptz created_at "joined date"
    }
    invitations {
        uuid id PK "UNIQUE (organization_id, id), no INSERT grant: the default only"
        uuid organization_id FK "RESTRICT, runtime INSERT"
        text email "the users CHECK, UNIQUE (organization_id, lower(email)), runtime INSERT"
        text role "admin, member, viewer: never owner (D4), runtime INSERT"
        bytea token_hash "SHA-256, 32 bytes, UNIQUE, null at insert, the only runtime UPDATE (0007)"
        uuid invited_by_user_id FK "RESTRICT, runtime INSERT, set from the context (stop 4)"
        timestamptz created_at "database clock, no INSERT grant"
        timestamptz expires_at "now() + 7 days by default, no INSERT grant, CHECK expires_at > created_at"
    }
    audit_logs {
        uuid id PK
        uuid organization_id FK "RESTRICT: an organization with an event cannot be hard-deleted (F4)"
        text action "membership.added, role.changed, invite.created, ..."
    }
    audit_subjects {
        uuid audit_log_id FK
        uuid subject_user_id "null for an invitee with no account"
        text email "the invitee's address, copied by the writer from the invitation row (D8)"
    }
```

- **Caused by:** the instruction for stop 2 (brief note N335).
- **Περίληψη:** το stop 2 χτίστηκε με δύο migrations, όπως στα προηγούμενα βήματα (πίνακες, μετά δικαιώματα), και το INSERT του runtime role περιορίστηκε σε τέσσερις στήλες. Ο έλεγχος του 0002 έδειξε ότι το ADR παρέλειψε δικαιώματα για memberships και organizations. Αυτά έρχονται στο stop 3 μαζί με τον κώδικα που τα χρειάζεται. Ο πίνακας invitations μπήκε σε παγωμένη λίστα του leak suite μέχρι το stop 4.

**The original text and diagrams above are unchanged.**

### 2026-11-23: stop 3 as built: the membership writes, the named user-scoped functions, the grants of migration 0008, and the decision diagram as built

- **What was built** (brief notes N341 to N346):
  - **The organization scope's writes:** `memberships.changeRole`, `memberships.remove`, `memberships.leave` and `organization.rename`.
  - **The named user-scoped functions** (register rows 10 and 11, now Registered): `myOrganizations.list` and `myOrganizations.create`, on a distinct `UserScope` reached through `withUser`.
  - **The package-private writer of D6** (`recordForNewMembership`).
  - **Migration 0008's grants.**
  - **The three pending reads wrapped** with the neutral `DataError` (the frozen pending list from 7 to 4).
- **The order of every write, as built** (the diagram below):
  1. The organization row `FOR UPDATE`.
  2. The actor's role read again under the lock.
  3. The action's permission on that fresh role, **before** any target is looked at. A role without the permission therefore gets `forbidden` for a real member, a member of another organization and nobody alike. Mutation M7 showed that no test held this until one was written.
  4. Removing oneself refused as `self`.
  5. The target's row `FOR UPDATE`.
  6. The role-assignment rules on the fresh rows.
  7. The owner count, then `removesLastOwner`.
  8. The write and its event: `UPDATE`, then the event, for a role change or a rename; the event, then `DELETE`, for a removal or a departure.
  - A refusal is a result (`not_member`, `forbidden`, `self`, `not_found`, `last_owner`), not an error, so the routes of stop 5 can answer it.
- **The named functions are not on `UnscopedScope`.** That scope stays the global tables only, and it is what a job is given. The brief's "Unscoped context" says the named functions are "for API routes only and never for jobs", so they are on their own scope. A scan in `tools` holds `withUser` to the data package and `apps/api`.
- **The grants, changed from my first version (N341):**
  - **What failed:** a column-level `INSERT` on `memberships` and `organizations` refused the data layer's own insert (42501). Drizzle names every column of the table and sends `DEFAULT` for the ones not given, and PostgreSQL asks for the privilege of every column a statement names.
  - **What 0008 grants:** table-level `INSERT` on both, as `projects` has (and as the instruction for stop 3 said), `UPDATE (role)` and `DELETE` on memberships, and `UPDATE (name, updated_at)` on organizations. Organizations has no `DELETE` (D11).
  - **A finding for stop 4:** migration 0007's column-level `INSERT` on `invitations`, which keeps the expiry the database's alone, will meet the same wall. Stop 4 decides between a registered raw-SQL insert that names only the four columns and a wider grant. This is a landing row, and the owner's call.
- **The decision diagram, as built:** the current source is [docs/diagrams/0014-membership-change-decision.mmd](../diagrams/0014-membership-change-decision.mmd), copied below. The snapshot in "Diagrams" above is not edited (CLAUDE.md rule 10).

```mermaid
%% ADR 0014: how every membership or organization write decides, and the one lock order (decided 2026-11-20, D5 and D7; AS BUILT in stop 3, 2026-11-23).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
flowchart TD
    S(["A write under /organizations/:organizationId:<br/>changeRole, remove, leave, rename"]) --> H{"The group's hook (stop 5):<br/>session, membership, permission<br/>(read outside the transaction)"}
    T(["A named user-scoped function (withUser):<br/>create an organization (row 11),<br/>accept or register (row 12, stop 4)"]) --> NEW["INSERT the organization or the membership,<br/>then the event by the package-private writer,<br/>author = the membership row just inserted (D6)"]
    H -->|"stranger"| N404["404, identical for every stranger"]
    H -->|"member without the permission"| N403["403, one fixed body"]
    H -->|"passes"| LO["BEGIN. 1. Lock the organizations row FOR UPDATE<br/>(the organization's one mutex: lockOrganization)"]
    LO --> RR{"2. The actor's role read AGAIN under the lock<br/>(freshRole: the hook's role may be stale, F7)"}
    RR -->|"no membership any more"| NM["not_member, nothing written"]
    RR -->|"a role"| P{"The action's permission, on the FRESH role,<br/>BEFORE any target is looked at<br/>(so a role without it learns nothing)"}
    P -->|no| F1["forbidden, nothing written"]
    P -->|yes| SELF{"remove: is the target the actor?"}
    SELF -->|yes| SF["self (that is leave), nothing written"]
    SELF -->|no| TG{"3. The target's membership row,<br/>locked FOR UPDATE"}
    TG -->|"not a member of this organization"| NF["not_found, nothing written"]
    TG -->|found| RA{"Role-assignment rules on the fresh rows:<br/>mayChangeRole, mayRemoveMember"}
    RA -->|no| F2["forbidden, nothing written"]
    RA -->|yes| LOW{"The owner count, under the lock:<br/>removesLastOwner?"}
    LOW -->|yes| LAST["last_owner, nothing written"]
    LOW -->|no| WR["4. The write and its event, so the target exists when recorded:<br/>changeRole and rename: UPDATE, then scope.audit.record<br/>remove and leave: scope.audit.record, then DELETE"]
    WR --> C["COMMIT: audit_logs, then audit_subjects<br/>are locked last, by the writer"]
    J(["invitation.send job (stop 4)"]) --> JL["Locks ONLY its invitations row<br/>and holds nothing else:<br/>it may wait, it cannot form a cycle"]
    classDef deny fill:#fde2e2,stroke:#c9141e,color:#1d1d1f
    class N404,N403,NM,F1,SF,NF,F2,LAST deny
```

- **Caused by:** the instruction for stop 3 (brief note N341).
- **Περίληψη:** οι εγγραφές μελών κλειδώνουν πρώτα τη γραμμή του οργανισμού και ξαναδιαβάζουν τον ρόλο του χρήστη. Ελέγχουν το δικαίωμα πριν κοιτάξουν τον στόχο, μετά τους κανόνες ανάθεσης και τον κανόνα του τελευταίου owner. Καταγράφουν πριν από κάθε DELETE. Η δημιουργία και η λίστα οργανισμών είναι σε ξεχωριστό scope, που δεν το παίρνει ποτέ job. Τα INSERT έγιναν σε επίπεδο πίνακα, γιατί το Drizzle ονομάζει όλες τις στήλες. Το ίδιο θέμα για τα invitations είναι απόφαση του stop 4.

**The original text and diagrams above are unchanged.**

### 2026-11-23: stop 4a as built: invitations in the organization scope, the JobContext and the first tenant job, the owner's choice B, and the sequence as built

- **What was built** (brief notes N348 to N354; stop 4 was split by the owner: 4a now, 4b for accept, register and erasure):
  - **`scope.invitations`** (`packages/db/src/repositories/invitations.ts`, register row 32): `create({email, role}, audit)`, `list()`, `revoke(id, audit)`.
  - **The organization-bound `JobContext`** (register row 24, Registered) and its job scope; the worker runs tenant queues.
  - **The queue `invitation.send`** (ids only), its handler in `apps/worker`, the template `invitationEmail` in `packages/core`.
  - **The invitee's snapshot (D8)** in the audit writer; its erasure by address is stop 4b.
  - **The two `jobs.enqueue` entries wrapped** with the neutral `DataError` (the frozen pending list from 4 to 2).
- **Create, as built:** the order of every write (the organization row `FOR UPDATE`, the actor's role again, `invitation:create` on it, then `mayInvite`); `already_member` when the address belongs to a member of THIS organization; `invitation_pending` for a live invitation to the address (any case); an expired one is deleted in the same transaction (D9) and **records no event**: it was recorded when it was created, and it grants nothing. Then the one raw insert of four columns, `invite.created {role}`, and the job in the same transaction. **The result never says whether the address has an account**: no step reads whether a user exists.
- **An invitation never grants owner (D4), twice:** the repository refuses a role outside `INVITATION_ROLES` with `INVALID_INPUT` before any statement, and the CHECK refuses an owner row even from the runtime role directly.
- **Revoke, as built:** the lock, the fresh role, `invitation:revoke` before the target is looked at (a member asking about an id that does not exist gets `forbidden`, not `not_found`), the row `FOR UPDATE`, `mayRevokeInvitation`, `invite.revoked` BEFORE the delete (D7), then `DELETE`.
- **The job, as built: the owner's choice B (2026-11-23).** One short transaction of the job scope. `findForSend` locks the live row (gone, revoked or expired: nothing sent, the job completes) and **decides D15 in the data layer**: the inviter's role read again, `invitation:create` on it, and, my addition inside D15, `mayInvite` for the invited role (an owner demoted to admin no longer sends an admin invitation). It returns `gone`, `inviter_refused`, or `ready` with the id, the address and the expiry only. Then the SHA-256 of a new 32-byte token replaces any earlier hash. **The transaction closes before the send**, as `email.send` does.
  - **Why D15 is in the data layer and the email names no role:** the guard "only the hook reads a role in the apps" (`tools/src/policy/authorization-reach.ts`) refused my first version, where the worker read the inviter's and the invitation's role. The guard is not widened; the decision moved to where membership decisions already live, and the role is shown by the invitation page (stop 4b).
  - **The option I recommended and the owner did not choose (A):** send while holding the row lock, which rules out an email for a revoked invitation entirely, at the cost of a connection and the organization's mutex held across SMTP.
  - **Stated limit of B:** a revoke that commits after the job's commit and before the send does not stop the email; its link is dead (the row and its hash are gone), so it opens the one 400. A revoke that commits before the job leaves nothing to send. Both orders are pinned by forced interleavings, at the data layer and through the real worker.
- **A finding against this ADR's "Flows" (rule 16):** the snapshot diagram has the job "UPDATE token_hash" and send with no statement of when its transaction closes, and "the job against a revoke" was not decided. The owner decided it now (choice B, brief note N349).
- **The current diagrams** (the snapshots above and the stop-3 copy are not edited, CLAUDE.md rule 10). **The invitation, as built** (source: [docs/diagrams/0014-invitation-sequence.mmd](../diagrams/0014-invitation-sequence.mmd)):

```mermaid
%% ADR 0014: an invitation end to end (decided 2026-11-20; create, list, revoke and the first tenant job AS BUILT in stop 4a, 2026-11-23; accept and register are stop 4b, as decided, not built yet).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md (its newest amendment). Keep the copies in sync.
sequenceDiagram
    autonumber
    actor A as Admin or owner
    participant API as API (organization group, stop 5)
    participant DB as PostgreSQL
    participant W as Worker (job layer)
    participant M as Mailbox
    actor I as Invitee

    A->>API: create {email, role} through scope.invitations.create
    API->>DB: BEGIN, lock the organizations row FOR UPDATE
    API->>DB: re-read the actor's role, invitation:create, then mayInvite on that fresh role (owner never: INVALID_INPUT, and the CHECK)
    API->>DB: a member of THIS organization? already_member. A live invitation? invitation_pending. An expired one: deleted (D9)
    API->>DB: the one raw INSERT of four columns (register row 32), then invite.created (the writer copies the address, D8)
    API->>DB: enqueue invitation.send {organizationId, invitationId} in the same transaction, COMMIT
    API-->>A: the same result whether the address has an account or not
    W->>DB: issueJobContext: the organization row (gone: no-op, completed). A JobContext: the organization only
    W->>DB: scoped: findForSend, the LIVE row locked FOR UPDATE (gone, revoked or expired: nothing sent)
    W->>DB: findForSend also decides D15 in the data layer: the inviter's fresh role, invitation:create, mayInvite (refused: nothing sent, "Not sent"). The worker reads no role
    W->>DB: store SHA-256 of a new 32-byte token (a retry replaces it), COMMIT: the transaction closes before the send (choice B)
    W->>M: the accept link, the token in its URL fragment (never a query), Message-ID from the job id
    Note over W,M: A revoke that commits after the COMMIT and before the send does not stop this email: its link is dead (the one 400)
    A->>API: revoke {invitationId}: lock the organization, fresh role, invitation:revoke, the row FOR UPDATE, mayRevokeInvitation
    API->>DB: invite.revoked (before the DELETE, D7), then DELETE the row and its hash, COMMIT
    M-->>I: opens the link (accept or register: stop 4b)
```

**How every write decides, with invite and revoke** (source: [docs/diagrams/0014-membership-change-decision.mmd](../diagrams/0014-membership-change-decision.mmd)):

```mermaid
%% ADR 0014: how every membership or organization write decides, and the one lock order (decided 2026-11-20, D5 and D7; AS BUILT in stop 3, 2026-11-23; invite and revoke added in stop 4a, 2026-11-23).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md. Keep the copies in sync.
flowchart TD
    S(["A write under /organizations/:organizationId:<br/>changeRole, remove, leave, rename,<br/>invite, revoke (stop 4a)"]) --> H{"The group's hook (stop 5):<br/>session, membership, permission<br/>(read outside the transaction)"}
    T(["A named user-scoped function (withUser):<br/>create an organization (row 11),<br/>accept or register (row 12, stop 4b)"]) --> NEW["INSERT the organization or the membership,<br/>then the event by the package-private writer,<br/>author = the membership row just inserted (D6)"]
    H -->|"stranger"| N404["404, identical for every stranger"]
    H -->|"member without the permission"| N403["403, one fixed body"]
    H -->|"passes"| LO["BEGIN. 1. Lock the organizations row FOR UPDATE<br/>(the organization's one mutex: lockOrganization)"]
    LO --> RR{"2. The actor's role read AGAIN under the lock<br/>(freshRole: the hook's role may be stale, F7)"}
    RR -->|"no membership any more"| NM["not_member, nothing written"]
    RR -->|"a role"| P{"The action's permission, on the FRESH role,<br/>BEFORE any target is looked at<br/>(so a role without it learns nothing)"}
    P -->|no| F1["forbidden, nothing written"]
    P -->|yes| SELF{"remove: is the target the actor?"}
    SELF -->|yes| SF["self (that is leave), nothing written"]
    SELF -->|no| TG{"3. The target's row, locked FOR UPDATE:<br/>the membership, or the invitation (revoke).<br/>invite: a member of this organization? already_member;<br/>a live invitation? invitation_pending"}
    TG -->|"not a member of this organization"| NF["not_found, nothing written"]
    TG -->|found| RA{"Role-assignment rules on the fresh rows:<br/>mayChangeRole, mayRemoveMember,<br/>mayInvite, mayRevokeInvitation"}
    RA -->|no| F2["forbidden, nothing written"]
    RA -->|yes| LOW{"The owner count, under the lock:<br/>removesLastOwner?"}
    LOW -->|yes| LAST["last_owner, nothing written"]
    LOW -->|no| WR["4. The write and its event, so the target exists when recorded:<br/>changeRole and rename: UPDATE, then scope.audit.record<br/>remove and leave: scope.audit.record, then DELETE<br/>invite: INSERT (four columns), invite.created, then the job<br/>revoke: invite.revoked, then DELETE"]
    WR --> C["COMMIT: audit_logs, then audit_subjects<br/>are locked last, by the writer"]
    J(["invitation.send job (stop 4a)"]) --> JL["Locks ONLY its invitations row<br/>and holds nothing else; the transaction<br/>closes before the send (choice B):<br/>it may wait, it cannot form a cycle"]
    classDef deny fill:#fde2e2,stroke:#c9141e,color:#1d1d1f
    class N404,N403,NM,F1,SF,NF,F2,LAST deny
```

- **Caused by:** the instruction for stop 4a (brief note N348).
- **Περίληψη:** χτίστηκαν η δημιουργία, η λίστα και η ανάκληση προσκλήσεων με την ίδια σειρά κλειδωμάτων, το `JobContext` του οργανισμού και το πρώτο tenant job. Ο owner διάλεξε το B: το job κλείνει το transaction πριν στείλει το email. Μια ανάκληση ανάμεσα στα δύο δεν σταματά το email, αλλά το link του είναι νεκρό. Η αποδοχή, η εγγραφή και η διαγραφή κατά διεύθυνση είναι το stop 4b.

**The original text and diagrams above are unchanged.**

### 2026-11-24: stop 4b as built: accept, register with the adoption of an unverified account, the invitee erasure, and the lock order as built

- **What was built** (brief notes N356 to N362), in the data layer and ops; the routes that apply the password policy, the gate, the 400, the 201 and the rate limits are stop 5 (the owner's choice A at stop 4b):
  - **Accept**, `withUser(database, userId, s => s.invitations.accept(tokenHash, audit))`, and **register**, `registerByInvitation(database, { tokenHash, name, passwordHash }, audit)`: register row 12's two named functions, now Registered, both held to the data package and the API by a scan.
  - **Migration 0009**: the runtime role may update `users.name` and `updated_at` (never the email or the id), for the adoption's name (the owner's decision at stop 4b).
  - **`ops erasure --email-stdin`** (D8; the ADR 0010 amendment of today).
- **Who wins, as recorded (the owner's choice A at stop 4b):** the instruction asked for one `DELETE ... RETURNING` to decide. That would record `invite.accepted` after the row is gone, which D7's target check refuses and which leaves D8 nothing to copy the address from. So, as "Single use and expiry" says: the invitation is first read with no lock (an unknown token stops before any lock), then the organizations row is locked, then the live row is selected by hash `FOR UPDATE`. A second consumer waits on the lock and then finds nothing. The event is recorded, then the row is deleted.
- **Accept, as built:** after the claim, D3 comes before anything about the person (a different account learns nothing about membership). An existing member gets `already_member`, nothing changes, and the invitation stays (the owner's choice A at stop 4b, as the route table above says). Otherwise the membership is inserted with the invited role, and `invite.accepted {role}` is written by the package-private writer (D6) with that membership as author. Its target snapshot is a NEW row copying the address from the invitation (F5, D8). Then the delete.
- **Register, as built:** the inputs are checked first (the name rule of the users CHECK, an argon2id hash). Then:
  1. The invitation is read with no lock.
  2. The users row is found or inserted by `lower(address)` and locked `FOR NO KEY UPDATE`.
  3. The invitation is read again. **My addition:** a second register of the same token, which waited for the row, then finds it gone and gets the one refusal, rather than learning that the address now has an account.
  4. A verified account gets `log_in_to_accept`.
  5. Otherwise every token of the user is deleted, the credential is set, and the row is marked verified with the typed name.
  6. Then the organization, the invitation `FOR UPDATE`, the membership, the event, the delete.
  - A refusal anywhere rolls the whole transaction back, an inserted or adopted users row included. No session is created.
- **The one refusal:** every bad token (unknown, expired, revoked, used, never sent, malformed) is `{ ok: false, reason: "invalid_invitation" }`, the same object for accept and register. No result names the invited address.
- **The lock order, as built** (source: [docs/diagrams/0014-lock-order.mmd](../diagrams/0014-lock-order.mmd)): users, then that user's tokens, credential and sessions (ADR 0013), then the organization, then its memberships and invitations, then the audit tables. Every path takes them in that order. The job holds one invitations row and waits for nothing else. Forced races pin every pair the instruction named, with no `40P01`.

```mermaid
%% ADR 0014: the one lock order of the step, AS BUILT in stop 4b (2026-11-24), with ADR 0013's auth order before it, and why no cycle can form.
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md (its amendment of stop 4b). Keep the copies in sync.
flowchart LR
    L1["1. users row<br/>(FOR NO KEY UPDATE)"] --> L2["2. auth_tokens, user_credentials,<br/>sessions rows of that user"]
    L2 --> L3["3. organizations row FOR UPDATE<br/>(the organization's one mutex)"]
    L3 --> L4["4. memberships and invitations rows<br/>of that organization"]
    L4 --> L5["5. audit_logs, then audit_subjects<br/>(the writer, last)"]

    A13(["ADR 0013: verify, reset, change password,<br/>resend, log out everywhere"]) -.->|"1 then 2, never 3 to 5"| L1
    REG(["register (stop 4b)"]) -.->|"1, 2, 3, 4, 5 in that order;<br/>the invitation first read with no lock"| L1
    ACC(["accept (stop 4b)"]) -.->|"3, 4, 5; the users row only read (D3)"| L3
    MEM(["role change, remove, leave, rename,<br/>invite, revoke"]) -.->|"3, 4, 5"| L3
    JOB(["invitation.send job"]) -.->|"ONE invitations row and nothing else:<br/>it may wait, it never holds while waiting"| L4
    ERA(["ops erasure"]) -.->|"audit_subjects only"| L5

    WHY["Why no cycle: a cycle needs one transaction holding a lock of a higher level while it waits for a lower one.<br/>Every path takes its locks in increasing level order, and within level 4 every path that holds a row there<br/>holds the organization's mutex first, except the job, which holds a single row and waits for nothing else.<br/>No retry on 40P01: a path that broke the order would fail loudly (the forced races pin each pair)."]
    L5 ~~~ WHY

    classDef level fill:#e0e7ff,stroke:#4338ca,color:#1d1d1f
    class L1,L2,L3,L4,L5 level
```

**The invitation end to end, as built** (source: [docs/diagrams/0014-invitation-sequence.mmd](../diagrams/0014-invitation-sequence.mmd); the copy in the amendment of stop 4a is a dated snapshot):

```mermaid
%% ADR 0014: an invitation end to end (decided 2026-11-20; create, list, revoke and the first tenant job AS BUILT in stop 4a, 2026-11-23; accept and register AS BUILT in stop 4b, 2026-11-24, data layer: the routes are stop 5).
%% Source of the diagram embedded in docs/adr/0014-organizations-and-invitations.md (its newest amendment). Keep the copies in sync.
sequenceDiagram
    autonumber
    actor A as Admin or owner
    participant API as API (organization group, stop 5)
    participant DB as PostgreSQL
    participant W as Worker (job layer)
    participant M as Mailbox
    actor I as Invitee

    A->>API: create {email, role} through scope.invitations.create
    API->>DB: BEGIN, lock the organizations row FOR UPDATE
    API->>DB: re-read the actor's role, invitation:create, then mayInvite on that fresh role (owner never: INVALID_INPUT, and the CHECK)
    API->>DB: a member of THIS organization? already_member. A live invitation? invitation_pending. An expired one: deleted (D9)
    API->>DB: the one raw INSERT of four columns (register row 32), then invite.created (the writer copies the address, D8)
    API->>DB: enqueue invitation.send {organizationId, invitationId} in the same transaction, COMMIT
    API-->>A: the same result whether the address has an account or not
    W->>DB: issueJobContext: the organization row (gone: no-op, completed). A JobContext: the organization only
    W->>DB: scoped: findForSend, the LIVE row locked FOR UPDATE (gone, revoked or expired: nothing sent)
    W->>DB: findForSend also decides D15 in the data layer: the inviter's fresh role, invitation:create, mayInvite (refused: nothing sent, "Not sent"). The worker reads no role
    W->>DB: store SHA-256 of a new 32-byte token (a retry replaces it), COMMIT: the transaction closes before the send (choice B)
    W->>M: the accept link, the token in its URL fragment (never a query), Message-ID from the job id
    Note over W,M: A revoke that commits after the COMMIT and before the send does not stop this email: its link is dead (the one 400)
    A->>API: revoke {invitationId}: lock the organization, fresh role, invitation:revoke, the row FOR UPDATE, mayRevokeInvitation
    API->>DB: invite.revoked (before the DELETE, D7), then DELETE the row and its hash, COMMIT
    M-->>I: opens the link, the page reads the token (the page and the routes: stops 5 and 6)
    alt signed in (accept, withUser)
        I->>DB: read the live invitation by token hash, no lock (unknown, expired, revoked, used: the one refusal)
        I->>DB: lock the organizations row, then the invitation row by hash FOR UPDATE (this decides a race)
        I->>DB: D3: the user's address equals the invited one? else invitation_for_another_account. Already a member? already_member, nothing changes
        I->>DB: INSERT the membership, invite.accepted by it (new snapshot, D6 to D8), DELETE the invitation, COMMIT
    else no account, or an unverified one (registerByInvitation, the password hashed before)
        I->>DB: read the live invitation by token hash, no lock (unknown: the one refusal before any lock)
        I->>DB: find or insert the users row by lower(address), lock it, read the invitation again (gone: the one refusal)
        I->>DB: verified already? log_in_to_accept, rolled back, the invitation stays
        I->>DB: delete its tokens (the old link dies), the credential, verified, the name typed, then the organization and the invitation
        I->>DB: INSERT the membership, invite.accepted, DELETE the invitation, COMMIT. No session: log in next
    end
```

- **Caused by:** the instruction for stop 4b (brief note N356).
- **Περίληψη:** χτίστηκαν η αποδοχή και η εγγραφή μέσω πρόσκλησης, με υιοθεσία ανεπιβεβαίωτου λογαριασμού και μία άρνηση για κάθε κακό token. Η σειρά κλειδωμάτων είναι πρώτα ο χρήστης, μετά ο οργανισμός, και καμία διαδρομή δεν την αντιστρέφει. Χτίστηκε και η διαγραφή των snapshots ενός προσκεκλημένου, με τη διεύθυνση από το standard input. Όπως είχε αποφασιστεί, νικά το κλείδωμα του οργανισμού, όχι ένα DELETE ... RETURNING. Τα routes έρχονται στο stop 5.

**The original text and diagrams above are unchanged.**

### 2026-11-24: stop 5 as built: the routes, the one mapping, the rate limits

- **What was built** (brief notes N364 to N370): every route of "Flows, routes and what a stranger learns", on the registry (organization routes under the prefix, each with its one permission) or on ADR 0011 rule 7's explicit list (its amendment of today), through the child-API tests with real sessions.
- **The route table, as built** (`…` is `/organizations/:organizationId`):

| Route | Policy and permission | Rate limit | Answers |
|---|---|---|---|
| `GET /organizations` | session | | `200 {organizations: [{id, name, role, joinedAt}]}`: the caller's own |
| `POST /organizations {name}` | session | 10 a day per user | `201 {id, name, createdAt, updatedAt}`; the creator is the only owner |
| `POST /invitations/preview {token}` | public | 30 per 15 min per address (shared) | `200 {organizationName, role}`; the one `400 invalid_or_expired_invitation` |
| `POST /invitations/accept {token}` | session | the same bucket | `200 {organizationId}`; `403 invitation_for_another_account`; `409 already_member` (the invitation stays); the one `400` |
| `POST /invitations/register {token, name, password}` | public | the same bucket | `201 {status: "registered"}`, no cookie; `409 log_in_to_accept`; the one `400`; the password codes of ADR 0013; `503` from a full gate |
| `GET …/membership` | `organization:read` | | `200 {organizationId, role, permissions}` |
| `GET …/members` | `member:read`; `email` with `member:read_email` | | `200 {members: [{userId, name, role, joinedAt, email?}]}` |
| `PATCH …/members/:userId {role}` | `member:update_role` | | `204`; `403`; `404`; `409 last_owner` |
| `DELETE …/members/:userId` | `member:remove` | | `204`; `403` (also removing oneself); `404`; `409 last_owner` |
| `DELETE …/membership` | `member:leave` | | `204`; `409 last_owner` |
| `GET …/invitations` | `invitation:read` | | `200 {invitations: [...]}`, `sent` and `expired`, never a hash |
| `POST …/invitations {email, role}` | `invitation:create` | 50 a day per organization, 20 an hour per actor | `201` (the same with or without an account); `403`; `409 already_member`; `409 invitation_pending`; `400` (owner role) |
| `DELETE …/invitations/:invitationId` | `invitation:revoke` | | `204`; `403`; `404` |
| `GET …/settings` | `settings:read` | | `200 {name}` |
| `PATCH …/settings {name}` | `settings:update` | | `204`; `403`; `400` |

- **The one mapping** (`apps/api/src/organizations/answers.ts`): every refusal of the data layer becomes a status and a fixed body, in one table. A 404 or 403 uses the generic body; a 409 or a 400 uses a code that names the rule, never a value. **`self`**, removing oneself through `member:remove`, is the generic `403`: my choice, because leaving is the other route.
- **Preview is register row 12's third named function** (`previewInvitation`): it reads an invitation and its organization's name by the token's hash, with no context. The route is in this ADR; the register row is widened to it and the scan holds it.
- **Register applies verify's password rule that needs the address.** The rule is "the password is not the address or its local part". It runs inside the data layer's transaction once the invitation is found, before any write, through a check the route passes in. The address never leaves the data layer.
- **Rate limits:** the four buckets of the ADR. Invitation create is counted per organization under a new key kind, `organization`: the organization the membership hook proved, never the raw path, so a stranger's 404 is not counted against it. Preview, accept and register share one bucket per client address. The longest window is now a day, so the counters are kept a day (`RATE_LIMIT_RETENTION_SECONDS`).
- **`Cache-Control: no-store`** on every route: `/invitations/*` joined `/auth` and `/organizations`, and `/health` sets its own.
- **Caused by:** the instruction for stop 5 (brief note N364).
- **Περίληψη:** όλες οι διαδρομές του βήματος χτίστηκαν, με μία αντιστοίχιση των αρνήσεων σε HTTP και τα όρια του ADR. Η προεπισκόπηση είναι η τρίτη ονομασμένη συνάρτηση της γραμμής 12. Η εγγραφή ελέγχει ότι ο κωδικός δεν είναι η διεύθυνση, χωρίς να βγάζει τη διεύθυνση από το επίπεδο δεδομένων.

**The original text and diagrams above are unchanged.**

### 2026-11-26: stop 6b, the display data and the actions the server sends (the owner's decision N380, option A)

- **The problem (rule 16, before any code).** The web may not read a role (the guard of `tools/src/policy/authorization-reach.ts`, N365), so it can neither apply the role-assignment rules per row nor even show a role's name. The member list of stop 5 sent `userId`, `name`, `role`, `joinedAt` and, under D13, `email`, and nothing a screen could act on.
- **What was decided (option A).** The server sends display data and computed actions; the web never reads, compares or branches on a role. The fields, added to the strict schemas of `packages/shared/src/organizations-api.ts`:
  - **every member row:** `roleLabel`; `selectedRoleId` (the role, an id the web hands to a Select untouched); `assignableRoles`, `[{ id, label }]`, exactly the roles `mayChangeRole` lets the caller give that member; `canRemove`, `mayRemoveMember`, never on the caller's own row (removing oneself is leaving); and on the caller's own row only, `leave`: `"allowed"`, or `"last_owner"` when `removesLastOwner` refuses it (the owners counted from the list, which holds every member, by `countOwners` in `authorization.ts`, where a role may be compared);
  - **every invitation row** (the list and create's 201): `roleLabel`, and `canRevoke`, `mayRevokeInvitation` on the invitation's role;
  - **the membership answer:** `invitableRoles`, `[{ id, label }]`, the `INVITATION_ROLES` that `mayInvite` allows: never owner (D4);
  - **the preview answer** (not in the owner's list; added because the accept page shows the role and may not read it): `roleLabel`. It says nothing more than the `role` it already sent.
- **One source each.** The labels come from one map, `ROLE_LABELS` in `packages/shared/src/roles.ts`. Every action is computed in the shared view builders by the shared rules (`mayChangeRole`, `mayRemoveMember`, `mayInvite`, `mayRevokeInvitation`, `removesLastOwner`) and nowhere else; the API's routes pass the caller's context to the builders (`invitationView(row, context)`).
- **Display, not authority.** The actions are computed when the list is read. The data layer decides again under the organization lock, and its 403 and 409 stay the answer whatever the list showed: an admin changing or removing an admin (403), an admin revoking an admin invitation (403), and the only owner leaving or demoting themselves (409 `last_owner`) are each tested on the real API beside the display tests (`packages/db/test/api-organization-routes.test.ts`, "the server refuses what the member and invitation lists hide").
- **Tests.** The exhaustive view test of `packages/shared/src/organizations-api.test.ts` covers every viewer role by every target role, with every expected action **written by hand** (the lesson of stop 3: a test that computes its expectation with the rule it checks cannot catch the rule). Mutations: owner offered in `invitableRoles`, `canRemove` on a row the rules refuse, `leave` allowed for the last owner, `canRevoke` for an admin on an admin invitation; each red (brief note N383).
- **Strongest argument against (the owner accepted it):** `selectedRoleId` and the labels are the role under another name, and the guard's stated limit says it cannot see that; the rule "the web never handles roles" holds there by convention, with the shared builders as the one place that decides.
- **Caused by:** the instruction for stop 6b and the owner's decision N380.
- **Diagram:** how a row's actions are computed and where the authority stays (source: [docs/diagrams/0014-member-actions-decision.mmd](../diagrams/0014-member-actions-decision.mmd)).

```mermaid
%% ADR 0014 amendment of 2026-11-26 (orgs-and-invites stop 6b; the owner's decision N380, option A): the display data and the actions the
%% server sends, computed in the shared view builders by the shared rules and nowhere else. Source of the diagram embedded in the ADR.
flowchart TD
    V["The caller (Actor: userId and the role read under the request's membership check)"]
    L["GET …/members: memberListView(rows, caller)"]
    I["GET …/invitations and POST's 201: invitationView(row, caller)"]
    M["GET …/membership: membershipView(context)"]
    P["POST /invitations/preview: invitationPreviewView(row)"]

    V --> L
    V --> I
    V --> M

    L --> R1["each row: roleLabel = ROLE_LABELS[role]; selectedRoleId = role"]
    L --> R2["assignableRoles = ROLES where mayChangeRole(caller, target, r), as {id, label}"]
    L --> R3["canRemove = not the caller's own row AND mayRemoveMember(caller, target)"]
    L --> R4{"the caller's own row?"}
    R4 -->|yes| R5{"removesLastOwner(own role, null, countOwners(list))"}
    R5 -->|true| R6["leave: last_owner"]
    R5 -->|false| R7["leave: allowed"]
    R4 -->|no| R8["no leave key"]
    I --> R9["roleLabel; canRevoke = mayRevokeInvitation(caller, invitation's role)"]
    M --> R10["invitableRoles = INVITATION_ROLES where mayInvite(caller, r): never owner"]
    P --> R11["organizationName, role, roleLabel: nothing about the invitee"]

    W["The web: shows the labels, offers exactly these ids, hides what is false or empty,<br/>disables Leave with its reason for last_owner; never reads, compares or branches on a role"]
    R1 --> W
    R2 --> W
    R3 --> W
    R6 --> W
    R7 --> W
    R9 --> W
    R10 --> W
    R11 --> W

    A["The authority stays the data layer: under the organization lock it decides again<br/>(403 for a refused role rule, 409 last_owner), whatever the list showed"]
    W -->|"PATCH, DELETE, POST"| A
```

- **Περίληψη:** ο server στέλνει πλέον, για κάθε γραμμή μέλους και πρόσκλησης, την ετικέτα του ρόλου και τις ενέργειες που επιτρέπονται στον καλούντα, υπολογισμένες στους κοινούς view builders με τους κοινούς κανόνες· η απάντηση του membership δίνει τους ρόλους που μπορεί να προσκαλέσει (ποτέ owner). Το web μόνο εμφανίζει. Ο server αποφασίζει ξανά σε κάθε αλλαγή (403, 409).

**The original text and diagrams above are unchanged.**

### 2026-11-26: stop 7, what "not sent" can mean on the invitations list

- **What was found.** D15 says the invitations list shows "Not sent" when the row has no token hash, meaning the inviter was removed or lost `invitation:create` before the job ran. Stop 7's browser journey found that every NEW invitation is in that state too, for the moment between the `201` and the job (the job sets the hash when it sends), and the screen of stop 6b said "Not sent: the person who invited can no longer invite" for every fresh invitation. The jsdom tests had not seen it: their fake API made invitations `sent` by default.
- **What changed.** The API is unchanged: it sends one boolean, `sent`, and cannot tell the two cases apart without a new field. The screen's words are now true in both cases: the state is "Not sent yet", with "The email is on its way. If it never arrives, the person who invited may no longer be allowed to invite: revoke it and invite again." D15's behaviour (nothing is sent for a removed inviter) is unchanged and still tested (`packages/db/test/invitation-email.test.ts`, the removed-actor case).
- **Not done (stated):** telling the two cases apart (for example a `notSentReason`, or the job's outcome on the row) would be a new column and a decision; nothing in this step needs it, and the words no longer claim either case.
- **Caused by:** the browser journey of stop 7 (brief note N388).
- **Diagram:** the states of a row and what the list says (source: [docs/diagrams/0014-invitation-states.mmd](../diagrams/0014-invitation-states.mmd)).

```mermaid
%% ADR 0014 amendment of 2026-11-26 (orgs-and-invites stop 7): what the invitations list says for each state of a row, and why "Not sent
%% yet" covers two cases the API does not tell apart. Source of the diagram embedded in the ADR.
flowchart TD
    C["POST …/invitations: the row is written, token_hash NULL; the job is enqueued in the same transaction"]
    W["between the 201 and the job: sent = false, for a moment"]
    J{"The job runs (the worker):<br/>verifyActor(invited_by), may the inviter still invite? (D15)"}
    S["token_hash set, the email sent: sent = true"]
    N["nothing sent: token_hash stays NULL, sent = false, for good"]
    E{"Any row: expires_at passed?"}
    T{"sent?"}

    C --> W --> J
    J -->|yes| S
    J -->|no| N
    W --> E
    S --> E
    N --> E
    E -->|yes| L3["The list: Expired"]
    E -->|no| T
    T -->|true| L1["The list: Pending"]
    T -->|false| L2["The list: Not sent yet, and 'The email is on its way. If it never arrives, the person who invited may no longer be<br/>allowed to invite: revoke it and invite again.' (the API sends one boolean, so the words are true in both cases)"]
```

- **Περίληψη:** μια καινούργια πρόσκληση δεν έχει ακόμη σταλεί για λίγα δευτερόλεπτα, όπως και μια πρόσκληση που δεν θα σταλεί ποτέ επειδή ο προσκαλών αφαιρέθηκε· το API δεν τις ξεχωρίζει, οπότε η λίστα λέει πλέον «Not sent yet» με λόγια αληθινά και για τις δύο περιπτώσεις.

**The original text and diagrams above are unchanged.**
