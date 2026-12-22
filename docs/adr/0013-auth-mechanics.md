# ADR 0013: Auth mechanics: passwords, sessions, CSRF, tokens and rate limits

- **Status:** Accepted
- **Date:** 2026-11-06

ADR 0003 chose server-side sessions and left the mechanics to the auth step: the password storage, the CSRF mechanism, the single-use tokens, the rate limits. This ADR decides them. (Number 0012 stays reserved for cross-organization maintenance, brief register row 8, so this ADR is 0013.) The plan was presented on 2026-11-06 with options and the strongest argument against each recommendation; the owner approved it with the changes recorded below. Decision notes N188 to N190 in the brief hold the process details.

## Context

Everyday analogy: a members' club. The **coat-check ticket** (the session) is already decided in ADR 0003. What is left is how someone gets a ticket in the first place and what stops a thief:
- **Getting a membership** is proving you own a mailbox. The club mails you a one-time key card; you choose your PIN (the password) only when you present the key card at the desk, so nobody can register a PIN in your name.
- **A forged errand** (CSRF) is a stranger handing the staff a note that looks like yours. The staff check where the note came from and also ask for a secret word that only your ticket's holder knows.
- **A queue limit** (rate limiting) stops one person from trying a thousand PINs at the door.

Constraints: ADR 0002 (email is unique without regard to case, no sign-up path may reveal whether an address has an account), ADR 0003 (rules 1 to 9 and the confirmed defaults), ADR 0005 (jobs carry ids only; a secret-bearing email is built by the handler, which stores only the token's hash), ADR 0007 (dependencies are exact pins, no install scripts without a decision), `CLAUDE.md` rules 5, 6, 15 and 16, and the brief's "Database roles" and "Unscoped context" sections.

## Options and decisions

Each decision lists the options, the choice, and the **strongest argument against** it.

### D1: where the password is set

- **A. At sign-up** (the usual way). Pro: familiar. Con: an attacker can register a victim's address with the attacker's own password; if the victim later verifies the address, the attacker's password is on the victim's account (the "pre-hijacking" attack class). Replacing the credential on a repeated sign-up does not close it, and the account must also be hashed (and so timed) at sign-up.
- **B. At the link click** (chosen). Sign-up takes a name and an email only. The verification link opens a page where the person chooses a password; `POST /auth/verify {token, password}` consumes the token, stores the hash and marks the address verified in one transaction. Nobody can set a password without the mailbox, sign-up hashes nothing, and one endpoint shape (token plus new password) serves both verification and reset.
- **Strongest argument against B:** it is unusual, a person who abandons the page has an account row with no password, and the link must stay valid long enough to be used (24 hours).
- **Rules that come with B.**
  1. **The token travels in the URL fragment**: `/verify#token=...` and `/reset#token=...`, never a query string. A fragment is not sent to any server, so it appears in no access log, proxy log or `Referer`. The SPA reads it into memory and scrubs the URL with `history.replaceState` at once.
  2. **The SPA host sends `Referrer-Policy: no-referrer`** (the dev server and a `<meta>` tag in stop 7; the production header is a deploy item).
  3. **A token is consumed only by the `POST`.** The link opens a page, and opening it changes nothing. Email security scanners and link previewers fetch links with a `GET` and cannot run the page's script, so they cannot burn a token.
  4. **TTLs: 24 hours for verification, 1 hour for password reset.** Both are constants in one module (D4's constants file).
  5. **A verification token cannot overwrite a password**: `POST /auth/verify` refuses (the same `invalid_or_expired_token`) when the user already has a credential row, and consuming a token deletes the user's other live tokens of that purpose.
  6. `buildLink` (packages/core) gains an encoded `fragment` parameter in stop 5; its base-URL rules do not change.
- **An unverified user can do nothing**: there is no credential and no session until the link is used.

### D2: where the password hash lives

- **A. A column on `users`.** Simple, but a future `select *` puts a hash in a response, and the runtime role's grants cannot separate "read the email" from "read the hash".
- **B. A table `user_credentials`** (chosen): `user_id` primary key and foreign key, `password_hash`, `password_changed_at`. A later OAuth user simply has no row; erasure deletes one row; the grants name two columns.
- **Strongest argument against:** one more table, grant, classification line and join for a 1:1 relation. A column-level `SELECT` grant would be almost as safe, but login must read the hash, so the grant could not exclude it.

### D3: CSRF

`SameSite=Lax` alone is not enough (ADR 0003 rule 3).
- **A. Origin and fetch-metadata headers only.** Stateless. Against: relies wholly on browser headers.
- **B. A, plus a token on the session row** (chosen). Two independent layers, and the header layer also covers pre-session routes (login CSRF).
- **C. A, plus a signed double-submit cookie.** Against: a server secret to rotate and a second cookie a sibling subdomain could overwrite.
- **The algorithm** (diagram below), for every non-safe method (anything but `GET`, `HEAD`, `OPTIONS`):
  1. If `Sec-Fetch-Site` is present it must be `same-origin`; any other value (`same-site`, `cross-site`, `none`) is rejected.
  2. If `Origin` is present it must equal the configured app origin exactly (`null` is rejected).
  3. **If both headers are absent, a non-`GET` request is rejected** (403). Non-browser clients are not served (ADR 0003: API tokens are a stretch item), so there is nothing to allow.
  4. A route that needs a session must also send `X-CSRF-Token`, compared in **constant time** with the session's token (both sides hashed to a fixed length first, then `timingSafeEqual`).
  5. **The token is rotated with the session id**: at login and at a password change. It is stored raw on the session row; a database leak yields tokens that are useless without the cookie value, of which only the hash is stored.
- **Exemption.** A route's config declares a `policy`. Only `policy: "webhook"` may also say `csrf: "exempt"` (Stripe documents that its route must be exempt; candidate amendment A10), and `"webhook"` is rejected at registration until the Stripe step. A registration hook refuses any other exemption, and a test lists every route with its CSRF status and asserts the exempt list is empty today.
- **Strongest argument against B:** it adds a column and a duty for every client, and the stored token is one more secret to keep out of logs (redaction gets `csrf`).

### D4: rate limiting

- **Limited:** login (per IP and per account), sign-up (per IP), forgot-password (per IP and per account), verification resend (per IP and per account). The account key is a hash of the **submitted** email whether or not the account exists, so a 429 reveals nothing, and limits are checked **before** any hashing so the limiter also protects the CPU.
- **Algorithm:** fixed windows, one `INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count` per attempt, committed in its own transaction so a failing request still counts. The burst at a window boundary is a stated weakness. A successful login does not reset a counter (an attacker could interleave a login of their own account).
- **Where the state lives:** **Postgres** (chosen), a global table `rate_limits` keyed by bucket, key hash and window start. It works across any number of API instances with no new infrastructure; the cost is one small write on four routes (not the hot path); cleanup rides the session cleanup job. Alternatives: in memory (each instance has its own counters, a restart resets them) and Redis (a new service to run and secure).
- **The limits are constants in one module** (`packages/shared`, with the session lifetimes, TTLs, hashing parameters and password policy), and tests move time by **backdating rows**, never by sleeping. Initial values: login 30 per IP and 10 per account per 15 minutes; sign-up 10 per IP per hour; forgot-password 10 per IP and 3 per account per hour; resend 10 per IP and 3 per account per hour.
- **Response:** `429` with `Retry-After` and one body, `{ "error": "rate_limited" }`, identical for known and unknown accounts.
- **Client IP:** Fastify `trustProxy` is `false` unless `TRUSTED_PROXY_HOPS` is set to an integer; it is never `true`.
- **The account-throttling trade-off, recorded.** Because the account key is the email, **an attacker who knows a victim's address can slow the victim's login**: ten bad attempts lock that address for the rest of the 15-minute window. We accept it because the alternative (no per-account limit) lets one botnet guess slowly across many IPs, the window is short, and the lock gives the attacker no access. A per-account lock also cannot be proven to hit only attackers, which is why the response never says which key tripped.
- **Strongest argument against Postgres:** under attack the limiter itself writes a row per attempt. Mitigation: it is far cheaper than the argon2 work it prevents, and a coarse per-IP check can move to memory in front of it later.

### D5: where the cleanup schedule is registered

Options A (`ensureQueues`, run by `ops migrate` under the migration role), B (the worker at start) and C (a separate `ops` command) are in note N171. **A is chosen.** One place, idempotent, under the role that already creates queues; the runtime role needs nothing more. Strongest argument against A: a schedule's payload is fixed at registration, so every firing carries the same `correlationId`; for a cleanup job that is harmless and the job id is unique per firing. Rule for which worker schedules: any worker may run `schedule: true` (note N172: two schedulers create one firing per slot); the API runs `schedule: false` (N152). Scheduling does not run inside a transaction under A, so spike S3 stays history and the registry-cron test is its successor.

### D6: the real-browser pass is its own stop

Playwright, an `e2e` CI job (separate from `check`, no skip condition) and the axe pass with `color-contrast` are stop 8. Strongest argument against: the screens (stop 7) are untested in a browser for a whole stop; the hand check at 390 px at the end of stop 7 mitigates it. Browsers are cached in CI, the two required controls (a low-contrast page and an overflowing page must fail) stay, and the Playwright release is at least 14 days old (D10's rule).

### D7: password hashing

**Node's built-in `crypto.argon2`** (present on Node 24.22.0 with OpenSSL 3.5.8: m=19456 KiB, t=2, p=1 took 45 ms here) instead of a dependency: no package, no install script, `allowBuilds` unchanged. Parameters are the **OWASP minimum, m=19456 KiB, t=2, p=1**, a 16-byte salt and a 32-byte tag, stored in a PHC string with a strict parser, with a rehash on login when the stored parameters are weaker than the constants. Stop 2 reads the API's stability status in the Node documentation; **if it prints an experimental warning, work stops and the owner decides; the warning is never suppressed silently.** Strongest argument against: the parameters are the minimum and the API is new in Node.

### D8: the web router

`react-router` **8.4.0**, as note N96 recorded (published 2026-09-15; it has no install script; peers React 19.2.7 or newer), not the newer 8.5.1. **No TanStack Query now:** auth needs one query and a few mutations, which a small typed `fetch` client covers; Query arrives with the first list screen. Strongest argument against: ADR 0007 names Query as the default server-state tool.

### D9: no device information on sessions

The session row stores no user agent and no IP. This **differs from the placeholder `device_info` column in ADR 0003's ER sketch** (whose own text says its column types are placeholders). Strongest argument against: the later session list will want a device label; adding a nullable column then is one migration, and until a screen reads the value it is personal data with no consumer.

### D10: the ADR number and the cookie library

ADR **0013**. **`@fastify/cookie`** for parsing and setting cookies, at a release at least 14 days old (11.1.3, published 2026-10-08; 11.1.4 and 11.1.5 are 10 days old). Strongest argument against: about 30 lines of our own code would avoid two new dependencies.

## Further rules decided with the plan

- **Sessions** are those of ADR 0003: 7 days idle, 30 days absolute, a 5-minute touch interval, all constants. The token is 32 random bytes (base64url); only its SHA-256 is stored. The cookie is `__Host-sid` with `HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain`. Whether Chromium accepts a `Secure` cookie from `http://127.0.0.1` is proven in stop 8; if not, a dev-only name is the fallback and the owner is told. Login deletes the presented session and creates a new id (fixation). A password change or reset deletes every session of the user except, for a change, a replaced current one.
- **Expiry is decided by the database clock** (`now()` inside the one statement), never by the application's clock; tests backdate rows through the migration role.
- **Enumeration.** Every response in the table below is the same for known and unknown addresses: sign-up and resend and forgot-password answer `202` always; login answers one `401 invalid_credentials` for an unknown address, an unverified one (it has no credential) and a wrong password; a bad, expired, reused or wrong-purpose token gets one `400 invalid_or_expired_token`. An existing verified account that is signed up again receives an `account-exists` email with login and reset links and **no token**.
- **Timing is tested by mechanism, not by the clock.** A login always performs **exactly one password verification**: against the stored hash, or against a dummy hash made at start with the current parameters when the account or its credential does not exist. A test counts the calls on every login path and fails if one path makes zero or two. **No test asserts wall-clock time in CI**: a measured timing experiment is a documented local check outside `pnpm test`. Known residual difference: forgot-password for an unknown address skips one enqueue insert.
- **Emails** go through `email.send` (ids only). The handler generates the token, stores its hash and sends; a retry replaces the first token. New templates: `verify-email`, `account-exists`, `password-reset`. Tokens never appear in logs.
- **Foreign keys: a deliberate exception.** The data foundation made every foreign key `ON DELETE RESTRICT` (note N126). The new tables `user_credentials`, `sessions` and `auth_tokens` use **`ON DELETE CASCADE`** on `user_id`, because each is a credential derived from the user and worthless without it. `rate_limits` has no foreign key. The runtime role has no `DELETE` on `users`, so a cascade can only fire from the migration or erasure work. **A test pins every foreign-key action in the catalog** (RESTRICT for the data foundation's keys, CASCADE for exactly these three), so changing one is a visible decision.
- **Abandoned unverified users are left in place.** The runtime role cannot delete users, so a sign-up that is never completed stays as a row holding an address of a person who never consented. The rate limits bound how fast these accumulate. This is revisited with the erasure work of the audit step (landing row in the brief).
- **Route policy minimum.** Every route declares `public` or `session`; an `onRoute` hook refuses a route without one and a test lists them all. The full registry and the organization policies belong to the authorization foundation, which extends this.
- **Logging.** `csrf`, `session` and `sid` join the redaction (`password`, `token`, `cookie`, `set-cookie` and `authorization` already exist, note N165). Stop 3 builds a lint rule that bans `.child(` on `request.log` and `app.log` in `apps/api`, with a fixture. Sentinels are made at run time (rule 15).
- **Dependencies.** The repository configures no `minimumReleaseAge`; pnpm's built-in default is 1440 minutes (one day), non-strict (read in the changelogs of pnpm 12.9.1 and of the pinned 12.14.0, and shown by an install with 12.14.0 in a scratch project, note N189). Configuring a minimum explicitly makes it strict, so whether the 14 days become a policy in `pnpm-workspace.yaml` (pinned by the pnpm policy test) is a decision for stop 3, with the effect on transitive dependencies evaluated first (landing row). The **14-day convention of the design step applies to every new dependency**: a version is used only if it was published at least 14 days before the day it is added, unless a security fix forces a newer one, and then the owner is told. Exact pins, no install script, `allowBuilds` unchanged, `pnpm-workspace.yaml` read after each add (note N37).
- **Hosting.** One origin behind a proxy that strips `/api` is what is proven. Subdomain hosting (`app.` and `api.`) would need CORS with credentials, which is not built and not claimed.


## The flows: exact responses and emails

| Request | Case | Response | Email (through `email.send`) |
|---|---|---|---|
| `POST /auth/sign-up` {name, email} | new, or existing and unverified | `202 {status: "check_email"}` | `verify-email` with a link |
| | existing and verified | the identical `202` | `account-exists`: login and reset links, no token |
| | invalid body | `400` (shape only, reveals nothing about accounts) | none |
| `POST /auth/verify` {token, password} | valid token, no credential yet | `200`, password stored, address verified, **no session** | none |
| | unknown, expired, reused, wrong purpose, or a credential exists | one `400 invalid_or_expired_token` | none |
| `POST /auth/login` {email, password} | right password, verified | `200 {user, csrfToken}` and the cookie | none |
| | unknown address, unverified (no credential), wrong password | one `401 invalid_credentials`, exactly one verification | none |
| `POST /auth/forgot-password` {email} | any address | `202` always | `password-reset` if a verified account exists, `verify-email` if an unverified one does, nothing otherwise |
| `POST /auth/reset-password` {token, password} | valid | `200`, every session of the user deleted, no auto-login | none |
| `POST /auth/resend-verification` {email} | any address | `202` always | as sign-up |
| `POST /auth/logout`, `/auth/logout-all` | with a session | `204`, cookie cleared, idempotent | none |
| `POST /auth/change-password` {current, new} | with a session | `200`, other sessions deleted, current id and CSRF token rotated | none |
| `GET /auth/me` | with a session | `200 {user, csrfToken}` | none |
| any of the above | over a rate limit | `429 {error: "rate_limited"}` and `Retry-After` | none |

## Consequences

**Easier:** one token endpoint shape for verification and reset; no password hashing at sign-up; a CSRF check that also covers login; a limiter that works on any number of API instances.

**Harder:** the web app must read a fragment and send a header on every write; a person must follow the link to finish sign-up; the rate-limit table adds writes; the throttling trade-off above is real.

**Known gaps (named):** subdomain hosting; abandoned users; the burst at a fixed-window boundary; the one-insert difference in forgot-password; no CSP or full security headers (hardening); no breach-list check of passwords; the production `Referrer-Policy` header; `crypto.argon2` is new.

**Required tests** (each with a negative control and a mutation on the real file; `CLAUDE.md` rule 6):
- The tests of ADR 0003's list (cookie flags, hash-only storage, fixation, idle and absolute expiry without the cleanup job, log out everywhere, the CSRF rejection, the touch interval, classification of `sessions`, the password change).
- CSRF: every non-`GET` route is rejected with a foreign `Origin`, with `Sec-Fetch-Site: cross-site`, with both headers absent, and with a missing or wrong `X-CSRF-Token`; the exempt list is empty; no `GET` handler mutates; the token is rotated with the session id.
- Tokens: replay, expiry, wrong purpose, a resend invalidating the first link, a verification token refused when a credential exists, single use under two concurrent requests.
- Rate limits: per IP and per account, the window by backdated rows, a spoofed `X-Forwarded-For` ignored with zero hops, one identical 429 for known and unknown.
- Enumeration: identical status and body for every case in the plan's table; exactly one verification per login path.
- Hashing: parameters, an RFC 9106 vector, the PHC parser's refusals, the rehash upgrade.
- Logging: run-time sentinels for password, token, cookie and csrf through the real logger; the `.child(` lint fixture; nothing secret in a URL.
- Data: leak and classification tests for the four tables, the grants manifest, the expected catalog, the export allowlist, the foreign-key action pin, and cross-user tests for each scope function.
- The route-policy minimum test; the cleanup job deletes only expired rows (cron-once test on the real tables).
- The real-browser pass of stop 8.

## Diagrams

Decisions (source: [docs/diagrams/0013-auth-decisions.mmd](../diagrams/0013-auth-decisions.mmd)):

```mermaid
flowchart TD
    %% ADR 0013: the ten decisions of the auth step and what each one chose (owner's answers, 2026-11-06).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    Q["Auth step: how do people get in, and stay in?"] --> D1{"D1 Where is the password set?"}
    D1 -->|"chosen B"| D1B["At the link click, token in the URL fragment"]
    D1 -.->|"A, rejected"| D1A["At sign-up (pre-hijacking risk)"]
    Q --> D2{"D2 Where does the hash live?"}
    D2 -->|chosen| D2B["user_credentials table"]
    D2 -.->|rejected| D2A["column on users"]
    Q --> D3{"D3 CSRF"}
    D3 -->|chosen| D3B["Origin and Sec-Fetch-Site plus a token on the session row"]
    D3 -.->|rejected| D3A["A: headers only"]
    D3 -.->|rejected| D3C["C: signed double-submit cookie"]
    Q --> D4{"D4 Rate-limit state"}
    D4 -->|chosen| D4P["Postgres, fixed windows"]
    D4 -.->|rejected| D4M["In memory"]
    D4 -.->|rejected| D4R["Redis"]
    Q --> D5{"D5 Where are schedules registered?"}
    D5 -->|"chosen A"| D5A["ensureQueues under the migration role"]
    D5 -.->|rejected| D5B["B worker at start, C ops command"]
    Q --> D6["D6 Playwright and axe: their own stop"]
    Q --> D7["D7 Built-in crypto.argon2, OWASP minimum parameters"]
    Q --> D8["D8 react-router 8.4.0, no TanStack Query now"]
    Q --> D9["D9 No device information on sessions"]
    Q --> D10["D10 ADR number 0013; @fastify/cookie"]
```

Data (source: [docs/diagrams/0013-auth-er.mmd](../diagrams/0013-auth-er.mmd)):

```mermaid
erDiagram
    %% ADR 0013: the data of the auth step, AS BUILT in stop 1a (migrations 0003 and 0004, 2026-11-07). All four new tables are GLOBAL.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    USERS ||--o| USER_CREDENTIALS : "has at most one (ON DELETE CASCADE)"
    USERS ||--o{ SESSIONS : "has (ON DELETE CASCADE)"
    USERS ||--o{ AUTH_TOKENS : "has (ON DELETE CASCADE)"

    USERS {
        uuid id PK
        text email "unique on lower(email), immutable for the runtime role"
        text name "immutable for the runtime role"
        timestamptz email_verified_at "NULL until the link is used. The only users column the runtime role may UPDATE"
    }
    USER_CREDENTIALS {
        uuid user_id PK "also FK users, so one password per user. Runtime: no UPDATE on it, no DELETE"
        text password_hash "CHECK starts with $argon2id$ and length <= 255. Runtime UPDATE"
        timestamptz password_changed_at "NOT NULL, default now(). Runtime UPDATE"
    }
    SESSIONS {
        bytea id_hash PK "SHA-256 of the cookie value, CHECK length = 32"
        uuid user_id FK "NOT NULL, indexed (sessions_user_id_idx), never updatable"
        text csrf_token "CHECK exactly 43 base64url characters, never updatable. Rotated by delete and insert with the id"
        timestamptz created_at "default now(), never updatable"
        timestamptz last_seen_at "NOT NULL, default now(). Runtime UPDATE"
        timestamptz idle_expires_at "NOT NULL, CHECK idle <= absolute. Runtime UPDATE"
        timestamptz absolute_expires_at "NOT NULL, never updatable"
    }
    AUTH_TOKENS {
        bytea token_hash PK "SHA-256 of the emailed token, CHECK length = 32"
        uuid user_id FK "NOT NULL, never updatable"
        text purpose "CHECK in (email_verification, password_reset), never updatable"
        timestamptz expires_at "NOT NULL, CHECK expires_at > created_at, never updatable"
        timestamptz consumed_at "NULL while live. The only updatable column. Partial UNIQUE (user_id, purpose) WHERE consumed_at IS NULL"
        timestamptz created_at "default now(), never updatable"
    }
    RATE_LIMITS {
        text bucket PK "CHECK ^[a-z][a-z-]{0,39}$"
        bytea key_hash PK "HMAC-SHA-256 of an IP or of a submitted email, CHECK length = 32"
        timestamptz window_start PK "start of the fixed window, computed in the database"
        int count "NOT NULL, CHECK >= 0. No foreign key, whole-table runtime UPDATE and DELETE"
    }
```

Sign-up, verification and login (source: [docs/diagrams/0013-auth-flows-sequence.mmd](../diagrams/0013-auth-flows-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0013: sign-up, verification (the password is set at the link click, D1-B), login and logout, AS BUILT in stop 5a (2026-11-09).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    actor B as Browser (SPA)
    participant API
    participant DB as PostgreSQL
    participant W as Worker
    participant M as Mail transport

    B->>API: POST /auth/sign-up {name, email} (CSRF layer 1, then the limits per address and per email)
    API->>DB: one transaction: ensureByEmail, enqueue email.send {userId, template}
    Note over API,DB: template = verify-email (new or unverified) or account-exists (verified). The response is the same 202 for every case.
    API-->>B: 202 check_email
    W->>DB: one transaction: read the user and, for verify-email, replace the live token with the SHA-256 of a new one (24 h)
    W->>M: email with /verify and the token in the URL fragment, sent after the transaction has closed
    Note over W,M: A retry of the job makes a new token, so the link of the earlier attempt stops working. account-exists holds no token.
    B->>B: the user clicks the link, the SPA reads the fragment, then scrubs the URL (replaceState)
    B->>API: POST /auth/verify {token, password} (CSRF layer 1, then the limit per address)
    alt the password fails a rule that needs no account
        API-->>B: 400 with its code (password_too_short, password_too_long, password_too_common, password_invalid_characters), nothing consumed
    else the token is malformed
        API-->>B: 400 invalid_or_expired_token, with no database read
    else the password passes
        API->>API: hash the password outside any transaction (a full gate is a 503 and consumes nothing)
        API->>DB: one transaction: read the token's user, lock the users row, consume the token (UPDATE ... WHERE live), read the user
        alt no token was consumed
            API-->>B: the one 400 invalid_or_expired_token
        else the password equals the address or its local part
            DB-->>API: rollback, so the token stays usable
            API-->>B: 400 password_rejected (generic)
        else a credential already exists
            API-->>B: the one 400 invalid_or_expired_token
        else
            API->>DB: mark the address verified, store the hash, commit
            API-->>B: 200 verified, and no session is created
        end
    end
    B->>API: POST /auth/login {email, password} (CSRF layer 1, then the limits per address and per account, before any hash)
    API->>DB: find the user and the credential
    API->>API: exactly one verification, against the stored hash or the dummy hash (a full gate is a 503)
    alt unknown address, no credential, or a wrong password
        API-->>B: the one 401 invalid_credentials, with no cookie
    else the password is right
        API->>API: if the stored cost is old, make a new hash (a failure here does not fail the login)
        API->>DB: one transaction: store the new hash if any, delete the presented session, insert a NEW session
        API-->>B: 200 user and csrfToken, Set-Cookie __Host-sid (HttpOnly, Secure, SameSite=Lax)
    end
    B->>API: POST /auth/logout (cookie and X-CSRF-Token, both proven by the guards)
    API->>DB: delete the session
    API-->>B: 204 and a cleared cookie
    Note over B,API: A repeat with the dead cookie gets the guard's 401, which clears the cookie too. The state is the same and only the status differs.
```

Forgot password and reset (source: [docs/diagrams/0013-reset-sequence.mmd](../diagrams/0013-reset-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0013: forgot password, reset, and the revocation that follows, AS BUILT in stop 5b (2026-11-10; notes N226 and N227).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    actor B as Browser (SPA)
    participant API
    participant DB as PostgreSQL
    participant W as Worker
    participant M as Mail transport

    B->>API: POST /auth/forgot-password {email} (CSRF layer 1, then the limits: 10 per address and 3 per email an hour)
    API->>DB: one transaction: find the user by the address, and enqueue email.send {userId, template} only if one exists
    Note over API,DB: verified: password-reset. Unverified: verify-email (it has no password to reset). Unknown: no job, the one stated difference (one enqueue fewer)
    API-->>B: 202 check_email, byte for byte the same for all three
    W->>DB: one transaction (email-tokens.ts, purpose fixed): lock the users row, replace the live reset token with the SHA-256 of a new one (1 h)
    W->>M: email with /reset and the token in the URL fragment, sent after the transaction has closed
    B->>B: the user clicks the link, the SPA reads the fragment, then scrubs the URL (replaceState)
    B->>API: POST /auth/reset-password {token, password} (CSRF layer 1, then 30 per address per 15 min)
    alt the password fails a rule that needs no account
        API-->>B: 400 with its code, nothing consumed, no hash
    else the token is malformed or missing
        API-->>B: 400 invalid_or_expired_token, with no database read
    else
        API->>API: hash the new password outside any transaction (a full gate is a 503 and consumes nothing)
        API->>DB: one transaction in the lock order: read the token's user, lock the users row, consume the token (UPDATE ... WHERE live)
        alt no token was consumed (unknown, expired, reused, a verification token)
            API-->>B: the one 400 invalid_or_expired_token
        else the password equals the address or its local part
            DB-->>API: rollback, so the token stays usable
            API-->>B: 400 password_rejected
        else
            API->>DB: store the new hash, delete EVERY session of the user, enqueue email.send {userId, password-changed}, commit
            API-->>B: 200 password_reset, no cookie: no auto-login, and every old cookie gets the 401 on its next request
            W->>M: "Your password was changed": a login link and a reset link, no token
        end
    end
```

The CSRF layers (source: [docs/diagrams/0013-csrf-layers.mmd](../diagrams/0013-csrf-layers.mmd)):

```mermaid
flowchart TD
    %% ADR 0013, decision D3-B: the CSRF checks for a request, in order. Designed 2026-11-06.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    R["Request"] --> M{"Method is GET, HEAD or OPTIONS?"}
    M -->|yes| OK1["No CSRF check. A GET handler never changes data (route audit test)"]
    M -->|no| X{"Route declared csrf exempt?<br/>only policy webhook may be"}
    X -->|yes| SIG["Stripe route: the signature is the defence"]
    X -->|no| F{"Sec-Fetch-Site header present?"}
    F -->|yes, not same-origin| REJ["403 csrf_rejected"]
    F -->|yes, same-origin| O{"Origin header present?"}
    F -->|no| O2{"Origin header present?"}
    O -->|"yes, not equal to the app origin"| REJ
    O -->|no or equal| CT{"Content-Type is JSON,<br/>or absent with no body?"}
    CT -->|no| REJ
    CT -->|yes| S{"Route needs a session?"}
    O2 -->|"no"| REJ
    O2 -->|"yes, not equal to the app origin"| REJ
    O2 -->|"yes, equal"| CT
    S -->|"no (login, sign-up, forgot, verify, reset)"| OK2["Allowed"]
    S -->|yes| T{"X-CSRF-Token equals the session's token?<br/>constant-time comparison"}
    T -->|no or missing| REJ
    T -->|yes| OK2
    classDef bad stroke-width:3px
    class REJ bad
```

## How I'd explain this in an interview

"ADR 0003 gave me server-side sessions; this one is the mechanics around them. I set the password only when the person clicks the emailed link, so nobody can register someone else's address with a password of their own, which is the pre-hijacking attack. The token is in the URL fragment so no server or log ever sees it, and only a POST consumes it, so a mail scanner that opens the link cannot use it up. Passwords are argon2id from Node's own crypto, with the parameters in a PHC string so I can raise them and rehash on login. For CSRF I check where the request came from, and if the browser sent neither header I refuse it, and on top of that every authenticated write carries a token stored on the session row and rotated with the session id. Rate limits live in Postgres so they hold across instances; the cost is that someone who knows your address can slow your login, which I wrote down. Enumeration is closed by returning the same answer for every case and by always doing exactly one password verification per login, which I test by counting calls and not by timing. What I did not build: CORS for a subdomain deployment, a breach-list check, and cleanup of people who never finished signing up."

**Περίληψη (Greek summary):** Ο κωδικός ορίζεται όταν ο χρήστης πατήσει το link του email (το token μπαίνει στο fragment του URL και καταναλώνεται μόνο από POST), ο hash μπαίνει σε ξεχωριστό πίνακα `user_credentials` με argon2id από τη Node. Το CSRF καλύπτεται με έλεγχο Origin και Sec-Fetch-Site και με token στο session row που αλλάζει μαζί με το session id. Το rate limiting γίνεται στο Postgres και το κόστος είναι ότι κάποιος που ξέρει το email σου μπορεί να σε καθυστερήσει. Το cleanup γίνεται με cron που καταχωρείται στο `ensureQueues`. Τα νέα foreign keys χρησιμοποιούν CASCADE ως συνειδητή εξαίρεση.

## Amendments

### 2026-11-07: stop 1a built the data model (migrations 0003 and 0004); what the build added to the decisions

- **What changed:** nothing decided above was reversed. The build made five choices the ADR left open, and the ER diagram above now shows the tables **as built**. (1) **The CSRF token's length rule:** `sessions.csrf_token` has a CHECK that it is exactly 43 base64url characters (`^[A-Za-z0-9_-]{43}$`, the encoding of 32 random bytes): an empty or short token would make "the header equals the stored value" true for a client that sends no value. (2) **How the rate-limit window is stored:** `rate_limits.window_start` is a `timestamptz`, the start of the fixed window, computed in the database (`to_timestamp(floor(extract(epoch from now()) / seconds) * seconds)`); a plain timestamp lets a test backdate a window with ordinary arithmetic and makes the cleanup "window_start < now() - interval". (3) **Two extra CHECKs on `rate_limits`:** `bucket` must be a short lowercase word list (`^[a-z][a-z-]{0,39}$`) and `key_hash` exactly 32 bytes, so a raw IP address or email cannot be stored as a key. (4) **Indexes:** the only index besides the keys and the partial unique index is `sessions_user_id_idx` ("log out everywhere" and the cascade from `users` find a user's sessions by it). **No index was built for the cleanup queries**: they run on a schedule and not per request, the tables are small at this scale, and an index on `idle_expires_at` would be updated by every touch; the cleanup predicate for sessions is `idle_expires_at < now()` alone, because the CHECK makes idle never exceed absolute. `auth_tokens` has no full index on `user_id` (the partial unique index serves only live rows), so a cascade from `users` scans it: a landing row revisits this with the erasure work. (5) **Foreign keys:** the three `ON DELETE CASCADE` keys are pinned together with the four `RESTRICT` keys of the data foundation by `packages/db/test/foreign-key-actions.test.ts`, so a change in either direction fails (note N191).
- **The grants as built** are the minimum the planned functions need: `user_credentials` SELECT, INSERT, UPDATE (`password_hash`, `password_changed_at`); `sessions` SELECT, INSERT, DELETE, UPDATE (`last_seen_at`, `idle_expires_at`); `auth_tokens` SELECT, INSERT, DELETE, UPDATE (`consumed_at`); `rate_limits` SELECT, INSERT, UPDATE, DELETE; `users` UPDATE (`email_verified_at`). The erasure role holds nothing.
- **The original text above is unchanged.** The embedded ER diagram was replaced by the as-built copy (`docs/diagrams/0013-auth-er.mmd`), as the diagram rule requires.
- **Caused by:** stop 1a of the auth step (notes N191 to N193 in the brief).

### 2026-11-07: stop 1b built the auth repositories on the unscoped scope; the signatures as built

- **Why this entry exists:** the data-layer API of this ADR was approved as part of the plan (2026-11-06) and was never written into the ADR text. It is written here, as built. Nothing decided above was reversed.
- **Where they live:** on `UnscopedScope` only (the four tables are global, register row 7), in four files each registered as an exception to the in-package raw-SQL rules (rows 25 to 28, `boundary:raw-sql` only), plus `markEmailVerified` in `email.ts`. The scope's keys map to the global tables of the classification as `users` to `users`, `user_credentials` to `credentials`, `sessions` to `sessions`, `auth_tokens` to `authTokens` and `rate_limits` to `rateLimits`; a test holds the mapping exact.
- **The rules every function follows:** expiry, windows and times are the DATABASE's `now()` inside the statement, never the application's (a test moves the process clock a year in both directions); only hashes and ids go in and out (the token, the cookie and the IP are hashed in packages/core, stop 2); a malformed hash in a LOOKUP is "nothing", in a write or a revocation it is refused with a fixed message; no error holds a value (an `AuthDataError` carries the operation and the SQLSTATE and nothing else, because the driver's and Drizzle's messages carry the failing row and the parameters).
- **Signatures, with the three differences from the plan (each needed by its own intent):**
  - `credentials.get(userId)` returns `{ passwordHash, passwordChangedAt } | null`; `credentials.set(userId, passwordHash)` creates or replaces and moves `password_changed_at` to now().
  - `sessions.create({ idHash, userId, csrfToken, idleSeconds, absoluteSeconds })`; `sessions.findValid(idHash, { touchEverySeconds, idleSeconds })` returns a `SessionIdentity { userId, csrfToken, idleExpiresAt, absoluteExpiresAt } | null` and **takes the idle lifetime as well as the touch interval (difference 1: the plan said `findValid(tokenHash, touchEverySecs)`, but a slide has to know how far to slide)**; `sessions.delete(idHash)` returns a boolean; `sessions.deleteAllForUser(userId, keep?)` returns a count; `sessions.deleteExpired()` returns a count.
  - `authTokens.issue({ userId, purpose, tokenHash, ttlSeconds })`; `authTokens.consume(purpose, tokenHash)` returns `{ userId } | null`; **`authTokens.deleteExpired()` is new (difference 2: the cleanup of stop 6 deletes expired tokens, and the plan listed no function for it)**.
  - `rateLimits.hit({ bucket, keyHash, windowSeconds })` returns `{ count, windowStart, resetsInSeconds }` (the count is the plan's; the other two feed `Retry-After`); **`rateLimits.deleteExpired(retainSeconds)` takes the retention (difference 3: the table does not store a window's length, so the caller says how long to keep one)**.
  - `users.markEmailVerified(userId)` returns a boolean and keeps the first verification time; the `User` model gains `emailVerifiedAt`.
- **`users.updated_at` is not touched by verification** (the decision of note N194, taken in note N195): verification is an event with its own column; `updated_at` means "the profile changed"; the runtime role keeps UPDATE on exactly one column of `users`.
- **Diagram:** the life of a session as built (source: [docs/diagrams/0013-session-life-sequence.mmd](../diagrams/0013-session-life-sequence.mmd)).

```mermaid
sequenceDiagram
    %% ADR 0013, stop 1b: the life of a session as the auth repositories build it (packages/db, 2026-11-07). The caller (the API, later stops) holds only the cookie
    %% value, hashes it with SHA-256 in packages/core and passes the DIGEST. Every time below is the database's now(), never the application's.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    participant API as API (a later stop)
    participant R as sessions repository
    participant DB as PostgreSQL

    Note over API,DB: Login (stop 5 calls this): a NEW session, the presented one is deleted first
    API->>R: delete(presented digest)
    R->>DB: DELETE FROM sessions WHERE id_hash = $1
    API->>R: create(digest, userId, csrfToken, idleSeconds, absoluteSeconds)
    R->>R: refuse a bad digest, uuid, CSRF token or lifetime BEFORE any statement
    R->>DB: INSERT idle = now() + idle, absolute = now() + absolute (idle clamped to absolute)

    Note over API,DB: Every request with the cookie
    API->>R: findValid(digest, touchEverySeconds, idleSeconds)
    R->>DB: SELECT WHERE id_hash AND idle_expires_at > now() AND absolute_expires_at > now()
    alt unknown, malformed or expired on either clock
        DB-->>R: no row
        R-->>API: null (the same answer for every case, and no write)
    else alive
        DB-->>R: userId, csrfToken, idle, absolute
        R->>DB: UPDATE only WHERE last_seen_at <= now() - touchEvery (set last_seen_at = now(), idle = least(now() + idle, absolute))
        Note over R,DB: Inside the interval this UPDATE matches no row: no write per request (ADR 0003 rule 5)
        R-->>API: SessionIdentity (userId, csrfToken, idle, absolute)
    end

    Note over API,DB: Logout, log out everywhere, password change
    API->>R: delete(digest)
    R->>DB: DELETE one row (true once, then false)
    API->>R: deleteAllForUser(userId, keep optional)
    R->>DB: DELETE WHERE user_id = $1 AND id_hash <> keep (a malformed keep is refused, not ignored)

    Note over API,DB: Hygiene, a scheduled job (stop 6): correctness never depends on it
    API->>R: deleteExpired()
    R->>DB: DELETE WHERE idle_expires_at < now() OR absolute_expires_at < now()
```

- **The original text above is unchanged.**
- **Caused by:** stop 1b of the auth step (notes N195 to N199 in the brief).

### 2026-11-07: stop 2 built password hashing and policy in packages/core; what the build settled

- **Nothing decided above was reversed.** The module is `packages/core/src/password/` (server-side infrastructure: no database, nothing from `packages/db` or the apps, no dependency): `constants.ts`, `phc.ts` (the strict string codec), `hasher.ts` (the factory and the default hasher), `gate.ts`, `policy.ts`, `common-passwords.ts`, `errors.ts`. The public functions are `hashPassword`, `verifyPassword`, `checkPassword` (the login function), `needsRehash` and `validatePassword`; `createPasswordHasher` is the seam for tests.
- **D7 on the stability question:** the documentation of the pinned Node (v24.22.0) lists `crypto.argon2` and `crypto.argon2Sync` as "Added in: v24.7.0" with **no stability line of their own**; the only stability index on the page is the one of the whole crypto module, "Stability: 2 - Stable". The page says nothing about warnings, and **running it here emitted none** (a `process` "warning" listener and `--trace-warnings`, both silent). So it is not experimental as documented and does not warn, and the stop condition of D7 did not fire. That the functions inherit the module's "Stable" is an inference from the absence of a separate line, stated as one.
- **Parameters and format:** argon2id version 19, 19456 KiB, 2 passes, 1 lane, a 16-byte salt and a 32-byte tag, as named constants; the PHC string is written and read by hand with a **strict parser** that returns "not a hash" for anything but exactly that shape inside bounds (memory at most 65536 KiB, passes at most 6, lanes at most 4, salt 8 to 64 bytes, tag 16 to 64, at most 255 characters, canonical unpadded base64, parameters in the order m, t, p), before any memory is requested. A hostile stored hash therefore costs one normal derivation, not gigabytes. Node's API has no version option (it always computes version 19), so version 19 is the only one read.
- **One derivation on every path:** `checkPassword` derives exactly once whether the account exists, does not exist, has no password yet or has a malformed or hostile hash; the unknown-account path derives against a **dummy hash made when the hasher is made** (the default hasher: when the package is first imported) with the current parameters, and compares in constant time too. This is proved by counting derivations and reading the parameters each was given, never by time (diagram below). A measurement is a local experiment, not part of the suite (note N202).
- **Where the constants live, and a difference from the ADR's wording:** the ADR says the hashing parameters and the password policy are constants in one module of `packages/shared`. They are in `packages/core` for now, because core declares no dependency on shared and adding one changes the lockfile, which this step may not do. They move or are re-exported when stop 3 creates the shared auth-policy module (landing row).
- **The gate is 2, not 4, and why:** each async hash occupies one thread of libuv's pool, which fs, DNS and other asynchronous crypto share (not stated by the documentation; measured). With 4 hashes on the default pool of 4, an unrelated `fs.stat` waited one whole hash; with 3 it did not wait. So the concurrency constant is **2**, up to 32 waiters, a 2000 ms wait; a full gate fails with `PasswordBusyError` (reason `queue_full` or `wait_timeout`), which the API will turn into 503 with Retry-After, and never into "wrong password". The one-time dummy derivation is not gated.
- **The policy:** 12 to 128 code points after NFKC, no composition rules, no NUL, other control characters (category Cc) or unpaired surrogates, not the email or its local part, not in a small hand-written denylist; the size (1024 UTF-16 units) is checked first, before normalizing or hashing; reasons are codes and the password is never echoed. `hashPassword` itself refuses a password that fails the policy (`PasswordPolicyError` with the codes), so a caller that forgot to validate cannot store a weak one; a flow still calls `validatePassword` first (landing row of stop 1b).
- **A pepper is not added** (ADR 0013 says nothing about a server-side secret): recommendation and landing row in the brief (note N200).

Diagram: what `checkPassword` does on every path (source: [docs/diagrams/0013-password-check-flow.mmd](../diagrams/0013-password-check-flow.mmd)).

```mermaid
flowchart TD
    %% ADR 0013, stop 2: what checkPassword(password, stored) does on every path, as built (packages/core, 2026-11-07).
    %% The point of the shape: EXACTLY ONE argon2 derivation on every path that gets as far as hashing, so an unknown account costs the same work as a wrong password.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    A["checkPassword(password, stored)"] --> B{"Is the password a string<br/>within the size cap (1024 units)?"}
    B -->|no| R1["Refused BEFORE any derivation and before looking at the account<br/>ok false, the same for every account"]
    B -->|yes| N["Normalize to NFKC, encode as UTF-8"]
    N --> C{"Is stored a usable argon2id v19 hash<br/>inside the bounds?"}
    C -->|"no: no account, no password yet,<br/>malformed, another algorithm, hostile cost"| D["ONE derivation against the DUMMY hash (made by the warm-up before the API listens)<br/>current parameters, through the gate"]
    D --> E["Constant-time comparison with the dummy tag<br/>the result is ignored"]
    E --> F["ok false, needsRehash false"]
    C -->|yes| G["ONE derivation with the stored salt and cost<br/>through the gate"]
    G --> H{"Constant-time comparison<br/>with the stored tag: equal?"}
    H -->|yes| J["ok true<br/>needsRehash if the stored cost is weaker than the constants"]
    H -->|no| K["ok false, needsRehash false"]
    D -.->|"gate full or waited too long"| X["PasswordBusyError<br/>the API answers 503 with Retry-After"]
    G -.->|"gate full or waited too long"| X
    classDef refuse stroke-width:3px
    class R1,X refuse
```

- **The original text above is unchanged.**
- **Caused by:** stop 2 of the auth step (notes N200 to N202 in the brief).

### 2026-11-08: ADR 0013 was silent on a pepper; the decision is not now, at the hardening step, with a versioned key id

- **The silence:** this ADR (2026-11-06) and ADR 0003 say nothing about a server-side secret mixed into password hashes (a "pepper"); a search of both for the word and for "server-side secret" finds nothing. The question was raised while building stop 2, because the platform function takes one: the Node documentation lists an optional `secret` parameter that it calls "pepper in password hashing applications".
- **What a pepper buys and costs:** it makes a stolen database dump, without the application's secrets, useless for an offline attack. It costs a secret that must be generated, kept outside the database and backed up (losing it invalidates every password), a way to rotate it (a key id in the stored string, which the strict parser refuses today, and a rehash at login), and its presence in every environment (development, CI, tests, the worker).
- **Decision (the owner, 2026-11-08): not now. Add it at the security hardening step, with a versioned key id.** The design the later step starts from: the stored string carries the key id in the PHC `data` position; `needsRehash` is true for a hash with no key id or an old one, so every hash upgrades at its next login; the parser accepts exactly that one extra field and nothing else; the secret is an environment variable validated at start (the same discipline as the database URLs); tests show that a dump without the secret verifies nothing, that a rotation upgrades at login, and that a missing secret stops the process at start.
- **Strongest argument against waiting:** a database dump is the most common real breach, and a pepper makes it useless against a good password list; every hash written before the pepper needs a rehash at login (which the key-id design already handles). **Strongest argument against adding it at all:** one more secret whose loss is a total lockout, in a project that has no secrets store yet.
- **Where it is tracked:** a landing row of the brief (security hardening step).
- **The original text above is unchanged.**
- **Caused by:** stop 2 of the auth step and the owner's approval of 2026-11-08 (note N203 in the brief).

### 2026-11-08: stop 3a built the API guards and the dependency policy; what the build settled

Stop 3 is split in two. **3a (this amendment)** is the guards that need no session: the dependency policy, the route policy, the headers, the logging rules, the caller rule, the password warm-up and the session settings of the environment. **3b** is the cookies, the sessions and CSRF. Nothing decided above was reversed; four sentences of this ADR are made precise.

- **The 14-day rule is policy now, strict (decided by the owner, 2026-11-08, from three measured options).** `pnpm-workspace.yaml` sets `minimumReleaseAge: 20160` (minutes) and writes `minimumReleaseAgeStrict: true` out, so the strictness cannot change with a default. Measured with the pinned pnpm 12.14.0 (note N204): it applies to **transitive** dependencies (`@fastify/cookie` 11.1.3 resolves `cookie` ^2.0.0 to 2.0.1, 130 days old, where the default one-day gate would take 2.0.2, 3 days old); a range with no old enough version, or an exact young pin, fails with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`; and `pnpm install --frozen-lockfile`, which is what CI runs, **fails on a lockfile entry younger than the limit** (`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`), also with the strictness set to false. All 436 package versions in the lockfile pass (the youngest is 14.4 days old). `tools/test/pnpm-policy.test.ts` pins the value and the strictness, with mutations.
- **The exclusion list.** `minimumReleaseAgeExclude` is **empty** and stays empty unless an entry has a comment block directly above it with `reason:`, `added: YYYY-MM-DD` and `remove when:`; the policy test fails otherwise. No test compares a date with the clock. **The emergency path for an urgent security fix** is such an entry, added in a pull request with its reason, and the list is **reviewed at every milestone** (a landing row of the brief). **Strongest argument against enforcing:** the exclusion list becomes the way around the rule. Answer: an entry is visible in a diff, needs its three-part comment, and is read at every milestone; and the install still fails closed for everything else.
- **Route policy.** Every route declares `config.policy`, `"public"` or `"session"`; an `onRoute` hook installed before any route refuses a route without one, or with any other value; `"webhook"` is **reserved** and refused until the Stripe step. The mechanism of the spike (note N67) was checked again and holds with async plugins: at the root the throw comes out of the registering call, inside an `async` plugin `app.ready()` rejects naming the method and the full URL (so `main.ts` never listens), and in both cases the route is not served. A test enumerates the real app's routes (today `GET /health` and its generated `HEAD`). The rules for a CSRF exemption are built in 3b.
- **Headers.** `X-Content-Type-Options: nosniff` on every API response (errors and the generic 404 too); `Cache-Control: no-store` on `/auth` and below, forced so a handler cannot loosen it. **`Referrer-Policy: no-referrer` is not set by the API**: it does its work on the HTML page that holds a link, which whatever serves the SPA sends. It lands in the web stop (a `<meta name="referrer">` in the page) and in the hosting step (the response header); both are landing rows.
- **Logging.** `csrf`, `session`/`sessions` and `sid` are redaction keys. `csrf` is a substring; `session`, `sessions` and `sid` are whole words, because `sid` as a substring would redact `side` and `inside`. A lint rule bans `.child(` on anything named `log` (and `childLoggerFactory`, `setChildLoggerFactory`) in `apps/api`.
- **Who may call the sensitive data functions.** `sessions.create`, `credentials.set`, `authTokens.issue`, `authTokens.consume` and `users.markEmailVerified` may be used only in `apps/api/src/auth` (a lint rule for `apps/api/src` and `apps/worker`, and a scan in `tools` that lists the callers in the real tree; none exist yet). **It sees** a dot, an optional-chain dot or a bracket string on either side. **It cannot see** a destructured alias, a function held in a variable, a name built at run time, or a call through `Reflect`.
- **Passwords at start (supersedes a sentence of the stop 2 amendment above: "a dummy hash made when the hasher is made").** Importing `@saas/core` derives nothing. `warmUpPasswords()` makes the dummy hash, the API awaits it before it listens, and **if it cannot be made the API refuses to start** (exit 1: a healthy-looking process that cannot log anyone in is worse than a crash). One transient failure is retried once, as every use is. The worker never calls it and a scan of its `main.ts` holds that. Without a warm-up the first unknown-account login would cost two derivations; the API warms up so it does not.
- **Session settings in the environment.** `SESSION_COOKIE_NAME`, `SESSION_IDLE_SECONDS`, `SESSION_ABSOLUTE_SECONDS`, `SESSION_TOUCH_SECONDS` and `TRUSTED_PROXY_HOPS` are Zod fragments in `packages/shared`, with this ADR's values as defaults. They fail at start, name the variable and the rule and never print a value. **Production refuses** a cookie name without `__Host-`, an idle lifetime over 7 days, an absolute one over 30 days and a touch interval under 60 seconds: a longer lifetime in production is an ADR change, not a variable.
- **A finding about D4's "Client IP".** `TRUSTED_PROXY_HOPS` cannot be passed to Fastify as a number: in Fastify 5.12.7 a numeric `trustProxy` is "hop-count-only trust", which the framework treats as trusting **nothing** (it fails closed). The API passes a function (`hop < hops`, hop 0 being the socket), tested with the socket address and the header chosen by the test; `trustProxy` is never `true`. A test pins that the number is not honoured, so a later Fastify that changes this is noticed.
- **Not built in 3a, by the owner's instruction:** moving the password length bounds into `packages/shared` (it needs `packages/core` to depend on `packages/shared`, a lockfile change). It waits for the owner (note N208).
- **Strongest argument against the whole of 3a:** it builds guards before the thing they guard (no session exists), so some are proved only through a test seam (`buildApp({ plugins })`), not through real auth routes. Answer: each guard is a property of the app, not of a route, and 3b and stop 5 re-run the same tests against the real routes (landing rows).
- **Περίληψη:** η πολιτική 14 ημερών έγινε αυστηρός κανόνας του pnpm (και το CI αποτυγχάνει αν το lockfile έχει νεότερο πακέτο)· κάθε route δηλώνει policy `public` ή `session` και αλλιώς δεν ξεκινά η εφαρμογή· `nosniff` παντού και `no-store` στο `/auth`· τα `csrf`, `session`, `sid` κρύβονται στα logs και το `.child(` απαγορεύεται· μόνο το module auth καλεί τις πέντε ευαίσθητες συναρτήσεις· το API ζεσταίνει το dummy hash πριν ακούσει και δεν ξεκινά αν αποτύχει.
- **Diagrams (source files in `docs/diagrams/`):**

Route policy and headers (source: [docs/diagrams/0013-route-policy-headers.mmd](../diagrams/0013-route-policy-headers.mmd)):

```mermaid
flowchart TD
    %% ADR 0013, stop 3a: how a route is admitted and what every response carries, as built (apps/api, 2026-11-08).
    %% Registration time (buildApp installs the hook BEFORE any route) and request time (the onSend hook).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    subgraph REG["At registration: buildApp installs the onRoute hook first, then registers routes"]
        A["A route is registered<br/>app.get, a plugin route, or all()"] --> B{"config.policy is exactly<br/>public or session?"}
        B -->|yes| C["Recorded in the route table<br/>one entry per method, HEAD included"]
        B -->|"missing, unknown, null, a number,<br/>or webhook (reserved until Stripe)"| D["The hook throws, naming the method and the full URL<br/>never the value"]
        D --> E1["At the root: buildApp throws"]
        D --> E2["In an async plugin: app.ready() rejects, so main.ts never listens"]
        D --> E3["Either way the route is not served"]
    end
    subgraph REQ["At request time"]
        R["A request"] --> H["A handler, an error, or the generic 404"]
        H --> S["onSend hook"]
        S --> S1["Always: X-Content-Type-Options nosniff"]
        S --> S2{"Path is /auth or below?"}
        S2 -->|yes| S3["Cache-Control no-store, forced:<br/>a handler cannot loosen it"]
        S2 -->|no| S4["Cache-Control left to the handler"]
    end
    C --> R
    REF["Referrer-Policy no-referrer is NOT set by the API:<br/>it belongs on the HTML page, so the host of the SPA sets it"] -.-> S
    classDef refuse stroke-width:3px
    class D refuse
```

API start (source: [docs/diagrams/0013-api-startup.mmd](../diagrams/0013-api-startup.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0013, stop 3a: how the API starts, and what the worker does not do (2026-11-08).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    participant P as Process (apps/api main.ts)
    participant E as loadEnv (Zod fragments of @saas/shared)
    participant A as buildApp
    participant H as Password hasher (packages/core)
    participant W as Worker (apps/worker main.ts)
    P->>E: read the environment
    alt a setting is invalid, or production refuses it
        E-->>P: EnvError naming variables and rules, never values
        P->>P: exit 78 (configuration)
    else valid
        E-->>P: ApiEnv (database, log level, session and cookie settings, proxy hops)
    end
    P->>A: buildApp(logLevel, trustProxyHops)
    Note over A: onRoute policy hook and onSend headers hook are installed BEFORE any route, trustProxy is a function, never true
    P->>H: await warmUpOrExit(warmUpPasswords)
    Note over H: importing @saas/core derived nothing, this is the first and only start-up derivation (one argon2id, about 45 ms and 19 MiB)
    alt the dummy hash cannot be made
        H-->>P: PasswordHashError (fixed message, no cause)
        P->>P: log fatal, exit 1, the API refuses to start
    else made
        H-->>P: ready
        P->>P: app.listen
    end
    Note over W: the worker never calls warmUpPasswords and never pays for the dummy hash (a scan of its main.ts holds that)
```

The minimum release age (source: [docs/diagrams/0013-release-age.mmd](../diagrams/0013-release-age.mmd)):

```mermaid
flowchart TD
    %% ADR 0013, stop 3a: the 14-day minimum release age as pnpm 12.14.0 enforces it, as measured (2026-11-08).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    subgraph ADD["pnpm add or a plain install (resolution)"]
        A["A range to resolve, direct or transitive<br/>for example cookie ^2.0.0 under @fastify/cookie"] --> B["The versions that satisfy the range"]
        B --> C{"Any version at least 14 days old?"}
        C -->|yes| D["The newest of those is chosen<br/>cookie 2.0.1, not the 3-day-old 2.0.2"]
        C -->|"no, or an exact young pin"| F{"minimumReleaseAgeExclude lists it?"}
        F -->|yes| G["Allowed. The policy test requires the comment above the entry:<br/>reason, added date, remove-when"]
        F -->|no| H["strict: ERR_PNPM_NO_MATURE_MATCHING_VERSION<br/>nothing is added, the lockfile is unchanged"]
    end
    subgraph FROZEN["pnpm install --frozen-lockfile (CI)"]
        L["Every entry already in pnpm-lock.yaml"] --> M{"Any entry younger than 14 days?"}
        M -->|no| N["Install proceeds"]
        M -->|yes| O["Fails: the lockfile contains entries the policy rejects<br/>measured the same with minimumReleaseAgeStrict false"]
    end
    T["tools/test/pnpm-policy.test.ts pins the value 20160, strict true,<br/>and the comment block on every exclusion"] -.-> ADD
    classDef refuse stroke-width:3px
    class H,O refuse
```

- **The original text above is unchanged, except** that the embedded copy of the password-check diagram now says where the dummy hash comes from (CLAUDE.md rule 10: a stale diagram is a bug).
- **Caused by:** stop 3a of the auth step (notes N204 to N210 in the brief).

### 2026-11-08: the password length bounds move to packages/shared (option A)

- **What changed:** the two length bounds (12 and 128 code points) are defined once, in `packages/shared`, and `packages/core` imports them. This replaces, for those two numbers, the stop 2 amendment's "they live in packages/core". `packages/core` now depends on the `packages/shared` workspace: one `link:` in the lockfile, no new package, and the release-age policy does not apply to a workspace package.
- **What did not change, and differs from this ADR's wording:** the ADR puts the hashing parameters and the password policy in one module of `packages/shared`. The hashing parameters, the size cap and the gate stay in `packages/core`, on the owner's instruction, so a browser bundle cannot import the Argon2 cost.
- **No cycle:** `boundary:core-users` forbids `packages/shared` from importing `packages/core`.
- **Strongest argument against:** core now loads `packages/shared` and `zod` for two numbers. Answer: the alternative is two definitions held together by a test, and the web form must agree with the server.
- **Περίληψη:** τα όρια μήκους του κωδικού (12 και 128) ορίζονται μία φορά στο `packages/shared` και το `packages/core` τα διαβάζει από εκεί· οι παράμετροι του hash μένουν στο core.
- **The original text above is unchanged.**
- **Caused by:** the owner's choice of option A (notes N208 and N212 in the brief).

### 2026-11-09: stop 3b built the session cookie, the session lookup, CSRF and GET /auth/me; what the build settled

- **D3 stands as written.** The instruction for this stop said "accept Sec-Fetch-Site same-origin, or an Origin equal to the app origin" and "every non-GET". The owner chose D3 for both: every header present must pass, and GET, HEAD and OPTIONS are not checked. Those two sentences were imprecise; D3 was not changed.
- **Two additions to D3, decided by the owner:** (1) a registration hook refuses any route written for HEAD or OPTIONS, including `all()`; only the HEAD Fastify adds for a GET may exist, so no handler runs unchecked on those methods. (2) A `Content-Type`, when present, must be JSON, and a request with body bytes must have one. A request with no body bytes may omit it, and still goes through both layers, which is what `POST /auth/logout` will need.
- **The cookie.** `Max-Age` is the absolute lifetime, set once (no ADR gave one; decided by the owner). The database alone decides whether a session is alive, so the browser's copy does not follow the idle slide; a cookie that outlives its idle window is refused and cleared by the first 401. **Still not proven:** that Chromium keeps a `Secure` cookie from `http://127.0.0.1`. That is stop 8.
- **The app origin** is the origin of `APP_BASE_URL`, the variable the worker's links already use, now required by the API and https in production.
- **The order of the guards**, one `preParsing` hook before a body byte is read: layer 1, then the session (only on `policy: "session"`), then layer 2. So a foreign Origin is a 403 with no database read, and a public route never reads the session table. Layer 1 also covers the generic 404, so a non-safe request to no route is refused the same way.
- **One failure, one answer.** Every CSRF failure is `403 {"error":{"code":"csrf_rejected",...}}`; every session failure is one 401 that clears the cookie. Neither says which check failed; the log has a fixed reason code.
- **A correction of a sentence in the stop 1b amendment:** it says the cookie is "hashed in packages/core, stop 2". No such function existed. `sha256` is added to `packages/core` in this stop.
- **"No GET mutates" has one designed exception.** The guard's `findValid` slides `last_seen_at` and `idle_expires_at` when due (ADR 0003 rule 5). A test holds that no GET handler changes anything else.
- **Strongest argument against this design:** the session guard is one hook keyed on a string in the route's config, so a route that declares the wrong policy is unprotected. Answer: every route must declare one, a test lists them all with their CSRF status, and the authorization foundation extends the registry.
- **Περίληψη:** το cookie έχει Max-Age τη μέγιστη διάρκεια και μόνο το hash του id φτάνει στη βάση· το CSRF ακολουθεί το D3, σε δύο επίπεδα, με μία μορφή σφάλματος· κανένα route δεν γράφεται για HEAD ή OPTIONS· οι δημόσιες διαδρομές δεν διαβάζουν ποτέ τον πίνακα sessions.
- **Diagram:** one request through the guards (source: [docs/diagrams/0013-request-guards.mmd](../diagrams/0013-request-guards.mmd)). The CSRF diagram above now shows the content-type check.

```mermaid
sequenceDiagram
    %% ADR 0013, stop 3b: one request through the guards, as built (apps/api, 2026-11-09). All of it runs in one preParsing hook, before a body byte is read.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    participant B as Browser
    participant G as Guards (preParsing hook)
    participant DB as PostgreSQL (runtime role)
    participant H as Handler

    B->>G: request, with the cookie and the headers
    alt the method is POST, PUT, PATCH, DELETE or any other non-safe one (not GET, HEAD or OPTIONS)
        Note over G: layer 1. Sec-Fetch-Site, if present, must be same-origin. Origin, if present, must equal the app origin. Both absent is refused. A Content-Type must be JSON, and a body needs one
        alt layer 1 refuses
            G-->>B: 403 csrf_rejected, with no database read
        end
    end
    alt the route's policy is session
        Note over G: read the cookie. A malformed one is not looked up. Otherwise hash it with SHA-256
        G->>DB: findValid(digest, touch interval, idle lifetime)
        Note over DB: the database's now() decides expiry, on both clocks, and slides the idle expiry only when due
        alt no cookie, malformed, unknown, deleted or expired
            DB-->>G: nothing
            G-->>B: the one 401, which clears the cookie
        else alive
            DB-->>G: user id and CSRF token
            alt a non-safe method and X-CSRF-Token differs (compared in constant time)
                G-->>B: 403 csrf_rejected
            end
            Note over G: the request carries the identity
        end
    else the route's policy is public
        Note over G,DB: the session table is never read
    end
    G->>H: the handler runs
    H-->>B: the answer, with nosniff, and no-store under /auth
```

- **The original text above is unchanged, except** the embedded CSRF diagram (CLAUDE.md rule 10).
- **Caused by:** stop 3b of the auth step (notes N214 to N216 in the brief).

### 2026-11-09: stop 4 built the rate limiter; keys, the shape of an auth error, and what counts

- **Rate-limit keys are HMAC-SHA-256 with a server secret, not a plain hash** (decided by the owner). This changes the ER diagram's label and the sentence of D4 that calls the account key "a hash". A plain SHA-256 of an IPv4 address or a likely email is reversed by trying every candidate (measured: the whole IPv4 space in about 16 minutes on one 8-CPU machine, extrapolated). `RATE_LIMIT_KEY_SECRET` is required, at least 32 random bytes, and production refuses the development value. Rotating it resets the counters for one window and has no other effect. The column is still 32 bytes, so there is no migration.
- **Addresses.** IPv4 is the whole address, an IPv4-mapped IPv6 address is that IPv4, and IPv6 is grouped by its /64 (decided by the owner). The address comes from `request.ip`, so only the `trustProxy` setting decides it. **Stated limit:** a client holding a /56 or a /48 can rotate through many /64s; the per-account limit applies whatever the address.
- **A correction of D4 and of the flow table by this amendment, not by editing them (decided by the owner).** They give the 429 as `{ "error": "rate_limited" }`. The body is the API's usual error shape, `{ "error": { "code": "rate_limited", "message": "Too many requests" }, "requestId": ... }`. **The property that matters, and it applies to every auth error response, in stop 5 too:** a response must not depend on whether the account exists, so for each status the body is identical for known and unknown accounts except the request id, and the message is a fixed string.
- **The request id is random.** Fastify's default was a sequential counter, which says how many requests the server has handled. It is now a UUID, and no client can choose it.
- **The client's address is no longer in the access log; a pseudonym is (decided by the owner).** A keyed hash in the table would be pointless beside a plain copy in every log line. The request line has `clientKey`: an HMAC of the address under its own label, truncated to 16 hex characters (64 bits). The separate label means a log value cannot be matched to a stored rate-limit key. It uses the limiter's grouping, so an IPv6 client is its /64. It is still personal data: whoever holds the secret can test a guess, and rotating the secret breaks the linkage.
- **Sign-up is limited per email too, which D4 does not say (decided by the owner).** D4 reads "sign-up (per IP)" and "sign-up 10 per IP per hour", and gives no reason against a per-email limit. Sign-up sends an email even for an existing account, so without one, many addresses could flood one inbox through the form. The bucket is 3 per email per hour, with the same key derivation as forgot-password and resend.
- **What counts.** The limiter runs in `preValidation`: after the guards and the body parser, because the account key is in the body, and before the handler. A request refused by CSRF or with a body that cannot be parsed is not counted, because it reached neither the database nor a hash. Every other request counts, in every declared bucket, even when one has already refused it. The hits commit in a transaction of their own before the handler starts, so a request that then fails has used up an attempt.
- **When the limiter's own database call fails** the route answers 503 with `Retry-After`: these routes are the attack surface, so it fails closed.
- **Stated limits:** a fixed window lets a burst at its boundary reach twice the limit, and an attacker who knows a victim's address can slow the victim's login (D4).
- **Strongest argument against fail-closed:** a database failure locks everyone out of login and sign-up. Answer: without the database these routes cannot work anyway, so the limiter adds no new outage.
- **Περίληψη:** τα κλειδιά του rate limit είναι HMAC με μυστικό του server, ώστε ένα dump της βάσης να μην αποκαλύπτει διευθύνσεις ή email· το IPv6 ομαδοποιείται ανά /64· κάθε σφάλμα auth είναι ίδιο για γνωστό και άγνωστο λογαριασμό, εκτός από το τυχαίο request id· αν αποτύχει η βάση, απαντά 503.
- **Diagram:** where the limiter sits (source: [docs/diagrams/0013-rate-limit.mmd](../diagrams/0013-rate-limit.mmd)).

```mermaid
sequenceDiagram
    %% ADR 0013, stop 4: where the rate limiter sits in a request, as built (apps/api, 2026-11-09). The real routes attach it in stop 5.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    participant B as Client
    participant G as Guards (preParsing, stop 3b)
    participant L as Limiter (preValidation)
    participant DB as PostgreSQL (runtime role)
    participant H as Handler (later, password hashing)

    B->>G: POST with a body
    alt CSRF layer 1 refuses
        G-->>B: 403 csrf_rejected, not counted
    end
    Note over G,L: the body is parsed here, and one that cannot be parsed is a 400, not counted
    alt the route declares no buckets
        L->>H: nothing is counted
    else the route declares buckets
        Note over L: the address comes from request.ip, so from the trustProxy setting only. IPv4 whole, an IPv4-mapped address as its IPv4, IPv6 by its /64. The account is the submitted email, trimmed and lower-cased, whether or not it exists
        Note over L: each key is HMAC-SHA-256 with RATE_LIMIT_KEY_SECRET, never the raw value
        L->>DB: one transaction of its own, one atomic INSERT ON CONFLICT per bucket
        alt the database call fails
            DB-->>L: an error
            L-->>B: 503 temporarily_unavailable and Retry-After, it fails closed
        else any count is over its maximum
            DB-->>L: the counts and the seconds left
            L-->>B: 429 rate_limited and Retry-After, the same for every account except the request id
        else all within their maximum
            DB-->>L: committed, so nothing later can undo the count
            L->>H: the handler runs
            H-->>B: the answer, and a failure here has still used up an attempt
        end
    end
```

- **The original text above is unchanged, except** the label of the embedded ER diagram (CLAUDE.md rule 10).
- **Caused by:** stop 4 of the auth step (notes N218 and N219 in the brief).

### 2026-11-09: stop 5a built sign-up, verification, login and logout; what the build settled

- **The worker may call `authTokens.issue` from one file (decided by the owner).** This changes the stop 3a amendment above, which allows the five sensitive functions only in `apps/api/src/auth`; that rule contradicted D1 and ADR 0005, under which the handler makes the token. The API cannot do it instead, because the raw token would then travel in a job payload. The exception is exactly `apps/worker/src/verification-token.ts` (renamed `apps/worker/src/email-tokens.ts` in stop 5b, with a second fixed-purpose function: the amendment of 2026-11-10 below) and exactly `authTokens.issue`, held by the lint rule and by the scan in `tools/`. The other four functions stay banned there, and `issue` stays banned in every other worker file. **Strongest argument against:** it weakens a guard, and the worker is a second place that can issue a token.
- **"Idempotent" for logout means the state, not the status (decided by the owner).** The flow table's `204, cookie cleared, idempotent` cannot hold on a `session` route: the guard answers a dead cookie with its 401 before any handler runs. A repeated logout therefore gets that 401, which also clears the cookie. Two concurrent logouts give one 204 and either a 204 or the 401, depending on which side of the first delete the second guard read falls. **Strongest argument against:** the SPA must treat a 401 on logout as done (stop 7).
- **A weak password at verify (the flow table had no row; decided by the owner).** The policy runs first, in the API's usual error shape, with a code for each rule that does not depend on the account: `password_too_short`, `password_too_long`, `password_too_common`, `password_invalid_characters`. The rule that does (the password equals the address or its local part) can run only after the token says whose address it is, so it runs after consume, rolls back and answers the generic `password_rejected`. The token stays usable in both cases. A bad token with a weak password gets the password's code, so the order of the checks is visible; it reveals nothing about any account or token.
- **Verify has a rate limit, which D4 does not list (decided by the owner):** `verify-address`, 30 per address per 15 minutes, as login per address, because each attempt costs one hash.
- **No hash runs inside a transaction.** Verify hashes before its transaction and login before its second one, so a connection never waits on the gate. The landing row's "in the same transaction" holds for the WRITE of an upgraded hash, which is in the transaction that creates the session. **Cost:** a well-formed but unknown token costs one hash, bounded by the limit above and by the gate.
- **A failed rehash does not fail the login.** The person has proved the password, so a busy gate or a password the current policy would refuse leaves the old hash, and the next login tries again.
- **D1 rule 5, as built.** A verification token is refused when a credential exists, and the attempt uses up the token. "Consuming a token deletes the user's other live tokens" needs no statement: the partial unique index allows one live token per user and purpose. A concurrent verification waits on the user's row and then sees the first one's credential (the next amendment).
- **Refused at the door, not in the database.** A name or an address holding a control character is a 400, because PostgreSQL text cannot hold a NUL and it would otherwise be a 500.
- **Περίληψη:** ο worker επιτρέπεται να καλεί το `authTokens.issue` από ένα μόνο αρχείο· το logout με νεκρό session απαντά 401 και καθαρίζει το cookie· ο αδύναμος κωδικός παίρνει δικό του κωδικό σφάλματος πριν ελεγχθεί το token, ενώ ο κανόνας «ίδιος με το email» τρέχει μετά την κατανάλωση και κάνει rollback, ώστε το token να μένει έγκυρο· το verify έχει όριο 30 ανά διεύθυνση ανά 15 λεπτά· κανένα hash δεν τρέχει μέσα σε transaction.
- **Diagram:** the sequence diagram above ("Sign-up, verification and login") now shows the flows as built, and `docs/diagrams/0013-auth-flows-sequence.mmd` is its source.
- **The original text above is unchanged, except** that embedded diagram (CLAUDE.md rule 10).
- **Caused by:** stop 5a of the auth step (notes N221 to N223 in the brief).

### 2026-11-09: one lock order for the auth layer, and what a failed query may say

- **The rule (decided by the owner): the `users` row first, then `auth_tokens`, `user_credentials` and `sessions` rows, in that order.** Every path of stops 5a and 5b follows it. Stop 5a as first built broke it: verification locked the token and then the user, and `authTokens.issue` the opposite. A forced interleaving ended in `40P01` five times of five, and the real route racing a resend deadlocked in 6 to 11 of 60 rounds, some of them a 500 to the person.
- **The fix.** `authTokens.consume` reads the token's user with no lock, locks that user's row as `issue` does, and then runs the same `UPDATE ... WHERE live`, which still decides who wins. An unknown or dead token stops before any lock. **Strongest argument against:** it changes a function already proven under concurrency and adds one read and one lock to every consume.
- **No retry on `40P01`, on purpose.** A deadlock must stay visible, so a future path that breaks the order fails loudly. The forced interleaving is a permanent test in the protected manifest.
- **`consume` now needs the runtime role's `UPDATE` on `users`,** for its row lock, as `issue` does. If that grant is narrowed both fail with `42501` and change nothing; an unknown token is still "nothing". The narrowed-grant test covers both.
- **What a failed query may say.** Drizzle writes the statement and its parameters into the message of the error it wraps, so an unguarded failure in `users.*` could carry an address into a log line. Those four functions now use the wrapper of the auth repositories. A test runs every function of the real scopes on a connection whose statements fail and accepts only an error holding the operation and the SQLSTATE; it enumerates the scope objects at run time, so a new function with no entry fails. **Strongest argument against:** it protects only what is wrapped, which is why a landing row asks for a second layer in the error logging at the hardening step.
- **Stated limit (decided by the owner).** `verifyMembership`, `jobs.enqueue` and the organization-scoped repositories are not wrapped yet, so a database failure in them can write a tenant's project name or ids to a log line. They are on a frozen list that may only shrink, and a landing row names the step that must empty each entry.
- **Περίληψη:** ένας μόνο τρόπος κλειδώματος σε όλο το auth: πρώτα η γραμμή του χρήστη, μετά tokens, credentials και sessions· έτσι δεν γίνεται deadlock ανάμεσα σε verify και resend, και δεν υπάρχει retry ώστε ένα λάθος να φαίνεται αμέσως· το `consume` χρειάζεται πλέον το UPDATE grant στο `users`· τα σφάλματα βάσης των `users.*` δεν γράφουν πια τιμές στα logs, και μια παγωμένη λίστα κρατά όσα απομένουν.
- **Diagram:** the lock order (source: [docs/diagrams/0013-lock-order.mmd](../diagrams/0013-lock-order.mmd)). The sequence diagram of the flows above shows the new order too.

```mermaid
sequenceDiagram
    %% ADR 0013, stop 5a: the one lock order of the auth layer, and why the race of a verification and a resend cannot deadlock (2026-11-09).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    participant V as Verify (consume)
    participant DB as PostgreSQL
    participant I as Resend (issue)

    Note over V,I: The rule for every path: the users row first, then auth_tokens, user_credentials and sessions rows
    V->>DB: read the token's user, with no lock (an unknown token stops here)
    V->>DB: lock the users row (FOR NO KEY UPDATE)
    I->>DB: lock the users row
    Note over I,DB: The issuer waits here and holds nothing, so no cycle can form
    V->>DB: UPDATE the token WHERE it is live (this statement decides who wins)
    V->>DB: mark verified, store the credential, commit
    DB-->>I: the lock is granted
    I->>DB: delete the live token (none is left), insert the new one, commit
    Note over V,I: Before this rule verify took the token and then the user, the issuer the opposite, and PostgreSQL ended one with 40P01. There is no retry, so a path that breaks the order fails loudly.
```

- **The original text above is unchanged, except** the embedded flows diagram (CLAUDE.md rule 10).
- **Caused by:** the owner's conditions on stop 5a (note N224 in the brief).

### 2026-11-10: stop 5b built forgot password, reset, resend, change password and log out everywhere; what the build settled

- **A `password-changed` email (decided by the owner; this changes the flow table, whose email column for reset and change password says "none", and "Further rules", which lists three new templates).** After a successful reset and a successful change, `email.send {userId, password-changed}` is enqueued in the same transaction as the new hash. It holds **no token**, and its only links are `/login` and `/forgot-password`, so it changes nothing; it tells the real owner when someone else changed the password. **Strongest argument against:** it prevents nothing, it only informs after the fact, and every reset now sends two emails.
- **Resend for a verified address sends `account-exists` ("as sign-up", the flow table; decided by the owner).** An unverified account gets a new verification link, which replaces the earlier one (`issue`); an unknown address gets nothing, because resend takes no name and so creates no account. **Forgot** sends `password-reset` to a verified account, `verify-email` to an unverified one (it has no password to reset), and nothing to an unknown address. Every case of both answers `202`, byte for byte the same body (a 202 carries no request id; only an error body does).
- **The reset link is `/reset#token=...` (D1 rule 1, kept by the owner),** valid 1 hour by the database's clock.
- **The worker's one token file is `apps/worker/src/email-tokens.ts` (decided by the owner; renames the file of the stop 5a amendment).** It has two functions, `issueVerificationToken` and `issuePasswordResetToken`; each fixes its purpose and its lifetime and takes no purpose, so the template that calls it decides which token it gets. The lint block and the scan name the new file and still allow only `authTokens.issue` there; a new check reads the file's `issue` calls and requires exactly one `purpose: "email_verification"` and one `purpose: "password_reset"`, as lower-case literals, with no spread and no second `purpose` in the argument. **Strongest argument against:** one file now issues two purposes, and the purpose check reads text, so a value that flows into the call through a variable is refused rather than understood.
- **Reset follows the order of verify (N221):** the rules that need no account first, then the token's shape, then the hash outside any transaction; the rule that needs the address after consume, with the rollback; the same codes. Then, in one transaction in the lock order (consume holds the users row): the new hash, **every** session of the user deleted, the `password-changed` job. The answer is `200 {status: "password_reset"}` and **no cookie**. Every invalid token (unknown, expired, reused, a verification token, malformed, missing) is the one `400 invalid_or_expired_token`, and verify refuses a reset token in the same way.
- **Two limits D4 does not list (decided by the owner).** `reset-address`: 30 per address per 15 minutes, like verify, because each attempt costs one hash. `change-password-account`: **5 per user per hour, every attempt counted**, far below login's 40 an hour per account, so a stolen session is never a better password oracle than the login form. Its key is a new kind, the session's user id, keyed under its **own label** (`user|`), so it cannot equal a key of another kind (`address|`, `account|`) or the log pseudonym (`log-client|`); a test holds that the labels are distinct and that no material of one kind equals one of another. **Strongest argument against:** five typos lock a person out of changing their password for up to an hour (reset by email still works).
- **Change password, and what each refusal answers.** The body is `{currentPassword, newPassword}`, not the flow table's `{current, new}`, so the logger's key redaction (`password`) covers both names. The new password's policy runs first, the address rule included (the account is the session's own). A wrong current password is **one `400 invalid_current_password`**, and the cookie is left (a 401 would tell the client its session is over). On success: every OTHER session deleted, the current one replaced by a new id and a new CSRF token (the old cookie stops working), the job enqueued, all in one transaction, and the answer is `200 {csrfToken}` with the new cookie.
- **The window between the check and the write, closed (decided by the owner).** The current password is checked outside any transaction, because no hash runs inside one. A reset that commits in that window would otherwise be overwritten, and the change would hand a fresh session to whoever held the stolen one. The change's transaction therefore (1) locks the users row first (the lock order), (2) replaces the hash only if it is still the one checked, in one `UPDATE ... WHERE password_hash = expected` (`credentials.replaceIfUnchanged`, a new sensitive function in the auth module's list, lint and scan), and answers the same `400 invalid_current_password` if it is not, and (3) requires its own session to still exist, or rolls back and answers the one 401 that clears the cookie. Forced tests hold the change's check in the password gate and commit a reset, a logout-all, or a bare change of the hash in between.
- **Log out everywhere** deletes every session of the user, this one included, clears the cookie and answers `204`; a repeat with the dead cookie gets the guard's 401, as logout does (the stop 5a amendment).
- **The lock order, read from the locks.** While a test's connection holds a user's row, the real reset and change routes block on it, and a probe with `FOR UPDATE NOWAIT` finds their token, credential and session rows free: they take the users row first.
- **Enumeration, by mechanism, and the stated limit, measured.** For forgot and resend, every path derives nothing, and only the job count differs: 1 (verified), 1 (unverified), 0 (unknown), counted by a test. The statements, by reading the code: the limiter's own transaction (the same on every path), one transaction with one read by address, and the enqueue insert on a known path only. **The local timing script** (`pnpm --filter @saas/db timing:enumeration`, outside `pnpm test`) measured on the development machine (Windows, Node 24.22.0, loopback, 149 rounds): forgot and resend about **18 ms for an unknown address against 26 ms for a known one** at the median, and login about 55 ms against 58 ms. That is a measurement on one machine, not a proof, and it says that **the residual difference this ADR calls "one enqueue insert" is visible to a patient client**: about 8 ms at the median, more than the noise. It is recorded as a stated limit; whether to close it (for example by doing the enqueue after the answer) is the owner's decision (note N227).
- **Strongest argument against the whole of 5b:** change password now has three refusal paths and a compare-and-set, where a simpler design (lock and read the hash inside the transaction) would put a hash inside a transaction, which the stop 5a amendment forbids. Answer: each refusal is forced by a test, and the hash stays out of every transaction.
- **Περίληψη:** χτίστηκαν το forgot, το reset, το resend, η αλλαγή κωδικού και το logout-all· μετά από reset ή αλλαγή φεύγει email «άλλαξε ο κωδικός» χωρίς token· το resend σε επιβεβαιωμένο λογαριασμό στέλνει account-exists· ο worker εκδίδει tokens από ένα αρχείο με δύο σταθερούς σκοπούς· η αλλαγή κωδικού κλειδώνει πρώτα τον χρήστη και ξαναελέγχει το hash και το session, ώστε ένα reset στο ενδιάμεσο να υπερισχύει· η μέτρηση έδειξε ότι η άγνωστη διεύθυνση απαντά περίπου 8 ms γρηγορότερα, και αυτό καταγράφεται ως όριο για απόφαση.
- **Diagrams:** the reset sequence above now shows the flow as built (`docs/diagrams/0013-reset-sequence.mmd`); change password and log out everywhere (source: [docs/diagrams/0013-change-password-sequence.mmd](../diagrams/0013-change-password-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0013: change password and log out everywhere, AS BUILT in stop 5b (2026-11-10; the owner's decisions (6) and (8), notes N226 and N227).
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    actor B as Browser (SPA)
    participant API
    participant DB as PostgreSQL
    participant R as A concurrent reset

    B->>API: POST /auth/change-password {currentPassword, newPassword}, cookie and X-CSRF-Token
    Note over API: the guards: CSRF layer 1, the session, CSRF layer 2. Then the limit: 5 per USER an hour, key HMAC of "user|" and the id, every attempt counted
    API->>DB: read the user and the stored hash, with no lock
    alt the new password fails the policy (the address rule included: the account is the session's)
        API-->>B: 400 with its code, before any hash
    end
    API->>API: check the current password against the hash just read, then hash the new one, both OUTSIDE any transaction
    alt the current password is wrong
        API-->>B: 400 invalid_current_password, the cookie left alone
    end
    R->>DB: (the window) a reset commits: new hash, every session deleted
    API->>DB: one transaction in the lock order: lock the users row, then UPDATE the hash WHERE it is still the one checked (compare-and-set)
    alt the hash changed since the check (a reset, another change, a rehash)
        API-->>B: the same 400 invalid_current_password, nothing written, no session created
    else
        API->>DB: delete THIS session (it must still exist), then every other session, insert a NEW session, enqueue password-changed
        alt this session was already gone (a logout-all or a reset in between)
            DB-->>API: rollback, so the new hash is not stored
            API-->>B: the one 401 that clears the cookie
        else
            API-->>B: 200 {csrfToken} with a new __Host-sid cookie: the old cookie and the old CSRF token stop working
        end
    end
    B->>API: POST /auth/logout-all, cookie and X-CSRF-Token
    API->>DB: delete every session of the user
    API-->>B: 204 and a cleared cookie. A repeat with the dead cookie gets the guard's 401, which clears it too
```

- **Added at the commit (2026-11-10, the owner's decision): the timing difference is accepted as a stated limit, with no equalizer now.** The responses are identical for every case (byte for byte for forgot, resend and sign-up; except the random request id for the errors). **Login equalizes the work by mechanism:** one derivation on every path, against the dummy hash when there is no stored one. **Forgot and resend keep a residual difference of about one enqueue** (about 8 ms over loopback on the development machine), **bounded by the per-email limit**: 3 requests per email per hour, whatever the source address, so one address can be probed only a few times an hour. **Sign-up was measured too and shows no difference above the noise**, because every sign-up path runs the same insert, read and enqueue (a new address writes the user row, an existing one ends in a conflict); the instruction's sentence that sign-up keeps "about one enqueue" did not match the code or the measurement (note N227). **Over a real network the jitter is expected to be larger than the difference; that is not measured here,** and the hardening step measures it and, if the difference is distinguishable, evaluates an outbox design (answer first, look up and enqueue afterwards) with its cost to the at-least-once guarantees (a landing row of the brief). **Strongest argument against accepting:** a patient client with many source addresses is still bounded only per email, and the measurement says the difference is real.
- **The original text above is unchanged, except** the embedded reset diagram (CLAUDE.md rule 10) and the file name in the stop 5a amendment, which now says the file was renamed (the owner's decision).
- **Caused by:** stop 5b of the auth step (notes N226 to N228 in the brief).

### 2026-11-11: stop 6 built the scheduled cleanup; what the build settled

- **D5 as built.** `ensureQueues` (run by `ops migrate`, the migration role) writes one schedule for the new system queue `auth.cleanup` and removes every schedule the registry does not name; a second run reports it unchanged and rewrites nothing. **Every worker schedules; the API never does** (D5's rule, unchanged: N172 showed two schedulers still make one firing per slot). Both are tested by what a scheduler leaves in the database. Scheduling runs in no caller's transaction, so S3 stays history, as D5 said.
- **The cron is `*/10 * * * *` (UTC).** Small, frequent passes: a pass with nothing to do is three short statements, and a backlog stays about one interval deep, so a pass stays short even after an attack fills `rate_limits`. A firing may start up to about 35 seconds after its minute (N183), which is fine for hygiene. **Strongest argument against:** 144 passes a day where one an hour would do, each with three sequential scans (there is no index; the measurement is in N232).
- **Bounded batches, and why the pass cannot deadlock.** Each statement deletes at most **1000** rows of one table in its own short transaction, picked with `FOR UPDATE SKIP LOCKED`. The pass therefore **never waits** for a lock: a row a request holds is skipped and taken by a later pass. A deadlock needs two transactions that each wait for the other; this one waits for nothing, so it cannot be one of them, and the lock order (users first, then tokens, credentials, sessions) is untouched (the pass takes no lock on `users`). Without `SKIP LOCKED`, the pass's `DELETE` in table order and a reset's `DELETE ... WHERE user_id` in index order could each hold a row the other wants. **Strongest argument against SKIP LOCKED:** a row held at that moment waits 10 minutes for the next pass; for hygiene that costs nothing.
- **What it deletes.** Sessions expired on either clock; tokens whose expiry has passed, and **a consumed token is kept until its expiry** (at most 24 hours: it holds only a hash, can never be used again, and tells support when a link was used during its lifetime; the brief's landing row said "expired or consumed", the code and this amendment say expired); rate-limit windows that started more than **the longest window plus a 5-minute margin** ago, derived in `packages/shared`. The margin is not needed for correctness (a window and the cleanup read one clock, and a window is aligned to its own length); it was asked for and costs five minutes of rows.
- **Scope and log.** The pass's type is three repositories of the unscoped scope (`sessions`, `authTokens`, `rateLimits`): no tenant table and not `users`; a test records the keys it reads. The handler logs counts only, under names that avoid the logger's redaction words (`deletedLogins`, `deletedOneTimeCodes`, `deletedCounters`): the first version logged `sessions` and `authTokens`, the redaction replaced both counts with `[REDACTED]`, and the log test caught it.
- **Policy:** `short` (a firing has no singleton key, so while one cleanup waits, the next firing is dropped instead of piling up), 2 retries a minute apart, expiry 600 s, concurrency 1, dead letter `auth.cleanup.dead`.
- **Περίληψη:** το `ensureQueues` γράφει ένα schedule κάθε 10 λεπτά για το `auth.cleanup`· κάθε worker τρέχει τον scheduler, το API ποτέ· το καθάρισμα σβήνει έως 1000 γραμμές ανά statement με `SKIP LOCKED`, άρα δεν περιμένει ποτέ κλείδωμα και δεν μπορεί να συμμετέχει σε deadlock· τα consumed tokens μένουν ως τη λήξη τους· το log γράφει μόνο αριθμούς.
- **Diagram:** the cleanup as built (source: [docs/diagrams/0013-cleanup-sequence.mmd](../diagrams/0013-cleanup-sequence.mmd)):

```mermaid
sequenceDiagram
    %% ADR 0013, stop 6: the auth cleanup AS BUILT (2026-11-11; decision D5, note N229). Where the schedule comes from, who turns it into a
    %% job, and how the pass holds locks so it cannot deadlock with a request.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md and in docs/project-brief.md. Keep the copies in sync.
    autonumber
    participant O as ops migrate (migration role)
    participant DB as PostgreSQL
    participant W as Every worker (schedule true)
    participant H as auth.cleanup handler (runtime role, unscoped scope)
    participant R as A request (login, reset)

    O->>DB: ensureQueues: queues auth.cleanup and auth.cleanup.dead (policy short)
    O->>DB: one schedule row: auth.cleanup, key "", "*/10 * * * *", UTC, payload {v, correlationId}; every other row removed
    Note over O,DB: Its own pool and no caller's transaction: each statement commits alone (S3 stays history). A second run finds the row as it is and writes nothing
    Note over W,DB: The API never schedules (its sender has schedule false, N152). Every worker runs pg-boss's scheduler
    loop every 30 s (cronMonitorIntervalSeconds), one worker wins the claim in pgboss.version
        W->>DB: forward each occurrence of the last 60 s once (one per slot, N172)
    end
    Note over W,DB: A firing starts 0 to about 35 s after its minute (N183); fine for hygiene
    W->>DB: send auth.cleanup (no singleton key: under short, a second firing while one waits is dropped)
    W->>H: the job (payload parsed with the strict envelope schema)
    loop for each table: sessions, then auth_tokens, then rate_limits, until a batch comes back short
        H->>DB: BEGIN; DELETE WHERE ctid = any(array(SELECT ctid ... WHERE expired LIMIT 1000 FOR UPDATE SKIP LOCKED)) AND expired; COMMIT
        Note over H,DB: One table, one statement, at most 1000 rows. A row a request holds is SKIPPED, never waited for
    end
    R->>DB: holds the users row, then tokens and sessions (the auth lock order)
    Note over H,R: The pass never waits, so it can never be part of a wait cycle: no 40P01. A request may wait for one statement of the pass
    H->>W: counts only: deletedLogins, deletedOneTimeCodes, deletedCounters, batches (no address, token or hash)
    Note over H,DB: Expired sessions on either clock; expired tokens (a consumed one waits for its expiry, at most 24 h); windows older than 1 h + 5 min
```

- **This amendment supersedes the session-life diagram embedded in the amendment of 2026-11-07 (stop 1b).** That copy is a dated snapshot and stays as it was; it shows the cleanup as the stop 1b plan had it (an unbounded `deleteExpired()`, drawn from the API). The current diagram (source: [docs/diagrams/0013-session-life-sequence.mmd](../diagrams/0013-session-life-sequence.mmd)) shows the bounded delete from the worker:

```mermaid
sequenceDiagram
    %% ADR 0013, stop 1b: the life of a session as the auth repositories build it (packages/db, 2026-11-07). The caller (the API, later stops) holds only the cookie
    %% value, hashes it with SHA-256 in packages/core and passes the DIGEST. Every time below is the database's now(), never the application's.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    autonumber
    participant API as API (a later stop)
    participant R as sessions repository
    participant DB as PostgreSQL

    Note over API,DB: Login (stop 5 calls this): a NEW session, the presented one is deleted first
    API->>R: delete(presented digest)
    R->>DB: DELETE FROM sessions WHERE id_hash = $1
    API->>R: create(digest, userId, csrfToken, idleSeconds, absoluteSeconds)
    R->>R: refuse a bad digest, uuid, CSRF token or lifetime BEFORE any statement
    R->>DB: INSERT idle = now() + idle, absolute = now() + absolute (idle clamped to absolute)

    Note over API,DB: Every request with the cookie
    API->>R: findValid(digest, touchEverySeconds, idleSeconds)
    R->>DB: SELECT WHERE id_hash AND idle_expires_at > now() AND absolute_expires_at > now()
    alt unknown, malformed or expired on either clock
        DB-->>R: no row
        R-->>API: null (the same answer for every case, and no write)
    else alive
        DB-->>R: userId, csrfToken, idle, absolute
        R->>DB: UPDATE only WHERE last_seen_at <= now() - touchEvery (set last_seen_at = now(), idle = least(now() + idle, absolute))
        Note over R,DB: Inside the interval this UPDATE matches no row: no write per request (ADR 0003 rule 5)
        R-->>API: SessionIdentity (userId, csrfToken, idle, absolute)
    end

    Note over API,DB: Logout, log out everywhere, password change
    API->>R: delete(digest)
    R->>DB: DELETE one row (true once, then false)
    API->>R: deleteAllForUser(userId, keep optional)
    R->>DB: DELETE WHERE user_id = $1 AND id_hash <> keep (a malformed keep is refused, not ignored)

    Note over API,DB: Hygiene, the scheduled job auth.cleanup of stop 6 (run by the WORKER, not the API): correctness never depends on it
    API->>R: deleteExpired(limit), from the worker's handler, in batches of 1000
    R->>DB: DELETE at most limit rows WHERE idle_expires_at < now() OR absolute_expires_at < now(), picked FOR UPDATE SKIP LOCKED (never waits for a request)
```

- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged** (CLAUDE.md rule 10 as clarified on 2026-11-11: an embedded diagram is a dated snapshot, note N233).
- **Caused by:** stop 6 of the auth step (notes N229 to N233 in the brief).

### 2026-11-16: erratum to the amendment of 2026-11-11 (stop 6): its diagram, with its syntax fixed (audit foundation stop 8)

The first diagram in the amendment above (the cleanup sequence) does not render, because a `;` in its message or note text ends a Mermaid statement; below is the same diagram with each such `;` replaced by `,` and nothing else changed: its content is unchanged, and the original snapshot is left as it was (CLAUDE.md rule 10).

```mermaid
sequenceDiagram
    %% ADR 0013, stop 6: the auth cleanup AS BUILT (2026-11-11; decision D5, note N229). Where the schedule comes from, who turns it into a
    %% job, and how the pass holds locks so it cannot deadlock with a request.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md and in docs/project-brief.md. Keep the copies in sync.
    autonumber
    participant O as ops migrate (migration role)
    participant DB as PostgreSQL
    participant W as Every worker (schedule true)
    participant H as auth.cleanup handler (runtime role, unscoped scope)
    participant R as A request (login, reset)

    O->>DB: ensureQueues: queues auth.cleanup and auth.cleanup.dead (policy short)
    O->>DB: one schedule row: auth.cleanup, key "", "*/10 * * * *", UTC, payload {v, correlationId}, every other row removed
    Note over O,DB: Its own pool and no caller's transaction: each statement commits alone (S3 stays history). A second run finds the row as it is and writes nothing
    Note over W,DB: The API never schedules (its sender has schedule false, N152). Every worker runs pg-boss's scheduler
    loop every 30 s (cronMonitorIntervalSeconds), one worker wins the claim in pgboss.version
        W->>DB: forward each occurrence of the last 60 s once (one per slot, N172)
    end
    Note over W,DB: A firing starts 0 to about 35 s after its minute (N183), fine for hygiene
    W->>DB: send auth.cleanup (no singleton key: under short, a second firing while one waits is dropped)
    W->>H: the job (payload parsed with the strict envelope schema)
    loop for each table: sessions, then auth_tokens, then rate_limits, until a batch comes back short
        H->>DB: BEGIN, DELETE WHERE ctid = any(array(SELECT ctid ... WHERE expired LIMIT 1000 FOR UPDATE SKIP LOCKED)) AND expired, COMMIT
        Note over H,DB: One table, one statement, at most 1000 rows. A row a request holds is SKIPPED, never waited for
    end
    R->>DB: holds the users row, then tokens and sessions (the auth lock order)
    Note over H,R: The pass never waits, so it can never be part of a wait cycle: no 40P01. A request may wait for one statement of the pass
    H->>W: counts only: deletedLogins, deletedOneTimeCodes, deletedCounters, batches (no address, token or hash)
    Note over H,DB: Expired sessions on either clock, expired tokens (a consumed one waits for its expiry, at most 24 h), windows older than 1 h + 5 min
```

### 2026-11-11: stop 7a built the first web screens; what the build settled

- **Nothing decided above was reversed.** Stop 7 is split in two (the owner's instruction): **7a** is the router, the API client, the session and the gate, the form components, and the screens for sign-up, check your email, verify, login, an account page and logout; **7b** is forgot password, reset, change password and log out everywhere. The code is in `apps/web/src` (`api/`, `session/`, `navigation/`, `verify/`, `forms/`, `screens/`, `routes.tsx`, `start.tsx`, `components/alert.tsx` and `components/link.tsx`).
- **D8 as built.** `react-router` **8.4.0**, as N96 and D8 recorded: on 2026-11-11 it was 56.8 days old, no advisory in the GitHub database affects it (the one high-severity 8.x advisory, an RSC-mode CSRF bypass, covers versions below 8.3.0), and 8.5.0 and 8.5.1 fix no advisory of 8.4.0, so the policy did not force a newer one. It brings two transitive packages, `@remix-run/route-pattern` 0.22.1 and `cookie-es` 3.1.1, both the newest their ranges allow, both MIT, neither with an install script. `pnpm-workspace.yaml` is unchanged. **No TanStack Query and no form library.**
- **D1 rules 1 and 2 as built.** The token is read from the fragment by `startApp` **before the router exists and before React inserts anything**, kept in a module's memory, and removed with `history.replaceState` (which replaces the current entry, so no entry holds the token and the list does not grow); a fragment-only change of the URL while the page is open is caught by a `hashchange` listener. `Referrer-Policy: no-referrer` is a `<meta>` in `index.html` and a header of the Vite dev and preview servers; the production header stays a hosting item.
- **D3 on the client.** One client sends every request to `/api/...` with `credentials: "same-origin"`, `Accept: application/json`, a JSON body with its `Content-Type` (none without a body), `cache: "no-store"` and `redirect: "error"`, and the CSRF token from `GET /auth/me` or the login answer as `X-CSRF-Token` on every request that is not a GET. The token lives in the client's memory only; a reload gets it again from `/auth/me`.
- **The error shape (the stop 4 amendment) is read in one place** (`api/errors.ts`): each password code has a fixed sentence (the length ones use the bounds of `packages/shared`), a 401 on `/auth/me` is "signed out", a 401 at login is the one "invalid credentials" sentence, a 429 and a 503 put `Retry-After` into words, and the API's own `message` is never shown. A logout answered by a 401 is done (the stop 5a amendment).
- **A rule this ADR did not have: the "return to" address after login.** The gate sends a signed-out person to `/login?returnTo=<the page>`, and anything in a query string can be written by whoever sends the link. The login page and the gate follow it only if it is a path on this site (one leading `/`, no second `/` or `\`, no control character or space, and the same after every layer of percent-decoding, then the URL parser must agree that the origin is unchanged); anything else goes to the account page. **Strongest argument against:** a stricter rule (a fixed list of pages) would be simpler to prove; the path rule is kept because the gate must return a person to any page of the app, and each refused form is a test.
- **Strongest argument against the whole of 7a:** it is tested in jsdom against a fake API, so the cookie, the real address bar and the layout are unproven until the hand check and stop 8. Answer: the fake answers with the bodies and statuses of this ADR, the proofs of the API side are the real-database tests of stops 3 to 6, and the hand check is written step by step in `docs/local-development.md`.
- **Περίληψη:** χτίστηκαν οι πρώτες οθόνες (sign-up, έλεγχος email, verify, login, λογαριασμός, logout) με `react-router` 8.4.0· ένας client στέλνει τα πάντα στο ίδιο origin με JSON και το CSRF token σε κάθε εγγραφή, κρατώντας το μόνο στη μνήμη· το token του link φεύγει από τη διεύθυνση και το ιστορικό πριν σχεδιαστεί η σελίδα· το «return to» του login δέχεται μόνο διαδρομή του ίδιου site· `Referrer-Policy: no-referrer` στη σελίδα και στον dev server.
- **Diagram:** the web client as built (source: [docs/diagrams/0013-web-client-flow.mmd](../diagrams/0013-web-client-flow.mmd), also embedded in the brief; keep the copies in sync):

```mermaid
sequenceDiagram
    %% ADR 0013, stop 7a: the web client AS BUILT (2026-11-11; notes N234 to N237). How the SPA starts, takes an email link's token out of
    %% the URL before anything renders, learns the session from the server, and sends the CSRF token on every write.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md and in docs/project-brief.md. Keep the copies in sync.
    autonumber
    actor P as Person
    participant B as Browser (address bar, history)
    participant S as startApp (main.tsx)
    participant R as Router, session and gate
    participant C as API client (memory only)
    participant V as Vite dev server or host
    participant A as API

    P->>B: opens http://127.0.0.1:5180/verify#35;token=... from the email
    B->>V: GET /verify (the fragment is never sent)
    V-->>B: index.html, Referrer-Policy no-referrer (header and meta)
    S->>B: read location.hash, keep the token in memory
    S->>B: history.replaceState: /verify, no fragment (the entry is REPLACED, the list does not grow)
    Note over S,B: Before the router exists and before React inserts anything. A later fragment-only change is caught by a hashchange listener
    S->>R: create the router, render (StrictMode)
    R->>C: me()
    C->>V: GET /api/auth/me, credentials same-origin, Accept JSON
    V->>A: GET /auth/me (prefix removed, Origin and Host kept)
    alt no session
        A-->>C: 401
        C-->>R: null: signed out
    else a session
        A-->>C: 200 {user, csrfToken}
        C->>C: keep csrfToken in memory (never storage, never the URL)
        C-->>R: the user: signed in
    end
    Note over R: The gate: loading shows Loading; signed out on /account goes to /login?returnTo=the page; signed in on /login or /sign-up goes to returnTo, only if it is a same-site path, else /account

    P->>R: types a password on /verify, submits (one request at a time)
    R->>C: verify {token, password}
    C->>A: POST /api/auth/verify, JSON body, X-CSRF-Token if one is held
    alt a password code (400)
        A-->>R: the field shows the fixed sentence for the code; the token is kept for another try
    else invalid_or_expired_token, 429, 503
        A-->>R: one alert with the fixed sentence (Retry-After in words), focus moves to it
    else 200
        R->>R: forget the token, go to /login "Your email address is confirmed"
    end

    P->>R: logs in on /login
    C->>A: POST /api/auth/login {email, password}
    A-->>C: 200 {user, csrfToken} and Set-Cookie __Host-sid (HttpOnly, Secure, SameSite=Lax, Path=/)
    C->>C: the NEW csrfToken replaces the old one
    R->>R: signed in, go to safeReturnTo(returnTo)

    P->>R: Log out on /account
    C->>A: POST /api/auth/logout, no body, X-CSRF-Token
    alt 204, or 401 (the session was already gone, note N221)
        C->>C: forget the CSRF token
        R->>R: signed out ("You are logged out"), the gate goes to /login
    else 403, 503, network
        R->>R: an alert: "You are still logged in"
    end
    Note over C,A: Any 401 on a session route also tells the session context, which signs the page out
```

- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged.**
- **Caused by:** stop 7a of the auth step (notes N234 to N238 in the brief).

### 2026-11-12: stop 7b built the remaining auth screens; what the build settled

- **Nothing decided above was reversed.** Stop 7b is forgot password, reset, resend verification on the check-your-email page, change password and log out everywhere on the account page, the links between the screens and their polish. The code is in `apps/web/src` (`screens/forgot-password.tsx`, `screens/reset.tsx`, `screens/token-password.tsx`, `screens/check-email.tsx`, `screens/account.tsx`, `forms/email.ts`; changes in `api/`, `session/`, `forms/use-submission.ts` and `routes.tsx`). No dependency was added.
- **D1 rule 1 for `/reset`: the same code as `/verify`.** `startApp` already took the token out of the fragment on every path (stop 7a); the reset page asks `fragmentTokenFor("/reset")`. Verify and reset are one component with two configurations (D1: "one endpoint shape serves both"), and a scan holds that no file of `apps/web/src` but `verify/fragment-token.ts` reads a fragment or rewrites the address bar, so a second scrub cannot be added and drift.
- **D3 rule 5 on the client.** The answer of `POST /auth/change-password` is the rotated session's CSRF token, and the client replaces its token with it; the old one belongs to a deleted session and is refused. A `400 invalid_current_password` never signs the page out (only a 401 does).
- **Log out everywhere answered by a 401 is done, as logout is** (the stop 5a amendment's decision, which the stop 5b amendment applies to logout-all on the server side). It is behind a destructive confirmation (design principles R25).
- **Every answer the API gives identically gets one sentence.** Forgot password and resend show one result each, worded to be true for a verified, an unverified and an unknown address (the flow table); the forgot result is not the sign-up page, whose "24 hours, choose your password" is not true of a reset link. The invalid-link sentence is generic and each page adds its own way to a new link.
- **Reset and a signed-in browser.** Reset ends every session of the account, possibly this browser's; the page asks `GET /auth/me` again before it goes to the login page, so it does not keep showing a session the server has ended.
- **Not changed:** moving focus to the new page after a client-side navigation stays a landing row for stop 8; focus does move to the result of a submit that stays on the page.
- **Strongest argument against the whole of 7b:** as 7a, it is proven in jsdom against a fake API, so the rotation of the cookie, the address bar and the layout at 390 px are proven only by the owner's hand check and stop 8. Answer: the fake follows the real routes' rules (the old CSRF token refused after a change), and the hand check names each of those steps.
- **Περίληψη:** χτίστηκαν οι οθόνες forgot, reset, resend, αλλαγή κωδικού και logout παντού· το reset χρησιμοποιεί τον ίδιο κώδικα με το verify για να βγάλει το token από τη διεύθυνση, και ένας έλεγχος απαγορεύει δεύτερο αντίγραφο· μετά την αλλαγή κωδικού ο client κρατά το νέο CSRF token· λάθος τρέχων κωδικός δεν αποσυνδέει· το logout παντού ζητά επιβεβαίωση με εστίαση στο Cancel.
- **Diagram:** the web client as built, stops 7a and 7b (source: [docs/diagrams/0013-web-client-flow.mmd](../diagrams/0013-web-client-flow.mmd), also embedded in the brief; keep the copies in sync). It supersedes the copy embedded in the stop 7a amendment, which stays as it was (a dated snapshot):

```mermaid
sequenceDiagram
    %% ADR 0013, stops 7a and 7b: the web client AS BUILT (2026-11-12; notes N234 to N237 and N239 to N242). How the SPA starts, takes an
    %% email link's token out of the URL before anything renders (the same code for /verify and /reset), learns the session from the server,
    %% sends the CSRF token on every write, and replaces it when the session is rotated.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md (newest amendment) and in docs/project-brief.md. Keep the copies in sync.
    autonumber
    actor P as Person
    participant B as Browser (address bar, history)
    participant S as startApp (main.tsx)
    participant R as Router, session and gate
    participant C as API client (memory only)
    participant V as Vite dev server or host
    participant A as API

    P->>B: opens /verify#35;token=... or /reset#35;token=... from an email
    B->>V: GET /verify or /reset (the fragment is never sent)
    V-->>B: index.html, Referrer-Policy no-referrer (header and meta)
    S->>B: fragment-token.ts: read location.hash, keep the token in memory FOR THIS PATH
    S->>B: history.replaceState: the path, no fragment (the entry is REPLACED, the list does not grow)
    Note over S,B: Before the router exists and before React inserts anything, for every path. A later fragment-only change is caught by a hashchange listener. No other file of src reads a fragment or rewrites the URL (a scan)
    S->>R: create the router, render (StrictMode)
    R->>C: me()
    C->>V: GET /api/auth/me, credentials same-origin, Accept JSON
    V->>A: GET /auth/me (prefix removed, Origin and Host kept)
    alt no session
        A-->>C: 401
        C-->>R: null: signed out
    else a session
        A-->>C: 200 {user, csrfToken}
        C->>C: keep csrfToken in memory (never storage, never the URL)
        C-->>R: the user: signed in
    end
    Note over R: The gate: loading shows Loading. Signed out on /account goes to /login?returnTo=the page. Signed in on /login or /sign-up goes to returnTo, only if it is a same-site path, else /account. /verify, /reset, /forgot-password and /check-email are not gated

    P->>R: types a new password on /verify or /reset (one page, two configurations), submits (one request at a time)
    R->>C: verify or resetPassword {token, password}
    C->>A: POST /api/auth/verify or /api/auth/reset-password, JSON body
    alt a password code (400)
        A-->>R: the field shows the fixed sentence for the code, and the token is kept for another try
    else invalid_or_expired_token
        A-->>R: one alert, "This link is not valid or has expired." and the page's way to a new link (sign up again, or ask for a new reset email), and focus moves to it
    else 429, 503
        A-->>R: one alert with the fixed sentence (Retry-After in words), focus moves to it
    else 200
        R->>R: forget the token. Reset only, if this browser was signed in: ask /auth/me again (reset ended every session)
        R->>R: go to /login with "Your email address is confirmed" or "Your password is changed ... every device ... logged out". No session is created
    end

    P->>R: forgot password, or "Nothing arrived?" on /check-email: an address
    C->>A: POST /api/auth/forgot-password or /api/auth/resend-verification {email}
    alt 202, the same for every address
        A-->>R: ONE result sentence, true whether the account is verified, unverified or unknown, and focus moves to it
    else 429, 503
        A-->>R: one alert, "Too many attempts. Try again in N minutes." (Retry-After), focus moves to it
    end

    P->>R: logs in on /login
    C->>A: POST /api/auth/login {email, password}
    A-->>C: 200 {user, csrfToken} and Set-Cookie __Host-sid (HttpOnly, Secure, SameSite=Lax, Path=/)
    C->>C: the NEW csrfToken replaces the old one
    R->>R: signed in, go to safeReturnTo(returnTo)

    P->>R: Change password on /account: current and new
    C->>A: POST /api/auth/change-password {currentPassword, newPassword}, X-CSRF-Token
    alt 200 {csrfToken} and a new __Host-sid
        C->>C: the NEW csrfToken replaces the old one (the session was rotated: the old token now gets 403)
        R->>R: "Password changed": every other device logged out, this one stays, and focus moves to it
    else 400 invalid_current_password (a typo, or a reset in between, note N227)
        R->>R: one message on the Current password field, focused. Still signed in, the token unchanged
    else 400 a password code, 429, 503
        R->>R: the code on the New password field, or one alert
    else 401 (this session was ended elsewhere)
        R->>R: signed out, the gate goes to /login
    end

    P->>R: Log out, or Log out everywhere on /account
    Note over P,R: Log out everywhere is destructive (design principles R25): a danger button opens an alert dialog, focus starts on Cancel, only its confirm button sends
    C->>A: POST /api/auth/logout or /api/auth/logout-all, no body, X-CSRF-Token
    alt 204, or 401 (the session was already gone, note N221)
        C->>C: forget the CSRF token
        R->>R: signed out ("You are logged out" or "... on every device, this one included"), the gate goes to /login
    else 403, 503, network
        R->>R: an alert: "You are still logged in", focus moves to it
    end
    Note over C,A: Any 401 on a session route also tells the session context, which signs the page out. A 400, such as invalid_current_password, never does
```

- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged.**
- **Caused by:** stop 7b of the auth step (notes N239 to N242 in the brief).

### 2026-11-12: stop 8a built the real-browser suite, run locally; what the build settled

- **D6 is split in two (the owner's instruction).** **8a (this amendment)** is the Playwright suite, run locally and in the pinned Linux container; **8b** is the `e2e` CI job (its own job, no skip condition, the browser cached). Nothing decided above was reversed.
- **The dependencies (D6 and D10's 14-day rule).** `@playwright/test` **1.64.1** (2026-10-14, 29.0 days old; 1.65.0 is 6.7 days old and the strict policy refuses it) and `@axe-core/playwright` **4.14.0** (2026-10-15, 27.9 days), exact pins in `apps/web` devDependencies. They bring `playwright` and `playwright-core` 1.64.1 (Apache-2.0); `axe-core` 4.14.0 (MPL-2.0) was already in the lockfile. No package has an install script that pnpm runs (`@axe-core/playwright` has a `prepare` script, which runs only for a git or local package, never for a registry install). `allowBuilds` and `pnpm-workspace.yaml` are unchanged. **The browser is not a package:** `playwright install chromium` downloads Chrome for Testing **156.0.8078.4** (revision 1248, named in `playwright-core`'s `browsers.json`, so it is pinned by the package version) from Microsoft's CDN (`cdn.playwright.dev`); no checksum check of the download was found in the 1.64.1 code, so its integrity rests on HTTPS to that host. **Chromium only;** Firefox and WebKit are a landing row.
- **The suite has its own stack.** A global setup (not Playwright's `webServer`, which starts before any setup and so before the database exists) makes a database with the harness's own path (an empty database, the roles as `ops bootstrap` sets them, the real `ops migrate`, a clone), through a CLI in `packages/db` test support, because `apps/web` may not import the database driver. It refuses to run against any database that is not a suite clone. It then starts the compiled API, the compiled worker, `vite preview` of the **production build** (made by `pnpm build`, the command CI's Build step runs: `tsc -b`, then `vite build` for the web app; the owner's decision B before the commit, N247) and a Vite dev server for the dev-only `/design` page only, as `node` children on fixed ports of their own (3190, 5190 and 5191), each from an empty environment plus the operating system's variables: only the database step sees the admin and migration URLs, the API and the worker get the clone's runtime URL (the per-step rule of N177). Teardown runs after a failed test too: the processes, then the database, then the run's own emails in Mailpit.
- **What the browser proved that nothing before could.** Chromium keeps `__Host-sid` set over `http://127.0.0.1` (N237's hypothesis, seen by the owner in N243, now a test on every run), with `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/` and no `Domain` read from the browser context, and the raw `Set-Cookie` through the proxy has no `Domain`; since Chromium refuses a `__Host-` cookie that breaks any of the three prefix rules, keeping it is itself a proof. The emailed token is gone from the address bar and from **every history entry** (read through the DevTools protocol, so Chromium only). No token, password, CSRF value or cookie value is in storage, the console or any request URL of the journey.
- **D1 rule 2 holds in the browser with no exception.** The journey asserts that **no request of any page carries a `Referer` header**, against the production build (the page's meta tag, and `Referrer-Policy: no-referrer` on every response of `vite preview`, the linked stylesheet included). A first version ran the dev server, where Chromium sends the page's URL as `Referer` on a font fetched by an inline `<style>` (the way the dev server inserts CSS); that exception is **superseded and closed** by running the build (N247). The production host must still send the header (a landing row of the hosting step).
- **The accessibility pass (ADR 0009 rule 8, and the two controls D6 keeps).** axe with WCAG 2.0 to 2.2 A and AA, so `color-contrast` included, on every auth screen and state at 390 and 760 px, on the account page with the logout-everywhere dialog open, and on `/design`; no horizontal scroll; a focus ring on every Tab stop (matched `:focus-visible`, an outline of at least 2px, and pixels that change when focus leaves). Each check has a control on a real page broken in the browser (a low-contrast sentence, a 600px element at 390 px, a style that removes the ring) and the control fails if the check does not report it. A contrast axe **cannot decide** is not a pass: an auth screen must have none; the dialog may have only the two overlap reasons (a modal lies over the page) and `/design` only those of a symbol glyph and of a table scrolled out of its box, each named in the spec. It found one defect: the colour tables of `/design` were sideways-scrolling regions a keyboard could not reach (fixed as the Table component's scroll box). **Strongest argument against:** axe is automated and catches part of WCAG; the screen-reader pass of the polish phase stays.
- **Focus after a page change (the landing row; the pattern decided in this stop).** The new page's `<h1>` (focusable by script only) receives focus after any client-side page change, and nothing moves on the first page of a document load, which is recognised by react-router's location key so StrictMode's double effect does not count. Chosen over an announced route change, which tells a screen reader but leaves keyboard focus on `<body>`. Proven in jsdom and in the browser (with the keyboard, Back, a submit, and a first-load redirect). **Strongest argument against:** focusing a heading after every page change draws a ring on it after keyboard use, and a person who does not use a screen reader may find that odd; a screen reader has not been run.
- **Flakiness rules.** No retries, one worker (the tests share one API and one rate-limit table), bounded waits only, and a Vitest scan that fails on a fixed sleep in the suite; a trace and a screenshot are kept for a failed test only.
- **Not part of `pnpm test`, on purpose** (ADR 0008 rule 4): it needs a browser, ports and Mailpit. Its support code and its database CLI are tested inside `pnpm test`. **What the build does not exercise in the browser, and where it is exercised:** React StrictMode's double effects and React's development checks and warnings run in the jsdom tests (Vitest runs React's development build; `startApp`, which renders in StrictMode, is used by `test/verify/fragment-token.test.tsx` and `test/navigation/page-focus.test.tsx`), and on the `/design` dev server. **Strongest argument against the build:** the hand check and every developer use the dev server, which the browser suite now reaches only for `/design`.
- **ADR 0008's open item "a Playwright flow count cap and the exact flows are set when the UI exists":** the suite has one journey (the whole auth flow), the accessibility pass (22 screen checks, 4 dialog and `/design` checks, 3 controls) and 5 focus tests: 35 tests. Whether that is the cap is the owner's decision; it is recorded here as built, not as decided.
- **Περίληψη:** χτίστηκε η σουίτα Playwright (Chromium) που τρέχει τοπικά και σε Linux container, με δική της βάση, API, worker και Vite· αποδεικνύει στον browser το cookie `__Host-sid` με όλα τα attributes, ότι το token φεύγει από τη διεύθυνση και από όλο το ιστορικό, και ότι κανένα μυστικό δεν φτάνει σε storage, console ή URL· το axe με contrast τρέχει σε κάθε οθόνη σε 390 και 760 px, με controls που πρέπει να αποτύχουν· η εστίαση πηγαίνει στον τίτλο της νέας σελίδας· η σουίτα τρέχει το production build μέσω vite preview και κανένα αίτημα δεν στέλνει Referer, οπότε η εξαίρεση των fonts του dev server έκλεισε.
- **Diagram:** one run of the suite (source: [docs/diagrams/0013-e2e-run-sequence.mmd](../diagrams/0013-e2e-run-sequence.mmd), also embedded in the brief; keep the copies in sync):

```mermaid
sequenceDiagram
    %% ADR 0013, stop 8a: one run of the real-browser suite, AS BUILT (2026-11-12; notes N244 to N247). What starts, what each process is
    %% given, what the tests read, and how everything is stopped, on success and on failure.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md (stop 8a amendment) and in docs/project-brief.md. Keep the copies in sync.
    autonumber
    participant R as pnpm e2e (tsc -b, then Playwright)
    participant G as global-setup.ts
    participant D as e2e-database CLI (packages/db)
    participant PG as PostgreSQL
    participant S as API, worker, Vite (node children)
    participant B as Chromium (one worker)
    participant M as Mailpit

    R->>G: after pnpm build, before the first test
    G->>M: GET /api/v1/info (bounded wait)
    G->>D: create (the ONLY step that sees the admin and migration URLs)
    D->>PG: sweep stale suite databases, empty database, roles as ops bootstrap, the REAL ops migrate, clone saas_test_run_random
    D-->>G: one JSON line: run id and the clone's RUNTIME URL
    G->>G: refuse any name that is not a suite clone (never saas_dev)
    G->>S: API on 127.0.0.1:3190 (runtime URL, APP_BASE_URL 127.0.0.1:5190, a key made for this run), wait for /health
    G->>S: worker (runtime URL, Mailpit SMTP), wait for "worker started"
    G->>G: refuse a missing or stale production build (apps/web/dist, made by pnpm build: tsc -b, then vite build)
    G->>S: vite preview of that build on 127.0.0.1:5190 proxying /api, wait for the page and the proxied /health
    G->>S: a Vite dev server on 127.0.0.1:5191 for /design only (not in the build), wait for the page and its entry module
    Note over G,S: Each child starts from an EMPTY environment plus PATH and the OS variables, and is node itself (no pnpm or shell wrapper)
    alt any start fails
        G->>S: stop what started
        G->>D: drop the run
        G-->>R: the error with the end of each log, and no test runs
    end
    loop journey, accessibility at 390 and 760 px, focus, controls (no retries)
        B->>S: the screens of the build, through the preview proxy, at 127.0.0.1:5190 (and /design at 5191)
        B->>M: search by the run's own address, bounded expect.poll
        Note over B: cookie fields from the browser context, history entries from the DevTools protocol, axe, layout, focus ring
    end
    R->>G: the returned teardown, also after a failed test
    G->>S: stop the API and the worker first, then both Vite servers (SIGTERM on Linux, kill on Windows, bounded)
    G->>D: drop the run (the clone and its template)
    G->>M: delete the messages to this run's addresses, and no others
    Note over R: every run writes to its own folder reports/e2e/runs/time-random (artifacts, logs, results.json), never deleted by a later run, and a run that does not pass prints it
```

- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged.**
- **Caused by:** stop 8a of the auth step (notes N244 to N247 in the brief).

### 2026-11-13: stop 8b built the e2e CI job; a sentence of the stop 8a amendment corrected

- **D6 is complete.** The `e2e` job of `.github/workflows/ci.yml` runs the browser suite on every pull request and every push to `main`: its own job, no job-level condition, the same PostgreSQL service as the other jobs and Mailpit at the tag of `compose.yaml`, the production build made with no credential, then the suite with the four fake database URLs in its step only. **The browser is cached** (D6): `actions/cache` (v6.1.0, pinned by commit) keeps `~/.cache/ms-playwright` under the exact `playwright-core` version of the lockfile and no fallback key, and Playwright reads only the folder of the revision its own `browsers.json` names, so a cache cannot hand it another build; it does not check the bytes either (a landing row of the security hardening step). **Evidence on failure only:** `actions/upload-artifact` (v7.0.2, pinned by commit) under `if: failure()`, the only condition in the workflow, keeps `reports/e2e/` for 7 days. A trace holds only values of that run's own database, which the teardown drops, on a runner that is thrown away (notes N248 to N250).
- **Correction (the owner's decision A).** The stop 8a amendment above says "only the database step sees the admin and migration URLs". That held for the processes the suite starts (the API, the worker and Vite begin from an empty environment) and **not** for Playwright's own processes: the control of stop 8b showed a test worker holding `ADMIN_DATABASE_URL`. **Now:** the global setup's first statement takes the four URLs out of the runner's environment (`takeDatabaseUrls` in `apps/web/e2e/support/stack-env.ts`) and keeps a copy for the database step, at the start and in the teardown. Playwright starts its test workers after the global setup, so a worker inherits none of them. The runner itself holds them from its start until that statement. **Proven:** `e2e/environment.spec.ts` asserts in a real worker that none of the four is set, and that `E2E_RUN_TAG`, which the setup sets last, is (so it reads the environment taken after the setup). With the deletion removed, that test fails, naming all four. Three Vitest tests hold the function and the order in the setup. **No spec needs a database URL;** if one ever does, this rule has to be revisited, not bypassed. **Strongest argument against:** the environment lives for minutes on a runner that is thrown away, and the fix relies on when Playwright forks its workers; the browser test is what notices if a Playwright release changes that.
- **ADR 0008 rule 4, as built:** the suite is in a separate job and it is not where security rules are proven: each property it checks in the browser is also proven by Vitest or by the API tests. Whether the four checks block a merge is a repository setting, not set yet.
- **Περίληψη:** το D6 ολοκληρώθηκε με το job `e2e` στο CI (cache του Chromium με κλειδί την ακριβή έκδοση, τεκμήρια μόνο σε αποτυχία, για 7 ημέρες). Διορθώνεται μια φράση της τροποποίησης του stop 8a: τα URLs της βάσης τα έβλεπαν και τα processes του ίδιου του Playwright. Τώρα το global setup τα αφαιρεί πρώτο από το environment, και ένα test σε πραγματικό worker αποδεικνύει ότι δεν υπάρχει κανένα από τα τέσσερα.
- **Diagram:** one run of the suite, as it is now (source: [docs/diagrams/0013-e2e-run-sequence.mmd](../diagrams/0013-e2e-run-sequence.mmd), also embedded in the brief; keep the copies in sync; the copy in the stop 8a amendment is a dated snapshot):

```mermaid
sequenceDiagram
    %% ADR 0013, stops 8a and 8b: one run of the real-browser suite, AS BUILT (2026-11-12, updated 2026-11-13; notes N244 to N247 and N252). What starts, what each process is
    %% given, what the tests read, and how everything is stopped, on success and on failure.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md (the newest amendment, of stop 8b; the stop 8a amendment holds a dated snapshot) and in docs/project-brief.md. Keep the living copies in sync.
    autonumber
    participant R as pnpm e2e (tsc -b, then Playwright)
    participant G as global-setup.ts
    participant D as e2e-database CLI (packages/db)
    participant PG as PostgreSQL
    participant S as API, worker, Vite (node children)
    participant B as Chromium (one worker)
    participant M as Mailpit

    R->>G: after pnpm build, before the first test (in CI: the step's env holds the four database URLs)
    G->>G: FIRST, take the four database URLs out of the runner's process.env, keep a copy for the database step only
    G->>M: GET /api/v1/info (bounded wait)
    G->>D: create, with that copy (the ONLY process that gets the admin and migration URLs)
    D->>PG: sweep stale suite databases, empty database, roles as ops bootstrap, the REAL ops migrate, clone saas_test_run_random
    D-->>G: one JSON line: run id and the clone's RUNTIME URL
    G->>G: refuse any name that is not a suite clone (never saas_dev)
    G->>S: API on 127.0.0.1:3190 (runtime URL, APP_BASE_URL 127.0.0.1:5190, a key made for this run), wait for /health
    G->>S: worker (runtime URL, Mailpit SMTP), wait for "worker started"
    G->>G: refuse a missing or stale production build (apps/web/dist, made by pnpm build: tsc -b, then vite build)
    G->>S: vite preview of that build on 127.0.0.1:5190 proxying /api, wait for the page and the proxied /health
    G->>S: a Vite dev server on 127.0.0.1:5191 for /design only (not in the build), wait for the page and its entry module
    Note over G,S: Each child starts from an EMPTY environment plus PATH and the OS variables, and is node itself (no pnpm or shell wrapper)
    alt any start fails
        G->>S: stop what started
        G->>D: drop the run
        G-->>R: the error with the end of each log, and no test runs
    end
    Note over R,B: Playwright starts its test worker after the global setup, from the runner's environment of that moment: no database URL (environment.spec.ts)
    loop journey, accessibility at 390 and 760 px, focus, controls, the worker's environment (no retries)
        B->>S: the screens of the build, through the preview proxy, at 127.0.0.1:5190 (and /design at 5191)
        B->>M: search by the run's own address, bounded expect.poll
        Note over B: cookie fields from the browser context, history entries from the DevTools protocol, axe, layout, focus ring
    end
    R->>G: the returned teardown, also after a failed test
    G->>S: stop the API and the worker first, then both Vite servers (SIGTERM on Linux, kill on Windows, bounded)
    G->>D: drop the run (the clone and its template), with the same copy
    G->>M: delete the messages to this run's addresses, and no others
    Note over R: every run writes to its own folder reports/e2e/runs/time-random (artifacts, logs, results.json), never deleted by a later run, and a run that does not pass prints it
```

- **The original text above and every earlier amendment, with its embedded diagrams, are unchanged.**
- **Caused by:** stop 8b of the auth step (notes N248 to N252 in the brief).

### 2026-12-18: D4's client IP behind Render and Cloudflare (going-public stop 5b)

**Status of this amendment:** a pointer. The decision, its options and the strongest argument against it are in ADR 0016's amendment "2026-12-18: stop 5b" and the brief's note N447; decided by the owner on 2026-12-18 and built on `fix/client-address-and-forward-only`, not live until that pull request is merged and deployed. *(Merged as `5073c69`, pull request #20, and deployed on 2026-12-19; shown live on 2026-12-22, brief, note N447 (6).)*

- **What changes in D4:** "Client IP: Fastify `trustProxy` is `false` unless `TRUSTED_PROXY_HOPS` is set to an integer; it is never `true`" still holds, but the limiter's address key and the log's pseudonym no longer read `request.ip`. They read `request.clientAddress` (`apps/api/src/client-address.ts`): `CF-Connecting-IP` when the request came from Caddy, through Render's proxy on loopback, with a Cloudflare hop third from the right of `X-Forwarded-For` (Cloudflare's ranges pinned in `packages/shared`), and the header holds one address; otherwise `request.ip`, as before. With no `TRUSTED_PROXY_HOPS`, nothing changes.
- **Why:** behind Render, `request.ip` was Caddy's peer, Render's proxy, so every visitor shared the per-address counters (ADR 0016, amendment of 2026-12-18 and stop 5b).
- **Unchanged:** the keys' derivation (HMAC-SHA-256 with `RATE_LIMIT_KEY_SECRET`, IPv4 whole, IPv6 by its /64), every limit, the per-account key, the failure mode.

The rate limiter in a request, current (source: [docs/diagrams/0013-rate-limit.mmd](../diagrams/0013-rate-limit.mmd)); the copy in the amendment of 2026-11-09 is a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0013, stop 4: where the rate limiter sits in a request, as built (apps/api, 2026-11-09). The real routes attach it in stop 5.
    %% Source of the diagram embedded in docs/adr/0013-auth-mechanics.md. Keep the copies in sync.
    %% Updated 2026-12-18 (going-public stop 5b, note N447; ADR 0013's amendment of that date, which carries the current copy): the address is request.clientAddress.
    autonumber
    participant B as Client
    participant G as Guards (preParsing, stop 3b)
    participant L as Limiter (preValidation)
    participant DB as PostgreSQL (runtime role)
    participant H as Handler (later, password hashing)

    B->>G: POST with a body
    alt CSRF layer 1 refuses
        G-->>B: 403 csrf_rejected, not counted
    end
    Note over G,L: the body is parsed here, and one that cannot be parsed is a 400, not counted
    alt the route declares no buckets
        L->>H: nothing is counted
    else the route declares buckets
        Note over L: the address comes from request.clientAddress: CF-Connecting-IP behind Render and Cloudflare when every condition holds (0016-client-address-flowchart.mmd), otherwise request.ip, so the trustProxy setting. IPv4 whole, an IPv4-mapped address as its IPv4, IPv6 by its /64. The account is the submitted email, trimmed and lower-cased, whether or not it exists
        Note over L: each key is HMAC-SHA-256 with RATE_LIMIT_KEY_SECRET, never the raw value
        L->>DB: one transaction of its own, one atomic INSERT ON CONFLICT per bucket
        alt the database call fails
            DB-->>L: an error
            L-->>B: 503 temporarily_unavailable and Retry-After, it fails closed
        else any count is over its maximum
            DB-->>L: the counts and the seconds left
            L-->>B: 429 rate_limited and Retry-After, the same for every account except the request id
        else all within their maximum
            DB-->>L: committed, so nothing later can undo the count
            L->>H: the handler runs
            H-->>B: the answer, and a failure here has still used up an attempt
        end
    end
```

**Περίληψη:** Το κλειδί διεύθυνσης του rate limiter δεν διαβάζει πια το `request.ip` αλλά το `request.clientAddress`: το `CF-Connecting-IP` όταν το αίτημα ήρθε από τον Caddy, μέσω του proxy του Render και ενός hop του Cloudflare, αλλιώς το `request.ip` όπως πριν. Η απόφαση και το ρίσκο που απομένει είναι στο ADR 0016.
