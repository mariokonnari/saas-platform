# ADR 0003: Authentication: sessions vs JWT

- **Status:** Accepted
- **Date:** 2026-10-19

## Context

The app needs a way to know *who* is making each request, to end that knowledge on demand (logout, password change, removal), and to do it without weakening tenant isolation.

Constraints from earlier ADRs:

- **ADR 0002:** a session or token identifies the **user only**. Organization membership and role are looked up from the database on every organization-scoped request, so removal takes effect immediately.
- **ADR 0001:** every table is classified tenant-owned or global, and tenant data is reached through one scoped data layer.
- `CLAUDE.md` rule 6: every auth behavior has a test.

Everyday analogy: entering a venue repeatedly through the day.
- A **session** is a coat-check ticket. It is a random number, the venue looks it up, and staff can cancel it any time.
- A **JWT** is a signed festival wristband. Staff verify it by looking at it, with no lookup, but cannot cancel it before it expires, so wristbands are short-lived.
- A **refresh token** is the booth where you swap an expired wristband for a new one.
- A **hosted provider** is a security company that runs the door for you.

## Options

### Option A: Server-side sessions
- How it works: a random 256-bit session id in an `HttpOnly` cookie. Only its hash is stored in a Postgres `sessions` row (user id, expiries, minimal device info).
- Pros: instant revocation (delete the row); fewest moving parts; the credential in the browser is not readable by JavaScript; fits ADR 0002 because a database lookup per request is already required.
- Cons: a database read on every request; needs CSRF defence; cookies suit first-party browsers but not mobile or third-party API clients; requires the frontend and API to be **same-site**.

### Option B: JWT access token + rotating refresh token
- How it works: a short-lived signed access token (about 10 minutes) identifies the user. A longer-lived refresh token, stored hashed and rotated on every use, obtains new ones.
- Pros: portable to mobile and public API clients; services can verify tokens without calling the auth database; demonstrates JWT and refresh-token skills.
- Cons: revocation lags by the access-token lifetime unless a denylist is added (which brings back the lookup); most complex (signing keys and rotation, refresh rotation, reuse detection, the multi-tab race); token storage in the browser is either cookies (CSRF again) or JavaScript-readable storage (XSS exposure).

### Option C: Hosted auth provider (Auth0, Clerk, …)
- How it works: the provider runs login, password reset, MFA and OAuth. We verify its tokens.
- Pros: fastest; a legitimate production choice; MFA and SSO come for free.
- Cons: skips most of the auth skills this project is meant to demonstrate; vendor dependency and cost; per-tenant data ties back to our own database anyway.

## Decision

**Option A: server-side, identity-only sessions in a cookie.**

- **Recommendation at the time:** A. ADR 0002 already forces a database lookup on every organization request, which removes JWT's main benefit. Sessions give instant revocation with the fewest moving parts, and for a first-party web app on one backend they are the safer default.
- **Strongest argument against:** the skills list names JWT and refresh tokens, and interviewers ask about them directly; with A we explain them rather than build them. A is also a poor fit if a mobile app or public API is wanted later, and cookie sessions force the frontend and API to be same-site, which constrains hosting and ADR 0007.
- **Why we accepted that risk:** the security posture is better for this product, the gap in demonstrated skills is closed by documenting B in depth below (and honestly stating it is not built), and the same-site requirement is a cost we can plan for now rather than discover later.

### Decided rules

1. **Identity-only sessions.** A session row holds a user id and expiries. It never holds an organization or a role. Membership and role are looked up per request (ADR 0002); a role change or a removal takes effect on the next request without re-login.
2. **Cookie flags.** `HttpOnly`, `Secure`, `SameSite=Lax`. The cookie holds an opaque random id (256 bits). Only a **hash** of it is stored, so a database leak does not yield usable cookies.
3. **CSRF defence on state-changing requests.** Required and tested. `SameSite=Lax` alone is not treated as sufficient. The mechanism is decided in the auth phase, with options and tradeoffs presented then. Candidates to include: a token stored on the session row, `Origin` / `Sec-Fetch-Site` checks, and a double-submit cookie (alone or combined). State-changing operations never use `GET`.
4. **New session id on login.** A pre-login cookie value is never reused, which prevents session fixation.
5. **Idle and absolute timeouts.** A session expires after inactivity (idle) and at a hard maximum age (absolute); sliding the idle timeout never extends past the absolute one. Expiry is **checked on every read**. Sliding the idle expiry must **not cause a database write per request**: `last_seen_at` and the idle expiry are updated at most once per N minutes (configurable). The cost is that the stored idle expiry can lag real activity by up to N minutes, which is negligible against a 7-day idle timeout.
6. **"Log out everywhere" deletes all of the user's session rows** (hard delete, matching the membership approach in ADR 0002).
7. **Expired-session cleanup runs as a background job** (ADR 0005). It is hygiene only: correctness never depends on it, because rule 5 rejects expired sessions at read time.
8. **Same-site frontend and API, in development and production.** Both must share one registrable domain (for example `app.example.com` and `api.example.com`), or be served from one origin through a reverse proxy. This affects hosting (final phase) and the repo and frontend setup (ADR 0007). In development, `localhost` on different ports is same-site, so this is easy to miss until deployment.
9. **No refresh-token rotation is implemented.** The README and any other public description of this project must not claim it is. See "Reference" below.

### Confirmed defaults (all configurable constants)

- **argon2id** for password hashing.
- Changing a password **rotates the current session id and revokes all other sessions**.
- Initial timeouts: **7 days idle, 30 days absolute**. The last-seen update interval N is also a constant.

A user-visible **session list** (view and revoke individual sessions) is **not core**; it is on the optional stretch list.

### Table classification (ADR 0001, rule 6)

| Table | Class | Reason |
|---|---|---|
| `sessions` | **global** | Identity-only by design; carries no `organization_id` and no role. Reached only by session-id hash or by user id. |

Tables added later in the auth phase (for example password-reset tokens) must be classified when created. The ADR 0001 CI check fails if they are not.

### When B or C would be the right call instead

- **B (JWT + refresh):** a **mobile app** or **public API for third-party clients**; **separate services** that must verify identity without calling the session database; frontend and API that cannot share a site. Cost of switching: add token issuance, rotation and reuse detection alongside sessions; the identity-only rule (ADR 0002) carries over unchanged.
- **C (hosted provider):** no appetite to own credential storage, MFA and password reset; enterprise **SSO / SAML** or compliance demands arriving soon; a small team in production. Cost of switching: replace the login flow, map provider users to `users`, keep our own sessions or verify provider tokens.

### Optional stretch (not built now)

These can be added later, most with their own ADR, and are listed in the project brief: a **user-visible session list**, plus two items from Option B's family: **API tokens** (personal access tokens or API keys with hashed storage, expiry and revocation, for non-browser clients) and **remember-me rotation** (a long-lived, hashed, rotating token that mints new sessions, with reuse detection).

## Consequences

**Easier**
- Instant revocation for logout, "log out everywhere", password change and removal.
- Smaller attack surface: no tokens readable by JavaScript, nothing to sign, no key rotation.
- One mental model: the session says *who*, the database says *what they may do*.

**Harder**
- A database read on every request (the session), plus the membership lookup from ADR 0002.
- CSRF defence is our responsibility and must be tested.
- Frontend and API must be same-site: no hosting the frontend on one provider's shared domain and the API on another's. Public-suffix domains such as `*.vercel.app` or `*.onrender.com` are separate sites per subdomain. This feeds into ADR 0007 and the hosting step.
- Mobile apps and third-party API consumers are not served; they would need the stretch items or Option B.

**Known gaps (named, not hidden)**
- This project does not demonstrate JWT or refresh-token rotation in code. The "Reference" section explains it.
- No MFA, and no OAuth in core (OAuth is a stretch item and would end by creating a session).
- Login rate limiting and account-enumeration resistance on sign-up, login and password reset are separate auth-phase items in the brief.
- Device information stored on sessions is personal-ish data (user agent, possibly IP). It is kept minimal; retention follows the cleanup job.

**Required tests** (`CLAUDE.md` rule 6)
- The session cookie has `HttpOnly`, `Secure` and `SameSite=Lax`.
- Only a hash of the session id is stored; the raw id never appears in the database.
- Login always issues a new session id; a cookie value sent before login is never accepted afterwards (fixation).
- An idle-expired and an absolute-expired session are rejected even when the cleanup job has not run.
- A session grants no organization access by itself: a valid session without a membership gets 403 on every organization-scoped route (parameterized over the route list).
- A role change or removal in the database takes effect on the next request with the same cookie.
- "Log out everywhere" deletes all of that user's session rows and a second device's cookie is rejected afterwards.
- A state-changing request without valid CSRF defence is rejected; a route audit shows no `GET` handler mutates data.
- The cleanup job deletes only expired sessions, and does not touch live ones.
- The ADR 0001 classification test knows `sessions` is global and has no `organization_id`.
- A password change revokes the user's other sessions and rotates the current session id.
- Sliding idle expiry: many requests inside the N-minute interval cause no session write; a request after the interval updates `last_seen_at` and the idle expiry, and never past the absolute expiry.
- The timeouts, the update interval N and the hashing parameters are configuration constants, not hard-coded.

## Diagram

Decision flow (source: [docs/diagrams/0003-auth-decision.mmd](../diagrams/0003-auth-decision.mmd)):

```mermaid
flowchart TD
    Q{"How does the app know<br/>who is making a request?"}
    Q --> A["A. Server-side sessions<br/>opaque cookie + hashed session row"]
    Q --> B["B. JWT access token +<br/>rotating refresh token"]
    Q --> C["C. Hosted auth provider"]

    A ==>|"chosen (ADR 0003)"| D["Identity-only sessions<br/>membership and role looked up per request (ADR 0002)<br/>instant revocation, log out everywhere<br/>same-site frontend and API"]
    B -.->|"revisit if"| RB["Mobile app, public API,<br/>or separate services verifying tokens without the DB"]
    C -.->|"revisit if"| RC["No appetite to own credentials, MFA, SSO,<br/>or enterprise SAML needed soon"]

    B -.->|"explained only, not built"| X["Optional stretch<br/>API tokens, remember-me rotation"]

    classDef chosen stroke-width:3px
    class A chosen
```

Data shape (source: [docs/diagrams/0003-sessions-er.mmd](../diagrams/0003-sessions-er.mmd)). Column types are placeholders; the password column shape is decided in the auth phase.

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : "has"

    USERS {
        uuid id PK
        text email "globally unique, case-insensitive (ADR 0002)"
        text password_hash "argon2id, column shape decided in the auth phase"
    }
    SESSIONS {
        text id_hash PK "hash of the cookie value, never the raw id"
        uuid user_id FK "NOT NULL, identity only"
        timestamptz created_at
        timestamptz last_seen_at
        timestamptz idle_expires_at
        timestamptz absolute_expires_at
        text device_info "minimized, no organization_id and no role"
    }
```

Session lifecycle: login, an organization request, log out everywhere and cleanup (source: [docs/diagrams/0003-session-lifecycle-sequence.mmd](../diagrams/0003-session-lifecycle-sequence.mmd)):

```mermaid
sequenceDiagram
    autonumber
    actor User as Browser
    participant API
    participant DB as PostgreSQL
    participant Job as Cleanup job

    User->>API: Login with email and password
    API->>DB: Select user by email
    DB-->>API: User with password hash
    API->>API: Verify password (argon2id)
    API->>DB: Insert session (hash of a NEW random id, expiries)
    API-->>User: Set-Cookie (HttpOnly, Secure, SameSite=Lax)

    Note over User,DB: Later, a state-changing request for an organization
    User->>API: Create project in org (cookie and CSRF defence)
    API->>API: Check CSRF defence
    API->>DB: Select session by hash
    DB-->>API: Session (identity only)
    API->>API: Reject if idle or absolute expiry has passed
    API->>DB: Select membership where organization_id and user_id
    DB-->>API: Membership with role, or no row
    alt No membership row
        API-->>User: 403 Forbidden (fail closed)
    else Member with permission
        API->>DB: Extend idle expiry, at most once per N minutes (never past absolute expiry)
        API-->>User: 201 Created
    end

    Note over User,DB: Log out everywhere
    User->>API: Log out everywhere
    API->>DB: Delete all session rows for this user
    API-->>User: Clear cookie

    Note over Job,DB: Hygiene only, correctness never depends on it
    Job->>DB: Delete sessions past their expiry
```

## Reference: how Option B works (explained, not built)

This section exists so the trade-off is understood in depth. **None of it is implemented in this project.**

**The mechanism.** The client holds a short-lived **access token** (a signed JWT, minutes) and a long-lived **refresh token** (opaque, stored hashed on the server). When the access token expires, the client sends the refresh token and receives a new pair. Each refresh token is **single-use**: using it marks it spent and issues its successor. All tokens descended from one login form a **family**.

**Reuse detection.** If a spent refresh token is presented again, either the legitimate client or a thief is holding a stale copy, and the server cannot tell which. The safe response is to **revoke the entire family**, forcing a fresh login. That turns a stolen refresh token into a short-lived problem: the first party to use it after the other invalidates the thief or the user.

**The multi-tab race.** Two browser tabs share one refresh token. Both notice the access token has expired and both refresh at nearly the same moment. The first request wins and spends token R1. The second arrives carrying the now-spent R1, which looks exactly like theft, so strict reuse detection revokes the family and **logs the user out of every tab** for no real reason. Typical mitigations:
- **Single-flight refresh on the client:** one tab refreshes while the others wait (for example with the Web Locks API or a `BroadcastChannel`).
- **A short grace window (leeway):** the server accepts a just-spent token for a few seconds without treating it as reuse.
- **Making the refresh response idempotent** within that window.
Each mitigation trades a little security (a larger window in which a stolen token works) for fewer false logouts.

**Why this project did not choose it.** Instant revocation, and removing a member immediately (ADR 0002), need a database check on every request anyway. Access-token revocation then needs a denylist or very short lifetimes, which recreates the lookup JWT was meant to avoid, and adds rotation, reuse detection and the race above on top. For a first-party web app that is more code for a worse security posture. B is the right tool for mobile or public-API clients, which is why API tokens remain a stretch item.

Source: [docs/diagrams/0003-refresh-rotation-reference-sequence.mmd](../diagrams/0003-refresh-rotation-reference-sequence.mmd).

```mermaid
sequenceDiagram
    autonumber
    participant Tab1
    participant Tab2
    participant API
    participant DB as PostgreSQL
    actor Thief as Attacker with a stolen token

    Note over Tab1,Thief: Reference only. Option B, explained in ADR 0003 and NOT implemented
    Tab1->>API: Login
    API->>DB: Create token family F, store hash of refresh token R1
    API-->>Tab1: Access token A1 (short-lived) and refresh token R1
    Note over Tab1,Tab2: Both tabs hold R1 and A1 expires

    Tab1->>API: Refresh with R1
    API->>DB: Mark R1 as used, store hash of R2 in family F
    API-->>Tab1: Access token A2 and refresh token R2

    Tab2->>API: Refresh with R1 (sent at nearly the same moment)
    API->>DB: R1 was already used
    alt Strict reuse detection
        API->>DB: Revoke the whole family F
        API-->>Tab2: 401, both tabs are logged out
    else Short grace window (leeway of a few seconds)
        API->>DB: Accept R1 once more, issue a fresh token in family F
        API-->>Tab2: New access and refresh tokens
    end

    Note over Tab1,Thief: Much later
    Thief->>API: Refresh with stolen R1
    API->>DB: R1 already used, outside the grace window
    API->>DB: Revoke the whole family F
    API-->>Thief: 401
    Note over Tab1,Thief: The real user is logged out too and must log in again
```

## How I'd explain this in an interview

"I used server-side sessions: an opaque random id in an HttpOnly, Secure, SameSite=Lax cookie, with only its hash stored in Postgres. The session says who you are and nothing else; your organization membership and role are looked up on every request, so removing someone or changing their role takes effect immediately. I chose that over JWT because I already need a database check per request for membership, which removes JWT's main advantage, and sessions revoke instantly. I understand the JWT alternative well: a short-lived access token plus a single-use, rotating refresh token in a family, where reuse of a spent token revokes the whole family. The tricky part is the multi-tab race, where two tabs refresh at once and the second looks like theft, so you need single-flight refresh on the client or a short grace window on the server. I didn't build that, and I say so. I'd pick it for a mobile app or a public API. The cost of my choice is CSRF defence, which I test, and that the frontend and API must be same-site, which affects hosting."

**Περίληψη:** Επιλέξαμε server-side sessions με opaque cookie (HttpOnly, Secure, SameSite=Lax) και αποθήκευση μόνο του hash στη βάση. Το session δείχνει μόνο ποιος είναι ο χρήστης, ενώ το membership και ο ρόλος διαβάζονται σε κάθε αίτημα, οπότε η αφαίρεση μέλους ισχύει άμεσα. Απαιτούνται CSRF defence, idle και absolute timeouts, "log out everywhere" και cleanup job, και το frontend με το API πρέπει να είναι same-site, κάτι που επηρεάζει το hosting. Το JWT με rotating refresh tokens εξηγείται αναλυτικά (reuse detection, multi-tab race) αλλά δεν υλοποιείται, και δεν πρέπει να ισχυριστούμε ότι υλοποιείται.

## Amendments

### 2026-10-21: a session without a membership gets 404 on organization-scoped routes

- **What changed:** the required test "a valid session without a membership gets 403 on every organization-scoped route" now expects **404**, and the session lifecycle diagram's "403 Forbidden (fail closed)" for "No membership row" shows the original behavior. ADR 0011 decides that a user with no membership gets the same 404 as an unknown organization; a member who lacks a permission still gets 403. Sessions remain identity-only (rule 1): the organization comes from the URL path and is verified against the database on every request.
- **Caused by:** ADR 0011 (active organization selection).
- **The original text and the diagram above are unchanged.**

### 2026-11-06: the auth mechanics are decided in ADR 0013

- **What changed:** the three things this ADR left to the auth phase are decided in [ADR 0013](0013-auth-mechanics.md). (1) **CSRF (rule 3):** Origin and `Sec-Fetch-Site` checks plus a token stored on the session row and rotated with the session id; a non-`GET` request that carries neither header is rejected. (2) **The Stripe webhook exemption** (candidate amendment A10 of the brief): only a route that declares `policy: "webhook"` may declare `csrf: "exempt"`, and that policy is refused until the Stripe step. (3) **The password column shape:** the hash is in a separate table `user_credentials`, not a column of `users`; the ER sketch above shows a placeholder.
- **Also differs from the sketch above:** the session row stores no `device_info` yet (ADR 0013, D9), and carries a `csrf_token` column. The classification of `sessions` as global is unchanged, and the tables added by the auth phase (`user_credentials`, `auth_tokens`, `rate_limits`) are global too.
- **The original text and the diagrams above are unchanged.**
- **Caused by:** the owner's approval of the auth-step plan on 2026-11-06 (notes N188 to N190 in the brief).
