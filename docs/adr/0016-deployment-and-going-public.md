# ADR 0016: Deployment and going public

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

At Milestone 2 the owner decided that the next step is **going public, before Stripe**: a live, secure demo of what exists today (auth, organizations, invitations, permissions, projects, the audit log), deployed continuously from `main`. Stripe, usage limits and the rest follow, each deployed as it lands. Until now the build order put deployment last ("Polish and deploy"), and many landing rows wait for "the hosting step" or "the deploy step" (brief, note N417 R3).

Everyday analogy: so far the shop has been built and tested in a workshop with the doors shut. Opening it to the street needs a building (the host), one front door that everything goes through (one origin), a lock that knows who may be inside (the trusted-proxy count and the startup identity check), a sign on the window saying what is a sample (the demo), a delivery van with a registered return address (the email domain), and a caretaker who notices when the boiler stops (the alarms and the backup).

What the existing decisions require of any host:

1. **A long-lived worker** (ADR 0005): pg-boss polls the database, and its cron fires only from a worker started with `schedule: true` (note N172). Serverless-only hosting does not fit.
2. **Same-site, in fact same-origin** (ADR 0003 rule 8, ADR 0013 D3): the session cookie is `__Host-sid` (host-only, no `Domain`), and CSRF layer 1 accepts only `Sec-Fetch-Site: same-origin` and an `Origin` equal to the app's origin.
3. **Three database roles plus an admin** (brief, "Database roles"): the API and the worker hold only the runtime role; `ops migrate` and `ops audit-partitions` run as the migration role; the admin is used once, by `ops bootstrap`.
4. **PostgreSQL 17 or 18** (note N10: no PostgreSQL-18-only features, so a provider on 17 is acceptable and CI is then aligned to it).
5. **Migrations before the new version starts** (ADR 0007, "Who runs the pg-boss schema migration"): the application never migrates at start-up.
6. **Partition maintenance on a schedule, with an alarm a person sees** (ADR 0010; brief landing rows "Schedule `ops audit-partitions`" and "A failing maintenance run raises a visible alarm").
7. **The client address comes only from `trustProxy`** (ADR 0013 D4 and its stop 3a amendment): `TRUSTED_PROXY_HOPS` becomes a function, never `true`, and every per-address rate limit depends on it.

The plan, with its options and the prices and limits read on the web on 2026-12-01, was approved by the owner on 2026-12-01 with decisions D1 to D7 (brief, notes N417 and N418). D5 (the process tiers) is a working rule, recorded in `CLAUDE.md` rule 19 and in the brief, not here.

## Options

### D1: the host

| Option | API and worker | PostgreSQL | Scheduled jobs | Verdict |
|---|---|---|---|---|
| **A. Northflank Sandbox (free)** | 2 services, "Always on, no sleeping", "Up to $20/mo of resources" | 1 database add-on, "Backups & restores: Included"; versions not stated on the pricing page | 2 jobs ("cron schedule or one off") | Fits; a payment method is required |
| B. Railway Hobby (about 10 euros) | $5 a month including $5 of usage, metered | A PostgreSQL template on a volume (our own image tag, so 18 as in CI); backups and point-in-time recovery cost extra | cron services | Fits if the metered usage stays near the allowance; figures from third parties only |
| C. Fly.io with a free database elsewhere | No free tier for new customers; shared-cpu-1x 256 MB is $2.19 a month | Managed PostgreSQL far over budget, so Supabase or Aiven free | scheduled machines | The database is the weak half |

Rejected on the free budget: Render (free web services sleep after 15 minutes, no free worker, the free database is deleted after 30 days), Koyeb (one web service that sleeps after an hour), Neon free as the database (100 CU-hours a month with scale-to-zero that cannot be disabled; a polling worker keeps it awake and uses the month up), Supabase free (500 MB, paused after a week, no backups, and its Data API, roles and schemas clash with `ops bootstrap`), Oracle Always Free (idle instances can be reclaimed, and the free ARM limits were halved in August 2026).

### D2: the domain

- **A. A custom domain** (chosen): the only way to send email from our own address with SPF, DKIM and DMARC, and a URL that does not name the vendor. About 10 to 15 euros a year, not verified yet (two registrars with verified prices are due before stop 7).
- **B. The host's subdomain:** free and safe for one origin (note N417 R5), but no real email and the URL is tied to the vendor.

### D3: trying the demo without signing up

- **A. Published shared passwords, one per role.** Rejected: ten wrong attempts lock an account for 15 minutes (ADR 0013 D4), and anyone could change the password.
- **B. Passwordless "Try as" buttons for demo-flagged users of one shared demo organization, reset on a schedule** (chosen, with the owner's three guards below).
- **C. A fresh sandbox organization per visitor, expiring after a day.** No interference between visitors, but it needs cross-organization cleanup (ADR 0012 brought forward), per-address and daily caps, and database growth; about three more stops.

### D4: public sign-up

- **A. Off, behind a production setting** (chosen).
- **B. On from the first deploy.** Shows the real first flow, but the email allowance (100 a day on the provider's free tier), the domain's reputation (sign-up and `account-exists` emails go to any typed address), the abandoned unverified users (a landing row) and the missing pepper (a landing row) all argue against it.

### D6: one origin, and where the proxy runs

- **A. One origin, Caddy in the API container** (chosen): Caddy serves `apps/web/dist`, sets the SPA's headers and proxies `/api/*` to Node with the prefix removed (note N34). The cookie, CSRF and ADR 0003 stay exactly as built.
- **B. One origin, Fastify serves the files and rewrites `/api` itself:** one process, but it changes the route registry and the API's security surface.
- **C. Separate `app.` and `api.` subdomains:** CORS with credentials, an allowlist and preflights, **and a change to CSRF layer 1**, which refuses `Sec-Fetch-Site: same-site` today (note N417 R1). Rejected.

### D7: the repository goes public at the end of the step

The owner's decision (the job search, and unlimited Actions minutes for a public repository). Before the owner changes the visibility, a stop scans the whole git history for secrets with a tool pinned by digest (no new dependency in the repository), lists every finding with its verdict, and checks the history for personal data.

## Decision

- **D1 = A, Northflank Sandbox, with stop 1 as the gate.** If any check of stop 1 fails (the PostgreSQL version, `CREATEROLE` for the admin, whether a cron job counts as one of the two jobs, the workloads' cost against the allowance, `max_connections`), work stops and the owner gets the Railway fallback before anything depends on the host.
- **D2 = A, a custom domain**, bought by the owner.
- **D3 = B**, with three guards: (1) a demo user may not log out everywhere or change a password (refused, with tests); (2) the demo route issues sessions only for demo-flagged users who are members of the demo organization, is rate-limited per address, and exists only when a production setting enables it; (3) the demo resets every hour and the screen says so.
- **D4 = A**, sign-up off behind a production setting.
- **D6 = A**, Caddy in the API container, with graceful shutdown re-proven for the container.
- **D7**, the history scan stop before the close-out; the owner flips the visibility.

- **Recommendation at the time:** as chosen, for each.
- **Strongest argument against the chosen options:** everything rests on one vendor's free plan, rebuilt in October 2026, and generous free plans get cut (Fly removed its free allowance, Oracle halved its free compute); two jobs leave no spare slot. And D3 adds a new way to obtain a session, the most security-sensitive code of the step, while the demo's state is shared between visitors (one visitor can delete every project until the next reset).
- **Why we accepted that risk:** stop 1 checks the free plan's limits before anything depends on it, and the fallback is named. The application is built to a contract (an image, environment variables, a PostgreSQL URL), not to the vendor, so a move costs a deploy workflow, not code. The demo route is guarded three ways, tested with negative cases, and switched off unless configured; the hourly reset bounds the damage a visitor can do.

## Consequences

- **Easier:** an interviewer can open the product; every later step lands on a live site; the security headers, the proxy and the identity of the database user are proven on the real host, not only locally.
- **Harder:** a continuous deploy makes CI the only gate before production, so the required checks on `main` must be configured (the owner's setting) and CI shown red once on a deliberate violation (the brief's landing row). Migrations must be "expand, then contract": each one must work with the previous version of the app, because an app rollback never rolls the schema back.
- **The order of the build changes:** the going-public step comes before Stripe (brief, build order). Landing rows that waited for "the hosting step" or "the deploy step" land in its stops; rows that matter only once sign-up is open (the pepper, abandoned unverified users) wait for the day sign-up is turned on (brief, note N419).
- **Known risks and gaps:** the free plan's terms; the two-job limit; PostgreSQL 17 only would mean aligning CI to 17 (N10 allows it); argon2 on a fraction of a CPU is several times slower (measured in stop 4); the hop count depends on the host's ingress and is measured, not assumed; the hourly reset cannot remove the demo organization's audit events, so the append-only log keeps every reset (note N417 R6, decided in stop 6); demo invitations send no email.
- **Required tests (security-relevant, CLAUDE.md rule 6):**
  - The startup identity check: the API and the worker started with a migration-role URL and with a superuser URL each exit 78 and serve nothing; with the runtime role they start (the brief's landing row).
  - `TRUSTED_PROXY_HOPS` required when `NODE_ENV=production`; on the live site a forged `X-Forwarded-For` does not change the rate-limit key.
  - The image holds `dist/src` and no `dist/**/dev/` and no tests (a check that fails if either is present).
  - The SPA's headers (CSP, HSTS, `Referrer-Policy: no-referrer`, `nosniff`) on the page, the scripts, the CSS and the fonts, against the container in CI and on the live site.
  - The sign-up setting: off means the route answers 404 and the screen has no link; on means today's behaviour.
  - The demo route: absent unless enabled; refuses a user that is not demo-flagged, or flagged but not a member of the demo organization; rate-limited per address; a demo user's change-password and log-out-everywhere are refused while a plain log out works.
  - The worker's SMTP check at start: a wrong login exits 69 and takes no job.
  - The container's graceful shutdown: SIGTERM to the container reaches Node, which drains and exits within `SHUTDOWN_TIMEOUT_MS`.
  - The scheduled maintenance: a held read makes the run fail and the alarm reaches the owner (a documented dry run).

## Diagram

Which host, and why (source: [docs/diagrams/0016-hosting-decision.mmd](../diagrams/0016-hosting-decision.mmd)):

```mermaid
%% ADR 0016: which host runs the public demo (the owner's decisions D1 and D2, 2026-12-01, note N418).
flowchart TD
    need["What the host must run<br/>an always-on worker (pg-boss polls, its cron needs a schedule true worker),<br/>the API with Caddy, managed PostgreSQL 17 or 18 (N10),<br/>two scheduled or one-off jobs under the migration role, backups"]
    need --> free{"Free tier that runs<br/>all of it without sleeping?"}
    free -->|"Render: web sleeps after 15 min, no free worker,<br/>free database deleted after 30 days"| no1["Rejected"]
    free -->|"Koyeb: one web service, sleeps after 1 h"| no1
    free -->|"Neon free as the database: 100 CU-hours,<br/>scale to zero cannot be disabled,<br/>a polling worker uses up the month"| no1
    free -->|"Oracle Always Free VM: idle reclaim,<br/>limits halved in August 2026"| no1
    free -->|"Northflank Sandbox: 2 services, 2 jobs,<br/>1 database, always on, backups included"| gate{"Stop 1, the gate:<br/>PostgreSQL version, CREATEROLE,<br/>cron counts as a job, cost against the allowance,<br/>max_connections"}
    gate -->|"every check passes"| nf["Chosen: Northflank Sandbox (D1)"]
    gate -->|"any check fails"| stop["Stop, and bring the owner<br/>the Railway Hobby fallback<br/>before anything depends on the host"]
    nf --> topo["One origin: Caddy in the API container<br/>serves the SPA and strips /api (D6)"]
    topo --> dom["A custom domain, bought by the owner (D2)<br/>needed for SPF, DKIM and DMARC"]
```

The deployment as planned (source: [docs/diagrams/0016-deployment-topology.mmd](../diagrams/0016-deployment-topology.mmd)):

```mermaid
%% ADR 0016: the deployment, as planned (note N418). Not built yet: stops 1 to 9 of the going-public step build it.
flowchart LR
    browser["Browser<br/>one origin: https://app.domain"]
    subgraph NF["Northflank project (Sandbox)"]
        direction TB
        ingress["Host ingress<br/>TLS, appends X-Forwarded-For"]
        subgraph APIC["Service 1: the API container (one image)"]
            direction TB
            caddy["Caddy<br/>serves apps/web/dist<br/>sets CSP, HSTS, Referrer-Policy<br/>strips /api (N34)"]
            api["Node: apps/api<br/>trusts 2 proxy hops<br/>runtime role only"]
            caddy -->|"/api/* as /*"| api
        end
        worker["Service 2: apps/worker<br/>schedule true, runtime role<br/>SMTP verified at start"]
        migrate["Job 1: ops migrate<br/>migration role<br/>before every rollout"]
        partitions["Job 2: ops audit-partitions<br/>migration role, on a schedule<br/>exit 1 is an alarm"]
        db[("Database add-on: PostgreSQL<br/>private, backups by the host<br/>roles made once by ops bootstrap")]
        ingress --> caddy
        api --> db
        worker --> db
        migrate --> db
        partitions --> db
    end
    browser --> ingress
    worker -->|"SMTP over TLS"| mail["Email provider<br/>sender domain with SPF, DKIM, DMARC"]
    gh["GitHub Actions<br/>CI, then the deploy workflow"] -->|"image by commit SHA, then the host API"| NF
    hc["Healthchecks.io<br/>pinged on success only"] -.->|"no ping in 26 h: email"| owner["The owner"]
    partitions -.->|"ping on success"| hc
    up["Uptime monitor<br/>/api/health and the page"] -.->|"down: email"| owner
    operator["Operator machine<br/>ADMIN and ERASURE URLs,<br/>never stored on the host"] -.->|"temporary port-forward"| db
```

One request on the public site (source: [docs/diagrams/0016-one-origin-request-sequence.mmd](../diagrams/0016-one-origin-request-sequence.mmd)):

```mermaid
%% ADR 0016: one request on the public site, as planned (D6, note N418). The hop count is measured in stop 4, not assumed.
sequenceDiagram
    autonumber
    participant B as Browser
    participant I as Host ingress
    participant C as Caddy (API container)
    participant A as API (Node)
    participant DB as PostgreSQL
    B->>I: GET /projects (a page of the SPA)
    I->>C: same request, X-Forwarded-For client
    C-->>B: index.html with CSP, HSTS, Referrer-Policy no-referrer, no-cache
    B->>I: POST /api/organizations/:id/projects with Origin, Sec-Fetch-Site same-origin, X-CSRF-Token, cookie __Host-sid
    I->>C: X-Forwarded-For client
    Note over C: trusted_proxies keeps the ingress's X-Forwarded-For and appends the ingress address
    C->>A: POST /organizations/:id/projects (the /api prefix stripped)
    Note over A: socket is Caddy (hop 0), the ingress is hop 1, so request.ip is the client with TRUSTED_PROXY_HOPS 2
    A->>A: CSRF layer 1 (same-origin only), session, layer 2 token, membership and permission
    A->>DB: the write as saas_runtime, in one transaction with its audit event
    DB-->>A: committed
    A-->>B: 201 through Caddy and the ingress
    Note over B,A: Separate app and api subdomains were rejected: the browser would send Sec-Fetch-Site same-site, which layer 1 refuses (ADR 0013 D3, note N417 R1)
```

A deploy from `main` (source: [docs/diagrams/0016-deploy-sequence.mmd](../diagrams/0016-deploy-sequence.mmd)):

```mermaid
%% ADR 0016: continuous deployment from main, as planned (stop 5, note N418). Migrations run before the rollout and are never rolled back.
sequenceDiagram
    autonumber
    participant M as main (a merged pull request)
    participant CI as GitHub Actions CI
    participant D as Deploy workflow (one at a time)
    participant R as Image registry
    participant H as Northflank
    participant J as Job ops migrate
    participant S as Smoke test
    M->>CI: push to main
    CI->>CI: check, guard, signals, e2e
    alt any job red
        CI-->>D: not started, nothing deployed
    else all green
        CI->>D: start with the commit SHA
        D->>D: build the image (dist/src only, no dev or tests, checked)
        D->>R: push the image tagged with the SHA
        D->>H: run job ops migrate on the new image
        H->>J: start, migration role
        J-->>H: pg-boss schema, queues and cron, audit months ahead, exit code
        alt migrate failed
            H-->>D: failed, the running version is untouched
            D-->>M: deploy failed, GitHub emails the owner
        else migrate succeeded
            D->>H: roll the API and the worker to the SHA
            H->>H: health checks, the startup identity check, SMTP verify
            D->>S: run against the public URL
            S->>S: health, the headers, a foreign Origin gets 403, a demo session reads, a forged X-Forwarded-For moves no bucket
            alt smoke failed
                D->>H: roll the API and the worker back to the previous SHA
                D-->>M: deploy failed and rolled back, GitHub emails the owner
            else smoke passed
                D-->>M: deployed
            end
        end
    end
    Note over J,H: Expand, then contract: each migration must work with the previous app version, so an app rollback is always safe
```

Trying the demo (source: [docs/diagrams/0016-demo-access-sequence.mmd](../diagrams/0016-demo-access-sequence.mmd)):

```mermaid
%% ADR 0016: trying the demo without signing up (the owner's decision D3 with its three guards, note N418). Planned for stop 6, not built.
sequenceDiagram
    autonumber
    participant V as Visitor
    participant W as Web app
    participant A as API
    participant DB as PostgreSQL
    participant WK as Worker (pg-boss cron)
    V->>W: Try as Owner, Admin, Member or Viewer
    W->>A: POST /auth/demo-session with the role
    alt the production setting does not enable the demo
        A-->>W: 404, the route is not registered
    else enabled
        A->>A: CSRF layer 1, the per-address rate limit
        A->>DB: find the demo user for that role, demo-flagged AND a member of the demo organization
        alt not found or not flagged
            A-->>W: one refusal, nothing created
        else found
            A->>DB: create a session (the same cookie and lifetimes as a login)
            A-->>W: Set-Cookie __Host-sid, the demo organization
        end
    end
    W-->>V: the demo organization, with "This demo resets every hour"
    V->>A: change password or log out everywhere
    A-->>V: refused for a demo user (tested), a plain log out still works
    Note over WK,DB: Every hour, a job bound to the demo organization<br/>restores its seeded projects, members and invitations.<br/>The audit log is append-only, so the resets stay in it<br/>(note N417 R6, decided in stop 6)
    Note over A,DB: Demo users have no password, so the login lockout and a password change cannot be used against them. Sign-up stays off behind its own setting (D4)
```

These five diagrams are this ADR's dated snapshot (CLAUDE.md rule 10); the living copies are the `.mmd` sources and the brief's "Going public decision notes (step l)".

## Sources (read on 2026-12-01)

[Northflank pricing](https://northflank.com/pricing) · [Neon free plan limits (updated 2026-11-03)](https://neon.com/faqs/free-plan-limits-and-quotas) · [Neon version support](https://neon.com/docs/postgresql/postgres-version-support) · [Supabase pricing](https://supabase.com/pricing) · [Fly.io pricing](https://fly.io/pricing/) · [Render free Postgres expiry](https://bex.co/blog/2026/09/23/render-free-postgres-30-day-expiry) · [Koyeb scale to zero](https://www.koyeb.com/docs/run-and-scale/scale-to-zero) · [Railway pricing 2026 (third party)](https://granite.so/blog/railway-pricing-2026-what-web-worker-postgres-costs) · [Oracle Always Free resources](https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm) · [InfoQ on the Oracle limits](https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/) · [Postmark and Resend free tiers (third party)](https://agentdeals.dev/postmark-vs-resend)

## How I'd explain this in an interview

"The demo runs on a free plan that gives me two always-on services, two jobs and a managed Postgres. The API container runs Caddy in front of Node: Caddy serves the React build and passes `/api` to the API with the prefix removed, so the browser sees one origin. That matters because my session cookie is a host-only `__Host-` cookie and my CSRF check accepts only same-origin requests; with separate `app.` and `api.` subdomains I would have had to weaken it. Every merge to main that passes CI builds an image, runs migrations as a separate, more privileged role, rolls out the API and the worker, and runs a smoke test against the live site; a failed smoke test rolls the app back, never the schema. At start-up the API refuses to run if it is connected as anything but its own least-privileged role. The demo lets you sign in as any of the four roles without a password, but only for flagged demo users in the demo organization; those users cannot change a password or log everyone out, and the organization resets every hour. What I gave up: a free plan can change its terms, so I checked its limits before depending on it and kept a paid fallback ready."

**Περίληψη (Greek summary):** Το demo ανεβαίνει δωρεάν στο Northflank, με ένα origin: ο Caddy μέσα στο container του API σερβίρει την εφαρμογή και περνά το `/api` στο API, ώστε το cookie και ο έλεγχος CSRF να μείνουν όπως είναι. Κάθε merge στο main που περνά το CI κάνει migrate και μετά deploy, με smoke test και rollback της εφαρμογής (ποτέ του σχήματος). Το demo δίνει σύνδεση χωρίς κωδικό μόνο σε demo χρήστες του demo οργανισμού, το sign-up μένει κλειστό, και το κόστος είναι η εξάρτηση από ένα δωρεάν πλάνο, που ελέγχεται στο stop 1 με το Railway ως εναλλακτική.

## Amendments

### 2026-12-04: Render free, Neon free and GitHub Actions replace Northflank (D1 revised), and a landing page (D8)

**Status of this amendment:** accepted by the owner on 2026-12-04, with the four choices answered: O1 A, O2 A, O3 B, O4 A (brief, note N427); the diagrams show the chosen options. No resource exists on any host. A Northflank account does exist: the owner signed up and added a card before this decision, and created no resource on it; the owner removes the card and logs the Northflank CLI out (N427). A first draft of this line said that no account existed; that was wrong.

- **What it revises:** D1 (Northflank Sandbox behind the stop 1 gate, Railway as the fallback); D3's guard (3), "the demo resets every hour"; the topology, the deploy sequence and the hosting decision as drawn above; the database described as "private"; the required test "the worker's SMTP check at start". **Unchanged:** D2 (a custom domain, still needed to send email from our own domain), D4 (sign-up off), D6 (one origin, Caddy in the container), D7 (the history scan before the repository goes public), and every other required test.
- **Why it was revisited:** the owner's decision of 2026-12-04 (brief, note N425). The record holds one fact that bears on it: the Options table above says Northflank's Sandbox needs a payment method, and the new stack is chosen so that none is needed (checked at sign-up, see below). The owner's full reasoning is not written in the record, so this sentence is a pointer, not the owner's words.

Everyday analogy: the shop no longer rents a building that is always open. It now uses a free pop-up stand that folds itself away when nobody has passed for a quarter of an hour, and unfolds when the next visitor knocks, which takes about a minute. A poster on the street (the landing page) tells people what the shop is and starts unfolding the stand as soon as someone stops to read it. The jobs that must happen at fixed times (the stock-taking) no longer rely on someone being inside the stand: an outside service (GitHub Actions) comes round on a timetable with its own key.

**The decision (the owner, 2026-12-04):**

1. **Hosts:** Render free (one web service) for the app, Neon free for PostgreSQL, through Neon's **direct** endpoint (no pooler), and GitHub Actions for CI, the deploy and **every schedule**.
2. **Schedules out of the container:** `ops migrate` (before each deploy) and `ops audit-partitions` (on a schedule) run in Actions, with the migration URL as an Actions secret; the migration URL is never in the app container. The demo reset runs on wake. `auth.cleanup` moves to wake or Actions (O2).
3. **No uptime monitor.** A `robots.txt` on the app that disallows crawlers.
4. **Email** through a provider's HTTP API, behind the existing mail interface (`Mailer` in `packages/core/src/mail/message.ts`; checked: it exists and its contract names no SMTP command, only a doc comment on `responseCode`).
5. **D8, a landing page** on a free static host, as the link on the owner's CV: what the project is, screenshots or a short video, the key design points, links to the repository and the ADRs, and a "Try the live demo" button; the page starts waking the app on load and shows progress until it answers.
6. **The card gate:** before anything depends on Render, confirm at sign-up that Render needs no card for a free web service; if it does, stop and tell the owner.

**What each reason for the 2026-12-01 rejection becomes:**

| Rejected on 2026-12-01 because | Now |
|---|---|
| Render: free web services sleep after 15 minutes | Accepted by the owner. The landing page wakes the app before the visitor clicks; nothing scheduled depends on the app being awake |
| Render: no free background worker | The worker lives in the web service's container, under a supervisor (O1 A) |
| Render: the free database is deleted after 30 days | Not used: the database is Neon |
| Neon: 100 compute-hours a month, scale-to-zero cannot be disabled, a polling worker keeps it awake | The worker sleeps with the app, so Neon sleeps too. The risk moves: anything that keeps the app awake (a bot, a monitor) spends Neon's hours. That is why there is no uptime monitor, and why stop 1 caps Neon's compute at its smallest size |

**Rule 16 findings on this decision** (brief, note N424, in full): (F1) the decision overrides D1's written rejections of Render and Neon, which is the owner's to do; this amendment is the record of it. (F2) ADR 0005 assumes a long-lived worker and note N229 has every worker run pg-boss's cron; on Render free the worker exists only while the app is awake, so jobs and crons run only then (O1, O2). (F3) "The demo reset runs on wake" contradicts D3's guard (3) as approved (N418): under steady traffic the app never sleeps, so a visitor's damage would last until 15 quiet minutes, not an hour; O3 restores the hour. (F4) The database is no longer private: Neon's endpoint is reachable from the internet and Neon's free plan is not known to offer an IP allow list (checked in stop 1), so TLS (`sslmode=verify-full`) and long random passwords are the barrier, and the migration URL sits in a GitHub environment limited to `main`. (F5) The worker's start check (exit 69) and the landing row "a wrong SMTP login (535) is a permanent failure" are written for SMTP; both are restated for an HTTP API (an authentication refusal at the start check). (F6) GitHub disables scheduled workflows in a public repository after 60 days without activity, so `ops audit-partitions` could stop silently once the repository is public: the Healthchecks.io dead-man ping stays (it is not an uptime monitor and does not wake the app), and the partitions are made six months ahead (`packages/db/src/audit-maintenance.ts`), so a missed run has months of slack. (F7) With the worker in the web container, a worker exit (69 at start, or a crash) takes the site down with it, and two Node processes, Caddy and argon2 share one small free instance; memory and one login's time are measured in stop 4. (F8) The landing page's wake request is cross-origin; `GET /health` is public and CSRF layer 1 skips GET (`apps/api/src/auth/guards.ts`), so a `no-cors` request needs no API change and no CORS header. (F9) The landing page links to the repository and its ADRs, which work only once the repository is public (D7), so it comes after the history scan. (F10) No fallback is named for Render or Neon; a failed check other than the card stops work and brings the owner options. (F11) The free plans' limits quoted here were not re-read on the web for this amendment (only those of 2026-12-01 in Sources above); every number the plan depends on is a check of stop 1.

**The choices put to the owner** (rule 2), as they were presented; the answers follow the list:

- **O1, where the worker runs on a free web service.** **A.** In the same container as Caddy and the API, as a third process under a small supervisor that stops the container when any child exits (D6 already puts two processes in it). **B.** Inside the API's Node process, started by a setting: one process and less memory, but it joins two lifecycles that ADR 0005 and `packages/core` keep apart, and it changes code. **C.** No worker on Render: Actions drains the queue on a schedule; emails (invitations, resets) would wait minutes to hours. **Recommendation: A. Strongest argument against:** a process supervisor in a container is what "one process per container" warns about; a half-dead container (the API up, the worker gone) is possible unless the supervisor really exits on any child's exit, which stop 3 must prove.
- **O2, `auth.cleanup`.** **A.** Keep its pg-boss cron (every 10 minutes, note N229): it fires within 10 minutes of each wake and every 10 minutes while awake, with no code change and no new secret. **B.** An Actions schedule: it would need either the runtime URL in Actions as a second secret, or the cleanup run as the migration role, which owns the tables (`packages/db/grants-manifest.txt`) and so could do it, but which the brief's "Database roles" keeps for `ops migrate` and `ops audit-partitions` only; and it wakes Neon for rows nobody can use while the app sleeps. **Recommendation: A. Strongest argument against:** if the app is never woken, expired sessions stay in the table; they are refused anyway, so the cost is storage only.
- **O3, the demo reset.** **A.** On wake only, as the owner wrote. **B.** On wake, and also hourly while awake (a pg-boss cron), which keeps D3's guard (3) and its sentence on the screen. **Recommendation: B. Strongest argument against:** an hourly reset can land in the middle of a visitor's session (already accepted in D3), and every reset adds audit events to the append-only log (N417 R6), more of them on a busy day.
- **O4, the landing page's host.** **A.** GitHub Pages from this repository, deployed by Actions, after the repository is public (free Pages on a private repository is not available on a free account; checked in stop 9b). **B.** Cloudflare Pages or Netlify: works while the repository is private, but adds a vendor and an account. **Recommendation: A**, on the custom domain (D2) so the URL does not name a vendor. **Strongest argument against:** the landing page cannot go live before the repository is public.

**The owner's answers (2026-12-04, brief, note N427):**

- **O1 = A:** the worker runs in the web container, under a supervisor that stops the container when a process exits. The owner wrote "either process"; the container holds three (Caddy, the API, the worker), and O1 A as presented says "any child", so the supervisor and its test cover all three.
- **O2 = A:** `auth.cleanup` keeps its pg-boss cron.
- **O3 = B:** the demo resets on wake and hourly while awake, which keeps D3's guard (3) as approved (N418) and resolves F3.
- **O4 = A:** GitHub Pages from this repository, on the custom domain, after the repository is public.
- **F4, the database's barrier:** TLS with certificate verification (`sslmode=verify-full`), long random passwords, and an IP allow list if Neon's free plan offers one (a stop 1 check). Two limits, recorded and not acted on: from memory and not re-read, Neon has offered its IP allow list on paid plans only, so the check may find none; and even where one exists, the deploy and the partition workflow run on GitHub-hosted runners whose addresses come from large, changing ranges, and Render's outbound addresses are shared by its customers in a region, so a list that admits them also admits many others. TLS and the passwords stay the real barrier.

**Required tests, changed** (the others above are unchanged): the worker's mail check at start: a wrong API key exits 69 and takes no job (replaces the SMTP check); `robots.txt` disallows every path and the app's responses carry `X-Robots-Tag: noindex`; with O1 A, killing any of the container's three processes (Caddy, the API, the worker) stops the container, and SIGTERM to the container drains both Node processes within `SHUTDOWN_TIMEOUT_MS`; the demo reset runs when the worker starts and on its hourly cron, and touches only the demo organization (O3 B); in production, a database URL without `sslmode=verify-full` is refused at start (F4); the deploy workflow runs `ops migrate` only on `main` and no pull-request workflow can read the environment secret (shown with a pull request from a branch); `ops audit-partitions` in Actions: a held read makes the run fail and the dead-man alarm reaches the owner (a documented dry run).

**The revised stops** are in the brief (note N426): the card and the other host checks first, email before the first deploy (the worker cannot start without a working mailer, and with O1 A the site cannot start without the worker), and the landing page after the history scan.

**Diagrams** of this amendment, a dated snapshot (CLAUDE.md rule 10); the living copies are the `.mmd` sources and the brief. The earlier diagrams above are not edited.

The deployment as revised (source: [docs/diagrams/0016-deployment-topology.mmd](../diagrams/0016-deployment-topology.mmd)):

```mermaid
%% ADR 0016, amended 2026-12-04 (D1 revised, D8, notes N425 and N427): the deployment on Render free, Neon free and GitHub Actions, as planned. Not built yet.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's 2026-12-04 amendment.
%% The 2026-12-01 version (Northflank) stays only in ADR 0016's Diagram section. The owner's answers (N427): O1 A, O2 A, O3 B, O4 A.
flowchart LR
    visitor["Visitor, from the CV link"]
    subgraph PAGES["GitHub Pages from this repository, on the custom domain, once the repository is public (O4 A)"]
        landing["Landing page (D8)<br/>what the project is, screenshots or a video,<br/>the key design points, links to the repository and ADRs,<br/>Try the live demo: starts waking the app on load"]
    end
    subgraph RENDER["Render free web service: one instance, sleeps after 15 min without requests"]
        direction TB
        ingress["Render ingress<br/>TLS, X-Forwarded-For (hop count measured, never assumed)"]
        subgraph C["One container, one image: a supervisor stops it when any process exits (O1 A)"]
            direction TB
            caddy["Caddy<br/>serves apps/web/dist, CSP, HSTS, Referrer-Policy<br/>robots.txt disallows every crawler<br/>strips /api (N34)"]
            api["Node: apps/api<br/>runtime role only, exit 78 otherwise"]
            worker["Node: apps/worker (O1 A)<br/>runtime role, pg-boss polls only while awake<br/>the demo reset on wake and hourly while awake (D3, O3 B)<br/>auth.cleanup on its pg-boss cron, every 10 min while awake (O2 A)<br/>the mail API key checked at start"]
            caddy -->|"/api/* as /*"| api
        end
        ingress --> caddy
    end
    subgraph NEON["Neon free project, direct endpoint, no pooler"]
        db[("PostgreSQL 17 or 18 (N10)<br/>scales to zero when idle<br/>reachable from the internet: TLS with verify-full,<br/>long random passwords, an IP allow list<br/>only if the free plan offers one (N427)")]
    end
    subgraph GHA["GitHub Actions: every schedule lives here"]
        ci["CI on main"]
        deploy["Deploy workflow<br/>ops migrate, then the Render deploy,<br/>the smoke test, the rollback"]
        partitions["Scheduled workflow<br/>ops audit-partitions, exit 1 is an alarm"]
        secret[["Environment secret, main only:<br/>the migration URL, never in the container"]]
    end
    visitor --> landing
    landing -->|"GET /api/health, no-cors, polled until it answers"| ingress
    api --> db
    worker --> db
    ci --> deploy
    secret -.-> deploy
    secret -.-> partitions
    deploy -->|"migration role"| db
    partitions -->|"migration role"| db
    deploy -->|"image by commit SHA, Render API"| ingress
    worker -->|"HTTPS API behind the Mailer interface"| mail["Email provider<br/>our domain: SPF, DKIM, DMARC (D2)"]
    partitions -.->|"ping on success"| hc["Healthchecks.io<br/>no ping in 26 h: email"]
    hc -.-> owner["The owner"]
    operator["Operator machine<br/>ADMIN and ERASURE URLs,<br/>never on Render or in Actions"] -.->|"direct endpoint, TLS"| db
```

The landing page wakes the demo (source: [docs/diagrams/0016-landing-wake-sequence.mmd](../diagrams/0016-landing-wake-sequence.mmd)):

```mermaid
%% ADR 0016, amended 2026-12-04 (D8, notes N425 and N427): the landing page wakes the sleeping demo. Planned for stop 9b, not built.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's 2026-12-04 amendment.
sequenceDiagram
    autonumber
    participant V as Visitor
    participant L as Landing page (GitHub Pages, O4 A)
    participant R as Render ingress
    participant C as Container (Caddy, API, worker)
    participant N as Neon
    V->>L: opens the link from the CV
    L-->>V: the page, with "Waking the live demo" and a progress bar
    loop every few seconds, until an answer or a time limit
        L->>R: GET app origin /api/health, mode no-cors, no cookies
        alt the service is asleep
            R->>C: start the instance (the cold start, measured in stop 4)
            C->>N: the startup identity check wakes the database
            N-->>C: connected as the runtime role
            Note over C: the worker starts: the demo reset (D3, O3 B), then hourly while awake, and auth.cleanup's cron within 10 min (O2 A)
        end
        R-->>L: an opaque answer (status unreadable) or a network error
    end
    L-->>V: "Try the live demo" enabled
    V->>R: the button opens the app on its own origin
    Note over L,R: No API change: GET /health is public and CSRF layer 1 skips GET (apps/api/src/auth/guards.ts), so no CORS header is added. An opaque answer proves only that something answered. Stop 4 measures whether Render answers before the app is up
    Note over L,V: Past the time limit the page says the demo is still starting and offers the link anyway
```

**How I'd explain this in an interview:** "The demo costs nothing and needs no card: one Render free web service runs a single container with Caddy, the API and the worker, and the database is Neon's free Postgres. Both sleep when nobody is using them, so the link on my CV goes to a static landing page that explains the project and starts waking the app the moment it loads. Nothing that has to happen on time depends on the app being awake: migrations run from GitHub Actions before each deploy, and the audit log's partition maintenance runs there on a schedule, both with the migration role's URL as an Actions secret that the running app never holds. A dead-man ping tells me if that schedule stops, because GitHub disables schedules in quiet public repositories. The cost of free: a cold start of up to a minute, a database reachable from the internet behind TLS and passwords, and one small instance shared by everything."

**Περίληψη (Greek summary):** Το Northflank αντικαθίσταται από Render free (ένα container με Caddy, API και worker), Neon free (direct endpoint) και GitHub Actions για CI, deploy και κάθε προγραμματισμένη εργασία, με το migration URL μόνο ως secret στο Actions. Η εφαρμογή κοιμάται όταν δεν χρησιμοποιείται, γι' αυτό ένα στατικό landing page (ο σύνδεσμος του CV) την ξυπνά μόλις φορτώσει. Δεν υπάρχει uptime monitor, το `robots.txt` απαγορεύει τους crawlers και το email πάει μέσω HTTP API πίσω από το υπάρχον `Mailer`. Ο owner επέλεξε O1 A (ο worker στο ίδιο container, με supervisor που το σταματά όταν πέσει οποιαδήποτε διεργασία), O2 A, O3 B (reset στο ξύπνημα και κάθε ώρα) και O4 A (GitHub Pages), και για τη βάση TLS με έλεγχο πιστοποιητικού, μεγάλους τυχαίους κωδικούς και IP allow list αν το δωρεάν πλάνο το προσφέρει. Υπάρχει λογαριασμός στο Northflank με κάρτα, χωρίς κανένα resource· ο owner αφαιρεί την κάρτα. Πριν εξαρτηθεί οτιδήποτε από το Render, ελέγχεται ότι δεν ζητά κάρτα.

### 2026-12-07: stop 1 passed; D7 moved before the first deploy, and the image is a public GHCR package

**Status of this amendment:** the owner's decisions of 2026-12-07 (brief, note N429), after stop 1's checks (N430 to N432). Accepted by the owner when this record is approved. Nothing is deployed; the only resource left on any host is the Neon project `saas-platform` (Frankfurt), with the three roles and the migrated schema.

- **What it revises:** D7's timing ("the history scan stop before the close-out"); the registry, which the 2026-12-04 deploy diagram left unstated; the landing row "A real secret scanner in CI", which moves from the hardening step to stop 9. **Unchanged:** D1 as amended on 2026-12-04 (stop 1 found no reason to revisit it), D2, D3, D4, D6, D8 and O1 to O4.
- **Why it was revisited:** a private GHCR image needs Render to hold a classic GitHub token with `read:packages` (Render's docs name no fine-grained token), and that scope reads every package of the account, not only this one. A public image needs no token. A public image publishes the built code, so the owner chose to publish it together with the repository, after the history scan, rather than five stops earlier.

Everyday analogy: the shop's front window (the image) and its back office records (the repository's history) now open to the street on the same day, after an inspector has gone through every old drawer. Once the doors are open, a guard checks every new parcel on its way in (the scanner on every pull request), because from then on nothing arrives unseen.

**The decision (the owner, 2026-12-07):**

1. **Stop 9 runs before stop 4.** The order is 0, 0b, 1, 2, 3, 7, 9, 4, 5, 6, 8, 9b, 10. The owner flips the visibility after stop 9; the repository and the image's GHCR package go public together.
2. **The image is a public GHCR package**; Render pulls it with no credential. Stop 4's image test proves the image holds no secret; every secret comes from the environment. Before the package is made public, stop 4 re-reads whether a public package can be made private again and whether a public package version can be deleted.
3. **A secret scanner on every pull request, in stop 9 (option A):** the same tool as the history scan, pinned by digest, with R8's fake test passwords allow-listed first. Which tool is an architecture choice of stop 9, with options (rule 2) and the ADR the landing row asks for.
4. **Restores:** Neon free keeps 6 hours of history and no scheduled backups; the owner accepts this for a seeded demo, and stop 8's checks are written against it.
5. **The rollback deploys the previous image by digest** through `imageUrl`, not through Render's rollback endpoint (stop 1 showed the endpoint leaves the service's stored image on the newer digest).

**The options put to the owner** (rule 2) on the consequence of going public before the first deploy, when every later commit is public as soon as it is pushed: **A**, bring the CI secret scanner forward into stop 9 (chosen); **B**, re-run the pinned scan by hand before each push; **C**, accept the gap until the hardening step. **Recommendation: A. Strongest argument against:** stop 9 grows by a `.github/` change, and the 27 fake passwords of R8 must be allow-listed before the scanner can pass.

**Stop 1's results, in short** (the evidence is in the brief, N430 to N432): Render needs no card for a free web service (a test service deployed with no card, in a new workspace whose plan is Hobby with no payment method); a free service from a pinned public image was deployed, re-deployed with another digest by `imageUrl` and rolled back through the API, its plan read as `free`, then deleted, and the temporary API key was revoked (401 afterwards). Neon free runs PostgreSQL 18.7; its owner role has `CREATEROLE`; `ops bootstrap` and `ops migrate` ran from the operator machine over `sslmode=verify-full` (proven both ways), and the grants manifest (69 lines) and the expected catalog matched with no difference. GitHub Free gives about 2,000 Linux minutes a month to the private repository, about 117 used this cycle. Healthchecks.io's free plan has 20 checks. **Corrections to this ADR's 2026-12-04 amendment** (which is not edited): Neon's limit is 100 **CU**-hours a month per project, about 400 hours awake at 0.25 CU, not "100 compute-hours"; Neon free has no IP allow list (a Scale-plan feature), as N427 (a) expected; Neon free also caps egress at 5 GB a month, and Render's Hobby workspace includes 5 GB of bandwidth: without a card, going over either suspends the service until the next month.

**Required tests, added:** the image holds no secret (stop 4, a scan of the image's files and environment); the deploy names the image by digest and the rollback deploys the previous digest (stop 5); the CI scanner fails on a planted value and passes on the allow-listed fake passwords (stop 9, a mutation).

The order of the stops (source: [docs/diagrams/0016-stop-order.mmd](../diagrams/0016-stop-order.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, amended 2026-12-07 (notes N429 and N430): the order of the going-public stops after stop 1, and why the history scan now comes before the first deploy.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's 2026-12-07 amendment.
flowchart TD
    s1["Stop 1: the gate, passed 2026-12-07<br/>Render with no card, a deploy and a rollback by API,<br/>Neon bootstrap and migrate with zero differences,<br/>GitHub Actions minutes, Healthchecks.io limits"]
    s2["Stop 2: the production prerequisites in code"]
    s3["Stop 3: the image, Caddy, the worker under a supervisor"]
    s7["Stop 7: email, before the first deploy"]
    s9["Stop 9, moved before stop 4 (the owner, N429):<br/>the whole history scanned for secrets and personal data,<br/>and a secret scanner on every pull request, R8's fake passwords allow-listed first"]
    flip{"The owner flips the visibility"}
    pub["The repository and the image's GHCR package go public together<br/>CI minutes become free; every later commit is public when pushed,<br/>which is why the CI scanner comes first"]
    s4["Stop 4: the first deploy, from the public image by digest<br/>the image test proves it holds no secret"]
    rest["Stops 5, 6, 8, then 9b (the landing page) and 10"]
    s1 --> s2 --> s3 --> s7 --> s9 --> flip
    flip -->|"after every finding has a verdict"| pub --> s4 --> rest
    flip -->|"a finding not cleared"| stop["Stop and bring the owner options;<br/>nothing goes public"]
```

**Sources of this amendment** (read on 2026-12-04 and 2026-12-07): render.com/docs/free, render.com/pricing, render.com/docs/deploying-an-image, render.com/docs/custom-domains, render.com/docs/rollbacks, render.com/docs/api, render.com/docs/api-keys, api-docs.render.com (create deploy, rollback deploy, retrieve service); neon.com/pricing, neon.com/docs/introduction/plans, …/ip-allow, …/connect/connect-securely, …/connect/connection-pooling, …/manage/roles, …/introduction/scale-to-zero, …/introduction/branch-restore, …/postgresql/postgres-version-policy, …/manage/regions; docs.github.com (GitHub Actions billing; disabling and enabling a workflow; events that trigger workflows, `schedule`); healthchecks.io/pricing, healthchecks.io/docs, healthchecks.io/faq.

**How I'd explain this in an interview:** "Before anything depended on the free hosts, I ran a gate: no card on Render, a deploy and a rollback through its API with a throwaway service, and on Neon the same bootstrap and migrations as CI, then a comparison of every grant and every catalog object with the files the tests use. Zero differences. Two findings changed the plan: Render's rollback endpoint leaves the service pointing at the newer image, so we roll back by deploying the previous digest; and a private registry would need an account-wide GitHub token, so the image is public, which made me move the history scan before the first deploy and add a secret scanner to every pull request."

**Περίληψη:** Το stop 1 πέρασε: Render χωρίς κάρτα, deploy και rollback μέσω API, Neon με PostgreSQL 18.7, bootstrap και migrate χωρίς καμία διαφορά από το grants manifest και το catalog. Το image γίνεται public πακέτο στο GHCR, για να μη χρειάζεται το Render token με πρόσβαση σε όλα τα πακέτα του λογαριασμού. Γι' αυτό το history scan (stop 9) μπαίνει πριν από το πρώτο deploy, και repository και image γίνονται public μαζί. Από εκεί και πέρα κάθε pull request περνά από secret scanner. Τα rollbacks γίνονται με deploy του προηγούμενου digest. Το restore window των 6 ωρών γίνεται δεκτό για το demo.

### 2026-12-07: stop 2, the production prerequisites in code

**Status of this amendment:** built on `feat/going-public` (brief, notes N434 and N435); the owner's answers of 2026-12-07 are recorded below. Accepted by the owner when this record is approved. Nothing is deployed.

- **What it records:** the owner's answers to the three questions the record left open for stop 2 (Q1 to Q3), the hop count rule, and the audit gate's exception rule. **Unchanged:** D1 to D8 and O1 to O4; D4's "sign-up off behind a production setting" is built as decided.
- **Why it was needed:** the landing rows of stop 2 allowed two places for the timeouts and said nothing about how the web client learns the sign-up setting, or about `ops` and `sslmode`.

Everyday analogy: a night watchman who checks his own badge before he unlocks the shop. If the badge says "manager" or "owner" instead of "night watchman", he does not open, because with that badge every inner door would open for him too. The shop's doors also close by themselves when someone leaves one ajar for half a minute.

**The decisions (the owner, 2026-12-07):**

1. **Q1 = A: the timeouts are role settings, set by `ops bootstrap`.** `ALTER ROLE saas_runtime SET statement_timeout = '15s'` and `idle_in_transaction_session_timeout = '30s'`, applied on every run; the startup identity check reads the session's effective values and refuses to start (78) when either is 0. **Options:** A, `ALTER ROLE ... SET` in `ops bootstrap` (chosen: it covers the app pool, the job sender, pg-boss and any later pool); B, pool options in the three places that open a pool (code only, but a new pool can forget them). A migration cannot set them: `saas_migration` has no `CREATEROLE`. **Strongest argument against A:** the bootstrap must be re-run on Neon before stop 4, and that step can be forgotten; the startup check turns a forgotten run into a refusal to start, not a silent gap. The values were fixed after checking that no transaction holds a connection while hashing a password.
2. **Q2 = A: `GET /auth/options`, failing closed.** A public route answers `{"signUp": <boolean>}` from `SIGNUP_ENABLED`; the web client shows the sign-up link only on an answer of exactly `true`, and treats an error, a network failure or another shape as off. **Options:** A, the route (chosen: one source of truth, and the image does not depend on the setting); B, a value fixed when the web app is built (no route, but the API and the web can disagree: a link to a 404, or a working route with no link); C, a file Caddy serves, written at container start (stop 3's work). **Strongest argument against A:** one more public route (ADR 0011's amendment of 2026-12-07), and the login page waits for the answer before it can show the link.
3. **Q3: `ops` and `sslmode`, deferred to stop 4.** `ops` has no `NODE_ENV`, so "in production" means nothing to it; its URLs are checked when its Actions secret is made. **Strongest argument against:** `ops migrate`, the most powerful connection, stays unchecked until then; today only the owner runs it, over `verify-full` (N431).
4. **`TRUSTED_PROXY_HOPS`:** required in production and at least 1 (Caddy stands in front of the API, D6). Render's own load balancer most likely sits in front of Caddy, so the real count may be 2: it is measured on the real service in stop 4, with a test that a forged `X-Forwarded-For` does not change the rate-limit key (a landing row).
5. **The audit gate's exception rule:** `pnpm audit --prod` in the `check` job fails on any advisory of a production dependency and on a registry error. An accepted advisory is an entry in `auditConfig.ignoreGhsas` of `pnpm-workspace.yaml`, admitted by a test only when a decision note of the brief holds `Audit exception <id>` followed by `revisit when`. **The first run found two high advisories in react-router 8.4.0 (GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj); they were fixed by upgrading to 8.5.2, not excepted.**

**Built, with its tests** (the evidence is in the brief, N435):

- the startup identity check of the API and the worker: exit 78 with the migration role's URL, with a superuser's, and with either timeout at 0; exit 69 with no database; CONTROL: the runtime role starts; each run is the compiled program, as a supervisor starts it;
- the timeouts: a 16 s statement is cancelled at 15 s, a transaction idle for 30 s is ended and its client destroyed, and the next transaction works on a pool of one;
- `sslmode=verify-full` exactly once in production, for the API and the worker;
- `TRUSTED_PROXY_HOPS` and `SIGNUP_ENABLED` required in production;
- sign-up off: the route is not registered (the generic 404) and the web client shows no link; on: as before;
- the audit gate, with a negative control on a fixture and the bypasses found there refused by the workflow and policy tests.

The startup identity check (source: [docs/diagrams/0016-startup-identity-sequence.mmd](../diagrams/0016-startup-identity-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0016, amended 2026-12-07 (going-public stop 2, notes N434 and N435): the startup identity check of the API and the worker, and the two timeouts ops bootstrap puts on the runtime role.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 2".
    autonumber
    participant O as Operator (ops bootstrap)
    participant P as Process (apps/api or apps/worker, main.ts)
    participant E as loadEnv (Zod)
    participant G as runtimeIdentityExitCode (@saas/core)
    participant D as checkRuntimeIdentity (@saas/db)
    participant PG as PostgreSQL

    O->>PG: ALTER ROLE saas_runtime SET statement_timeout = '15s', idle_in_transaction_session_timeout = '30s'
    Note over O,PG: role-wide, re-applied on every run (a hand change is put back), the migration role gets neither
    P->>E: read the environment
    alt production, and RUNTIME_DATABASE_URL lacks exactly one sslmode=verify-full
        E-->>P: EnvError naming the variable and the rule, never the URL
        P->>P: exit 78
    else valid
        E-->>P: env (the API also needs TRUSTED_PROXY_HOPS >= 1 and SIGNUP_ENABLED in production)
    end
    P->>G: before warmUp (API) or jobWorker.start() (worker)
    G->>D: check(database)
    D->>PG: SELECT current_user, rolsuper, and the session's effective statement_timeout and idle_in_transaction_session_timeout
    alt the database cannot be reached
        PG-->>D: connection error
        D-->>G: throws (the client is destroyed, not returned to the pool)
        G->>P: log "<service> failed to start" (error class and code only)
        P->>P: exit 69, restartable
    else a user other than saas_runtime, a superuser, or a timeout of 0
        PG-->>D: the row
        D-->>G: problems, each a fixed sentence
        G->>P: log RUNTIME_DATABASE_URL and the problems, never the URL
        P->>P: close the database, exit 78, do not restart
    else saas_runtime, not a superuser, both timeouts set
        PG-->>D: the row
        D-->>G: no problem
        G-->>P: undefined
        P->>P: the API warms up and listens, the worker starts its queues
    end
    Note over P,PG: later, a statement past 15 s is cancelled (57014), a transaction idle for 30 s is ended by the server, and runInTransaction destroys that client
```

Public sign-up behind `SIGNUP_ENABLED` (source: [docs/diagrams/0016-sign-up-option-sequence.mmd](../diagrams/0016-sign-up-option-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0016 D4, built in going-public stop 2 (2026-12-07, notes N434 and N435; the owner's Q2 = A): public sign-up behind SIGNUP_ENABLED, and how the web client learns it.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 2".
    autonumber
    participant B as Browser (apps/web)
    participant API as API (Fastify)

    Note over API: at start: SIGNUP_ENABLED is required in production (true or false), outside production it defaults to true
    alt SIGNUP_ENABLED=false
        Note over API: POST /auth/sign-up is NOT registered, POST /invitations/register still is
    else SIGNUP_ENABLED=true
        Note over API: POST /auth/sign-up is registered, with its limits as before
    end
    B->>API: GET /auth/options (public, no session, no database)
    alt the answer is exactly {"signUp": true}
        API-->>B: 200 {"signUp": true}
        B->>B: show "Create an account" on /login and /verify, /sign-up renders the form
        B->>API: POST /auth/sign-up {name, email}
        API-->>B: 202, as before
    else {"signUp": false}, an error, a network failure, or any other shape
        API-->>B: 200 {"signUp": false}, or nothing usable
        B->>B: fail closed: no link, /sign-up shows the page-not-found screen (while waiting: Loading, no link)
        B->>API: POST /auth/sign-up (a hand-made request)
        API-->>B: 404, the same body as any unknown path
    end
```

The audit gate (source: [docs/diagrams/0016-audit-gate-flowchart.mmd](../diagrams/0016-audit-gate-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, amended 2026-12-07 (going-public stop 2, note N435): the CI gate pnpm audit --prod and its one exception route.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 2".
    install["check job: pnpm install --frozen-lockfile"] --> audit["pnpm audit --prod<br/>exactly this command: no level, no --ignore, no config variable<br/>(tools/test/ci-workflow.test.ts)"]
    audit --> reached{"Did the registry answer?"}
    reached -->|"no"| red1["The job fails<br/>(no --ignore-registry-errors)"]
    reached -->|"yes"| any{"Any advisory on a production dependency,<br/>of any severity?"}
    any -->|"no"| lint["pnpm lint, typecheck, build, test"]
    any -->|"yes"| listed{"Is its GHSA id in auditConfig.ignoreGhsas<br/>of pnpm-workspace.yaml?"}
    listed -->|"no"| red2["The job fails: upgrade the package<br/>(the first run: react-router 8.4.0, two advisories, fixed by 8.5.2)"]
    listed -->|"yes"| note{"Does a decision note of the brief hold<br/>'Audit exception' and that id, then 'revisit when'?<br/>(tools/test/pnpm-policy.test.ts)"}
    note -->|"no"| red3["The test suite fails, in the same job"]
    note -->|"yes"| lint
    dev["Development-only advisories"] -.->|"outside --prod by design"| risk["Recorded as accepted risks with a revisit condition (N52, N435)"]
```

This stop also updated the living sources `0013-api-startup.mmd`, `0013-auth-flows-sequence.mmd`, `0013-web-client-flow.mmd`, `jobs-worker-lifecycle.mmd`, `core-process-lifecycle.mmd`, `ci-pipeline.mmd` and `0011-route-classes.mmd`; their current copies are in the brief (and the last also in ADR 0011's amendment of 2026-12-07).

**How I'd explain this in an interview:** "Before the first deploy, each process asks the database who it is. If it is not the runtime role, or it is a superuser, or its session has no timeouts, it refuses to start with a 'do not restart' exit code, because every isolation guarantee rests on that role's grants and a superuser passes them all. The timeouts are role settings, so every pool gets them, and the check is what makes a forgotten re-run visible. Sign-up is a setting the API owns; the client asks for it and fails closed. CI now fails on any advisory of a production dependency; its first run found two in our router, and we upgraded instead of writing an exception."

**Περίληψη:** Στο stop 2 το API και ο worker ελέγχουν στην εκκίνηση τον χρήστη της βάσης: αν δεν είναι ο runtime ρόλος, αν είναι superuser ή αν λείπουν τα timeouts, δεν ξεκινούν (78). Τα timeouts είναι ρυθμίσεις του ρόλου και τα βάζει το `ops bootstrap`, που πρέπει να ξανατρέξει στη Neon πριν από το stop 4. Το web μαθαίνει από το `GET /auth/options` αν η εγγραφή είναι ανοιχτή και, αν η κλήση αποτύχει, κρύβει το link. Ο έλεγχος του `sslmode` στο `ops` μεταφέρεται στο stop 4. Το CI αποτυγχάνει σε κάθε advisory production εξάρτησης, και μια εξαίρεση χρειάζεται decision note. Η πρώτη εκτέλεση βρήκε δύο στο react-router, που διορθώθηκαν με αναβάθμιση.


### 2026-12-07: stop 3, the image, Caddy and the supervisor

**Status of this amendment:** built on `feat/going-public` (brief, notes N437 and N438); the owner's answers Q1 and Q2 of 2026-12-07 are recorded below. Accepted by the owner when this record is approved. Nothing is deployed and nothing is pushed to a registry.

- **What it records:** how O1 A ("a small supervisor that stops the container when any child exits") is built (Q1), and how the image is run locally with the production settings while `sslmode=verify-full` stays required (Q2). **Unchanged:** D1 to D8, O1 to O4, and the decisions of the two amendments above. **Not in this stop, as the record places them:** the test that the image holds no secret (stop 4), the image deployed by its own digest (stops 4 and 5), the memory measured on the instance (stop 4; the local reading below is information only).
- **Why it was needed:** O1 A names a supervisor but not which one, and the record says nothing about how the production refusal of a URL without `verify-full` meets a local database with no TLS.

Everyday analogy: one shop, three staff (the doorman Caddy, the clerk API, the stock-room worker), and a shift manager (the supervisor) whose only rule is "if any one of us goes home, we all close the shop", so the street never sees a shop with its door open and nobody at the counter. When the landlord says "closing time" (SIGTERM), the manager tells all three at once; the doorman lets no new customer in but serves the ones inside, the clerk finishes the sale in hand, the stock-room worker puts down the box after the current one. For the rehearsal at home (the local run), the shop uses a practice lock and a practice key cut for that day only (the run's CA), so the door is really locked and really opened, never left on the latch.

**The decisions (the owner, 2026-12-07):**

1. **Q1 = A: tini as PID 1, and a bash supervisor** (`deploy/supervisor.sh`). It starts Caddy, the API and the worker, waits on all three with `wait -n`, and on the first exit (or on SIGTERM or SIGINT, which tini passes on) sends SIGTERM to the others and waits for them, with SIGKILL at `SHUTDOWN_TIMEOUT_MS` plus 5 s. The container exits with the code of the process that stopped it (a 0 becomes 1), or 0 after a SIGTERM that all three answered with 0. It refuses to start without `CADDY_TRUSTED_PROXIES` (78). **Options:** A (tini and bash, about 3 MB; chosen); B, a supervisor in TypeScript on Node, unit-testable but about 40 to 50 MB more on a 512 MB instance; C, s6-overlay, built for this, but a downloaded tarball and finish scripts for the halt. **Strongest argument against A:** shell signal handling is subtle and can be proven only by running the container; a bug there is exactly O1's half-dead container. **Why we accepted that risk:** the container tests kill each of the three processes in turn and send SIGTERM with a request in flight, and three mutations of the supervisor turn them red, two of which no unit test sees (brief, N438).
2. **Q2 = A: a CA made for each run** signs certificates for a throwaway PostgreSQL 18.6 with TLS and for a Mailpit that requires STARTTLS; the container trusts that CA only through `NODE_EXTRA_CA_CERTS`, a file mounted at run time, never in the image. The production refusal stays as built in stop 2. **Options:** A (chosen); B, the container with `NODE_ENV=development`, which is not the production settings; C, a setting that skips the TLS check, rejected because it adds a bypass to production code. **Strongest argument against A:** test-only plumbing whose trust root differs from Neon's (ISRG Root X1); the image has no system CA folder, so Node's bundled store is the one that will check Neon's chain in stop 4. **The negative control:** the same container without the CA refuses to start (69), so `verify-full` is really checking.

**Built, with its tests** (the evidence is in the brief, N438): the Dockerfile (three build stages, every base pinned by tag and digest, tini at an exact Debian version, the code owned by root and run as `node`); `deploy/assemble.sh` (dist/src only, no compiled test, no `dev/` folder, no declarations or maps); the Caddyfile (one origin, `/api` stripped, the five security headers on every response, `robots.txt`, immutable assets and an uncached page, no admin endpoint, no `Server` header); `pnpm image`, run locally and in CI's new `image` job; a browser check of the CSP through the container, which found that Zod 4 probes `Function("")` on its first parse and that the strict CSP reports it on every load, so the web app now turns the probe off (`z.config({ jitless: true })`, the first import of `apps/web/src/main.tsx`) instead of the policy allowing `unsafe-eval`.

**Required tests of this ADR met here:** "The image holds `dist/src` and no `dist/**/dev/` and no tests (a check that fails if either is present)"; "The SPA's headers (CSP, HSTS, `Referrer-Policy: no-referrer`, `nosniff`) on the page, the scripts, the CSS and the fonts, against the container in CI" (the live site is stop 4's); "`robots.txt` disallows every path and the app's responses carry `X-Robots-Tag: noindex`"; "with O1 A, killing any of the container's three processes (Caddy, the API, the worker) stops the container, and SIGTERM to the container drains both Node processes within `SHUTDOWN_TIMEOUT_MS`"; "The container's graceful shutdown: SIGTERM to the container reaches Node, which drains and exits within `SHUTDOWN_TIMEOUT_MS`".

The life of the container (source: [docs/diagrams/0016-container-lifecycle-sequence.mmd](../diagrams/0016-container-lifecycle-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0016 D6 and O1 A, built in going-public stop 3 (2026-12-07, notes N437 and N438; the owner's Q1 = A): the life of the one app container.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 3".
    autonumber
    participant H as Host (Render, or docker locally)
    participant T as tini (PID 1)
    participant S as supervisor (deploy/supervisor.sh)
    participant C as Caddy (:PORT)
    participant A as API (127.0.0.1:3100)
    participant W as Worker

    H->>T: start the container (USER node, NODE_ENV=production, secrets from the environment)
    T->>S: run the supervisor
    alt CADDY_TRUSTED_PROXIES missing, or SHUTDOWN_TIMEOUT_MS not a number
        S-->>H: exit 78, naming the setting (no process started)
    end
    S->>C: start (grace_period from SHUTDOWN_TIMEOUT_MS)
    S->>A: start (identity check, warm-up, listen)
    S->>W: start (identity check, then its queues)
    Note over S: wait -n on the three pids

    alt one process exits on its own (a crash, or 78 or 69 at start)
        A-->>S: exited with code N (any of the three)
        S->>C: SIGTERM
        S->>W: SIGTERM
        C-->>S: exit 0 after in-flight requests
        W-->>S: exit 0 after running jobs
        S-->>T: exit N (0 becomes 1)
        T-->>H: the container stops with N, and the host restarts it
    else the host stops the container
        H->>T: SIGTERM
        T->>S: SIGTERM (forwarded)
        S->>C: SIGTERM
        S->>A: SIGTERM
        S->>W: SIGTERM
        Note over C,A: Caddy accepts no new connection and waits for the active ones, and the API closes its server after in-flight requests, then its database
        Note over W: the worker stops taking jobs, lets running ones finish within its share of the limit, then closes its database
        C-->>S: exit 0
        A-->>S: exit 0
        W-->>S: exit 0
        S-->>T: exit 0 when all three exited 0, otherwise 1
        T-->>H: the container stops
    end
    Note over S: at SHUTDOWN_TIMEOUT_MS + 5 s, whatever still runs gets SIGKILL (and the exit code is not 0)
```

How the supervisor decides (source: [docs/diagrams/0016-supervisor-flowchart.mmd](../diagrams/0016-supervisor-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016 O1 A, built in going-public stop 3 (2026-12-07, notes N437 and N438): how the supervisor decides to stop the container, and with which exit code; the owner's choice of tini and bash (Q1 = A).
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 3".
    start(["tini starts deploy/supervisor.sh"]) --> settings{"CADDY_TRUSTED_PROXIES set,<br/>SHUTDOWN_TIMEOUT_MS a number?"}
    settings -->|"no"| refuse["exit 78, naming the setting"]
    settings -->|"yes"| launch["start Caddy, the API and the worker<br/>log each pid"]
    launch --> wait{"wait -n: what ended the wait?"}
    wait -->|"SIGTERM or SIGINT"| term["SIGTERM to all three<br/>start the deadline"]
    wait -->|"a process exited"| own["record its code N<br/>SIGTERM to the other two<br/>start the deadline"]
    term --> drain{"all three exited<br/>before the deadline?"}
    own --> drain2{"the other two exited<br/>before the deadline?"}
    drain -->|"no"| kill1["SIGKILL what is left"] --> nonzero["exit 1"]
    drain -->|"yes"| clean{"all three exited 0?"}
    clean -->|"yes"| zero["exit 0"]
    clean -->|"no"| nonzero
    drain2 -->|"no"| kill2["SIGKILL what is left"] --> withn
    drain2 -->|"yes"| withn{"N is 0?"}
    withn -->|"yes: an unexpected clean exit is still a failure"| one["exit 1"]
    withn -->|"no"| n["exit N<br/>(137 after a SIGKILL, 78 or 69 at start)"]
```

How the image is checked (source: [docs/diagrams/0016-image-check-sequence.mmd](../diagrams/0016-image-check-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% Going-public stop 3 (2026-12-07, notes N437 and N438; the owner's Q2 = A): how `pnpm image` (tools/src/image) runs the production image locally and in CI's image job, with verify-full kept.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-07: stop 3".
    autonumber
    participant K as pnpm image (tools/src/image)
    participant D as Docker
    participant P as PostgreSQL 18.6, TLS (throwaway, alias db)
    participant M as Mailpit, STARTTLS required (alias mail)
    participant I as The image (one container)
    participant B as Chromium (apps/web/e2e-image)

    K->>D: docker build (the Dockerfile, every base pinned by digest)
    K->>D: list /app in the image: dist/src only, no test, dev or spike, and USER node
    K->>D: openssl in the postgres image: a CA for this run, certificates for db and mail
    K->>P: start with ssl=on, its certificate and key (mounted, then installed for the postgres user)
    K->>M: start with its certificate, STARTTLS required
    Note over K: every password generated now (rule 15), passed to docker as -e NAME, never on a command line
    K->>I: ops bootstrap, then ops migrate, from the image, over sslmode=verify-full, the CA mounted as NODE_EXTRA_CA_CERTS
    K->>I: start with the production settings, the CA mounted (never in the image), --memory 512m --cpus 0.1
    I->>P: the identity check over verify-full (the certificate checked against the CA)
    K->>I: the headers and routes, through Caddy
    K->>I: forgot-password for a user inserted in P
    I->>M: the worker sends the email over STARTTLS (the certificate checked)
    K->>B: run the CSP spec against the container
    B->>I: /login, its script, stylesheet, fonts and /api/auth/options: no violation, and the control's inline script is blocked
    K->>I: RSS of each process at rest and under 12 logins (information only, stop 4 measures on Render)
    K->>I: a login half sent, then SIGTERM, then the rest: answered 401, then all three exit 0
    K->>I: three new containers: SIGKILL to Caddy, the API, the worker in turn: each stops the container with 137
    K->>I: refusals: a superuser URL (78), no CA so verify-full fails (69), no CADDY_TRUSTED_PROXIES (78)
    K->>D: remove the containers, the network and the certificates
```

This stop also updated the living source `ci-pipeline.mmd` (the `image` job); its current copy is in the brief.

**How I'd explain this in an interview:** "The free host gives me one container, so Caddy, the API and the worker share it, under a short bash supervisor behind tini. Its one rule is that if any process exits, the whole container stops, because a container that answers HTTP while its worker is dead is worse than one that restarts. I didn't trust the script by reading it: the check kills each process in turn and asserts the container stops with the right code, and it sends SIGTERM while a login request is half-sent and asserts that the login is still answered. To run the image locally with the real production settings, I kept the rule that the database URL must verify the server's certificate, and made a throwaway CA for each run instead of switching TLS off; without that CA the container refuses to start, which is the proof that the check is real."

**Περίληψη:** Στο stop 3 χτίστηκε το production image: ένα container με Caddy, API και worker, με tini ως PID 1 και έναν supervisor σε bash που σταματά όλο το container αν βγει οποιαδήποτε διεργασία (Q1 A). Τοπικά το image τρέχει με τις production ρυθμίσεις, με TLS PostgreSQL και Mailpit με STARTTLS, και με ένα CA που φτιάχνεται για κάθε run και δεν μπαίνει ποτέ στο image (Q2 A). Το `verify-full` μένει υποχρεωτικό. Χωρίς το CA το container δεν ξεκινά, άρα ο έλεγχος είναι πραγματικός. Ο έλεγχος για secrets στο image και η μέτρηση μνήμης στο Render μένουν για το stop 4.

### 2026-12-08: stop 7, email through Resend's HTTP API, and no domain for now (D2 revised)

**Status of this amendment:** built on `feat/going-public` (brief, notes N440 and N441); the owner's decisions of 2026-12-08 are recorded below. Accepted by the owner when this record is approved. Nothing is deployed; the only new resource is the owner's Resend account (Free plan, no payment method) with one key, `saas-worker-local`, limited to sending.

- **What it revises:** D2 (a custom domain, bought by the owner), which the owner reverses for now; O4 A's "on the custom domain" (the landing page goes to GitHub Pages' own address); the stop 7 item "the DNS records shown with `dig`", which falls away with the domain. **Unchanged:** D1 as amended, D3, D4, D6, D7, D8, O1 to O3, and the decisions of the amendments above. **Built here:** decision 4 of the 2026-12-04 amendment (email through a provider's HTTP API behind `Mailer`) and its required test, "the worker's mail check at start: a wrong API key exits 69 and takes no job".
- **Why it was revisited:** the owner's decision of 2026-12-08: this project will get its own domain later, separate from the owner's portfolio, once the CV projects are done; until then production runs on Render's `onrender.com` address and email uses a provider's built-in test sender. The record's reason for D2 was email from our own address with SPF, DKIM and DMARC (D2 A), and option B already named the cost of the host's address: "no real email and the URL is tied to the vendor".

Everyday analogy: the shop opens without a street address of its own. It trades from a stall in a market whose organiser has registered every stall as its own lot (the Public Suffix List), so the neighbouring stalls cannot reach into its till (the cookie and the CSRF check hold). Its letters go through a courier (Resend) that fills in a form at a counter (an HTTPS request), because the market has no post box for the shop's own van (Render blocks SMTP). Until the shop has its own address, the courier lends its return address and agrees to deliver only to the shop's owner. Before the shop opens each morning, the clerk shows the courier the delivery card (the key check), which proves the card works and that it is only a delivery card, not the key to the courier's office.

**The decisions (the owner, 2026-12-08):**

1. **D2 revised: no domain for now.** The app lives at its `onrender.com` address, the landing page at `<user>.github.io/<repository>` (confirmed by the owner), and email comes from Resend's test sender `onboarding@resend.dev`. Adding the project's domain later is a landing row (`APP_BASE_URL`, DNS, the verified sender, SPF, DKIM, DMARC, and the landing page moved to it).
2. **The provider: Resend.** **Options** (read on the web on 2026-12-08; brief, N440): **A, Resend**: the test sender delivers only to the account's own address (403 `validation_error` for anyone else), 100 emails a day and 3,000 a month on Free, a JSON API, an `Idempotency-Key` header kept 24 hours, keys limited to sending, and documented error names that let a key be checked without sending. **B, Mailgun's sandbox domain**: up to 5 authorised recipients, 100 a day, but `multipart/form-data`, no idempotency key, "1 API key" on Free and no documented read check for a sending key, so the check at start would need the account's full-access key. MailerSend's trial domain was excluded first: 100 emails one time only, deleted after 30 days unused. **Recommendation: A. Strongest argument against:** Resend delivers only to the owner's address, where Mailgun allows five, so an invitation or a password reset for anyone else fails permanently until the project has a domain; and the key check rested on a status read from the general errors table, not from the endpoint's own page, so it was proven against the real API before anything was built on it (below).
3. **Q1 = A: production accepts the `http` transport only.** Render's free web services block outbound SMTP ports (N430), so production refuses `smtp` and `memory`; development, the tests and e2e keep SMTP on Mailpit, and `pnpm image` sends to a fake provider over HTTPS signed by the run's CA. **Recorded as the owner asked:** nodemailer stays in the image as code production never runs, with its advisory history (33 advisories, N435); a landing row revisits it at the hardening step. The options were A (chosen), B (production accepts `http` or SMTP over TLS: a path that cannot work on Render, and an image check that does not test the production transport) and C (remove SMTP and nodemailer: the dependency gone, but a new fake for development and e2e, whose journey reads Mailpit). **Strongest argument against A:** the dead code and its advisory history stay in the image.
4. **The key check at start** (the landing row "A wrong SMTP login (535)", restated for an HTTP API by N424 F5): `GET /domains` sends nothing; 401 `restricted_api_key` (a key limited to sending) lets the worker start; a refused key or a provider that cannot be reached exits 69 (the record's code: restartable, and with O1 A the container stops); a missing or malformed key exits 78 from the environment check. **My addition, for the owner to see (N441):** a full-access key (200) exits 78, the way the startup identity check refuses a superuser: a key that can read, change or delete the provider account is not the worker's to hold.

**The cookie and CSRF on `onrender.com`** (the owner's question): `onrender.com` is on the Public Suffix List (line 15912 of the list read on 2026-12-08, Render's own private entry; `github.io` too), so each service's address is a site of its own: no other Render customer's app can set a cookie that reaches ours, `SameSite=Lax` applies against them, and their requests carry `Sec-Fetch-Site: cross-site`, which CSRF layer 1 refuses on every method but GET, HEAD and OPTIONS. The `__Host-sid` cookie (Secure, `Path=/`, no `Domain`, the prefix required in production by `packages/shared/src/auth-policy.ts`) and layer 2's session-bound token are unchanged; only `APP_BASE_URL` names the new origin. The landing page's wake request is a GET (N424 F8).

**The two probes against the real API** (2026-12-08, the key read from `~/.saas-secrets` inside each process and never printed): **(1) the key check**, `GET /domains`: the real key 401 `restricted_api_key`; the same key with its last character changed 400 `validation_error` "API key is invalid"; a random key 400 the same; no header 401 `missing_api_key`; no answer echoed a key. **(2) the send**, to Resend's test address `delivered@resend.dev` (no person): the transport's exact request, with a `Message-ID` header and an `Idempotency-Key`, was accepted (200 with an id); sent again with the same key, 200 with the same id (not sent twice); one send through the compiled `createHttpMailer` was accepted.

**Risks, recorded as the owner asked, each cleared by the project-domain landing row:** (R1) **the test sender is for testing only**: Resend says the `resend.dev` domain "is only available for testing purposes", and Resend may change it; production depends on it until the domain row. (R2) **mail reaches only the owner's address**: an invitation to a real person or a reset for any other account dead-letters (403, permanent). With sign-up off (D4) and demo invitations sending no email (D3), few emails are sent. **Also recorded:** a revoked or wrong key makes the container exit 69 at every start, so Render restarts it in a loop with the site down (the trade the 535 row chose: loud, not silent); and the worker's resident memory at rest read 111.7 MiB in the stop's image run against about 99 MiB in stop 3's (information only, measured on the instance in stop 4).

**Built, with its tests** (the evidence is in the brief, N441): `packages/core/src/mail/http.ts` (`createHttpMailer`, `checkHttpMailKey`, and the classification of every answer: 429, 408, 5xx, 409 `concurrent_idempotent_requests` and no answer transient; every other 4xx permanent; no text of an answer kept, the key only in the `Authorization` header, redirects refused, a time limit); `packages/core/src/mail-key-gate.ts` (`mailKeyExitCode`); the worker's environment (`MAIL_TRANSPORT=http`, `MAIL_API_KEY`, `MAIL_API_URL`; production refuses `smtp` and `memory` and an `http` URL); the check in `apps/worker/src/main.ts` after the identity check; the compiled worker against a fake API (`packages/db/test/worker-mail-key-startup.test.ts`: the control takes a queued job, a wrong key exits 69 and leaves it `created`, a full-access key 78, no API 69, no key 78); `pnpm image` with a fake provider over HTTPS and a fourth refusal (a wrong key, 69).

The worker's mail key check and one email (source: [docs/diagrams/0016-mail-http-sequence.mmd](../diagrams/0016-mail-http-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0016, amended 2026-12-08 (going-public stop 7, notes N440 and N441; the owner's choice of Resend, Q1 = A, and D2 revised): the worker's
    %% mail key check at start and one email through Resend's HTTP API, from the test sender, until the project has its own domain.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-08: stop 7".
    autonumber
    participant W as Worker (apps/worker main.ts)
    participant G as mailKeyExitCode (@saas/core)
    participant T as HTTP transport (packages/core/src/mail/http.ts, fetch)
    participant R as Resend API (MAIL_API_URL, https in production)
    participant Q as pg-boss (email.send)

    Note over W: loadEnv: production accepts MAIL_TRANSPORT=http only (memory and SMTP refused, Render blocks SMTP ports), MAIL_API_KEY required, MAIL_API_URL https. Missing or malformed: exit 78, the value never printed
    Note over W: then the startup identity check (stop 2)
    W->>G: before jobWorker.start()
    G->>T: checkHttpMailKey: sends nothing
    T->>R: GET /domains, Authorization Bearer key, User-Agent saas-platform-worker, redirects refused, time limit
    alt 401 restricted_api_key (a key limited to sending, the real API's answer on 2026-12-08)
        R-->>T: 401
        T-->>G: "sending"
        G-->>W: start
        W->>Q: take jobs
    else 200 (a full-access key)
        R-->>T: 200
        G-->>W: exit 78, "MAIL_API_KEY can do more than send email": least privilege
    else refused (400 validation_error, 401 missing_api_key, 403 suspended_api_key) or no answer (refused connection, time-out, 5xx)
        R-->>T: the error's name and status, or nothing
        G-->>W: exit 69, "worker failed to start" with the code and the status, never the key: the supervisor stops the container (O1 A)
    end

    Q->>W: an email.send job (the transaction already closed)
    W->>T: send(message with Message-ID from the job id)
    T->>T: assertSendable: the same guard as SMTP (a plain ASCII address, no CR or LF in the subject, string bodies)
    T->>R: POST /emails, JSON from onboarding@resend.dev, to, subject, text, html, headers Message-ID, Idempotency-Key = Message-ID
    alt 200 with an id
        R-->>T: accepted
        T-->>W: resolved: "email sent"
    else 429, 408, 5xx, 409 concurrent_idempotent_requests, or no answer
        R-->>T: transient (code = the name, responseCode = the status)
        T-->>Q: rethrown: pg-boss retries, and the same Idempotency-Key means a lost answer is not sent twice (24 h)
    else any other 4xx (a refused key, a body refused, 403: the test sender reaches only the owner's own address)
        R-->>T: permanent
        T-->>Q: MailRejectedError: the dead-letter queue, no retry
    end
    Note over T,R: No text of an answer is kept (Resend's 403 quotes the recipient), and the key is only in the Authorization header
    Note over W,R: Until the project has its own domain (a landing row), mail comes from the test sender and reaches only the owner's address (D2 revised, N440)
```

This stop also updated the living sources `0016-hosting-decision.mmd`, `0016-deployment-topology.mmd`, `0016-image-check-sequence.mmd`, `jobs-worker-lifecycle.mmd`, `jobs-email-flow.mmd`, `local-services.mmd` and `ci-pipeline.mmd`; their current copies are in the brief (and `local-services` and `ci-pipeline` also in `docs/local-development.md`).

**Sources of this amendment** (read on 2026-12-08): resend.com/pricing, resend.com/docs/knowledge-base/403-error-resend-dev-domain, …/dashboard/api-keys/introduction, …/api-reference/errors, …/api-reference/emails/send-email, …/dashboard/emails/idempotency-keys, …/api-reference/introduction, resend.com/legal/acceptable-use; mailgun.com/pricing, documentation.mailgun.com (sandbox domains, API keys, send messages, API overview), mailgun.com/legal/aup; mailersend.com/help/sandbox-mode-and-the-professional-trial; publicsuffix.org/list/public_suffix_list.dat.

**How I'd explain this in an interview:** "The free host blocks SMTP, so the worker sends through Resend's HTTP API with plain `fetch`, behind the same mail interface and the same header-injection guard as before. Two details matter. A retried job sends the same idempotency key, derived from the job id, so a send whose answer was lost is not repeated. And before the worker takes a job it checks its key without sending anything: Resend answers a send-only key on a read endpoint with a specific 'restricted' error, which proves the key works and that it can only send; a wrong key stops the worker with a restartable exit code, and a full-access key is refused like a superuser database URL. I proved that behaviour against the real API with the real key and a deliberately wrong one before building on it. There is no domain yet, so mail comes from the provider's test sender and reaches only my address; that is a recorded risk with a landing row to add the domain later."

**Περίληψη:** Ο owner αποφάσισε να μην αγοραστεί domain τώρα (το D2 αναθεωρείται): η εφαρμογή μένει στο `onrender.com`, που είναι στο Public Suffix List, οπότε το cookie `__Host-` και το CSRF ισχύουν όπως είναι, και το landing page πάει στο `github.io`. Το email στέλνεται μέσω του HTTP API του Resend, με `fetch`, από τον δοκιμαστικό αποστολέα, και φτάνει μόνο στη διεύθυνση του owner, κάτι που καταγράφεται ως ρίσκο μαζί με το ότι ο αποστολέας είναι μόνο για δοκιμές. Η παραγωγή δέχεται μόνο HTTP (Q1 A), και το nodemailer μένει στο image ως κώδικας που δεν τρέχει, με landing row για το hardening. Στην εκκίνηση ο worker ελέγχει το key χωρίς να στείλει τίποτα: λάθος key δίνει 69, key με πλήρη πρόσβαση δίνει 78. Και τα δύο αποδείχθηκαν πρώτα στο πραγματικό API.

### 2026-12-09: stop 4, the publish workflow, the image's secret scan and the memory log

**Status of this amendment:** built on `feat/going-public` (brief, notes N444 and N445); the owner's answers Q1 to Q7 of 2026-12-09 are recorded below. Accepted by the owner when this record is approved. **Nothing is pushed or deployed by this commit:** the first tag, the package, the Neon migration and the Render service follow it, one owner step at a time, and their measurements go in a second amendment.

- **What it records:** how the image reaches GHCR (Q1), where `ops bootstrap` and `ops migrate` run for the first deploy (Q2, **a departure from the stops table**), where each process's memory comes from on a free instance with no shell (Q3), and what moves out of stop 4 (Q5, Q6). **Unchanged:** D1 to D8, O1 to O4, and the decisions of the amendments above.
- **Why it was needed:** the record said the image is "a public GHCR package deployed by digest" and "proven to hold no secret before it is pushed", but not what pushes it or how the proof runs; and two of its stop 4 items cannot run from this branch: a `workflow_dispatch` runs only when "the workflow file exists on the default branch" (N444), and an environment limited to `main` is not readable from `feat/going-public` (N444).

Everyday analogy: the parcel is packed in a sealed room (the runner), X-rayed before it leaves (the scan), and the X-ray machine is first shown a test parcel with a knife in it, so a broken machine cannot wave a real parcel through. Only then does the courier get the key to the depot (the job's token), for that one trip. The depot gives a receipt with the parcel's fingerprint (the digest), and the shop (Render) is told to collect that fingerprint, never "the latest parcel".

**The decisions (the owner, 2026-12-09):**

1. **Q1 = A: `publish-image.yml`, started by a pushed tag `image-*`.** One job, the only place in the repository that may write a package (`contents: read`, `packages: write`; the workflow itself has none); the actions pinned to ci.yml's SHAs; the checkout keeps no credential. Build, then `pnpm image:scan`, then log in with the job token on standard input, push by commit SHA (never `latest`), log out, and print the digest. **Confirmed in GitHub's docs first, verbatim** (2026-12-09): "Each workflow run will use the version of the workflow that is present in the associated commit SHA or Git ref of the event", and `push` "includes workflows that are not merged into the default branch"; also "Events will not be created for tags when more than three tags are pushed at once" (one tag at a time). **Options:** A (chosen); B, `workflow_dispatch`, which would need a pull request to `main` before stop 10; C, a push from the operator machine with a classic token holding `write:packages`, which reaches every package of the account (N429's reason against it). **The strongest argument against A:** a tag is a public ref, and anyone can read which commit was published; nothing secret is in that.
2. **Q2 = A: `ops bootstrap` and `ops migrate` from the operator machine** over `verify-full`, each secret read only inside its command (as in stop 1, N431), announced to the owner just before. **A departure from the record, kept on the record as the owner asked:** the Actions migrate, its environment limited to `main` and `ops`'s `sslmode` check move to stop 5. **The reason:** the environment limited to `main` is what keeps the migration secret's reach narrow; making it readable from this branch would widen it, and stop 5 runs on `main`, where the narrow rule holds.
3. **Q3 = B: each Node process logs its memory every 60 s** (`startMemoryLog` in `@saas/core`: `rssMiB`, `heapUsedMiB`, `externalMiB`, once at start and then on a timer that is unref'd, so it never keeps a process alive or delays a shutdown; a child-process test proves the process exits at once with the real 60 s interval). **The caveat:** resident size counts the pages the processes share (the Node binary, the libraries) once per process, so the sum is an upper bound; the container's total (Render's Metrics) is what the 512 MB limit counts.
4. **Q4:** a new Resend key, `saas-worker-production`, with Sending access (never the local one).
5. **Q5:** the live `__Host-` cookie check moves to stop 6 (no account exists on the live site until the demo).
6. **Q6:** the image's CSP browser spec runs against the live URL; the full journey cannot run there (sign-up is off and there is no Mailpit), so the landing row's "journey run once against the hosted build" stays open.
7. **Q7:** the cold start broken down coarsely from the log's timestamps; where the data cannot support moving a phase after `listen`, it is recorded as undecided with what would decide it, never guessed.

**The secret scan, as built** (`tools/src/image/secret-scan.ts`, `pnpm image:scan <image>`, run by the publish job before any login and by `pnpm image` locally and in CI's `image` job):

- **The scanner is the CI scanner:** the same Gitleaks image pinned by digest (a test compares it with ci.yml's), `--network none`, `--cap-drop ALL`, `no-new-privileges`, read-only mounts, `--redact`, always at `info` level, with `--verbose` so a finding names its rule and file.
- **What it reads:** `docker save`, then every layer unpacked to a plain `.tar` and the image's config. **Found while building:** Docker 29 saves gzip-compressed layers with no extension, and Gitleaks skips them as binary: the first scan "passed" after reading 19.9 KB of a 28 MB image. Hence the unpacking, `--max-archive-depth 2` (Gitleaks then reads every file inside each layer tar), and a guard that fails under 10 MB read.
- **Three judges besides Gitleaks:** the environment's names against an allow-list (names only, never a value); every file name of every layer against forbidden names (`.env*`, keys and keystores, `.ssh`, `.npmrc` and other credential files, `.git`, histories), with one exemption: npm's own empty `.npmrc`, at size 0 only; and the image config through Gitleaks.
- **A control before every scan:** an image derived from the one being scanned, with a planted AWS-shaped key and a password inside a URL (fresh random values each run, N84) in a file deleted in a later layer, a planted `.env`, and a planted environment name. The control must be caught on all four, with no planted value in the output, or the real scan does not run. It proves that the default rules and our `url-credentials` rule fire through the image configuration, and that a deleted file is still read.
- **The image's own entries** (`deploy/gitleaks-image.toml`, which extends `.gitleaks.toml`): one, built from the only finding on the whole image: `generic-api-key` on the line that sets the C++ constant `kApiTaggedSize` to another constant, in Node's public header `usr/local/include/node/v8-internal.h`, allowed for that file AND that pattern only. A test fails on any entry that is not one file inside a layer and one anchored pattern.

**Added 2026-12-09, after the commit above: the scan fails closed (the owner's option A; brief, N445 (9)).** Before the first tag, the owner asked for proof that a scan crash blocks the push. A crash did (any error exits 1, and the push step runs only after the scan succeeds), but a probe showed that **Gitleaks logs `ERR` for a file it cannot read, skips it, and still exits 0 with "no leaks found"**, and the real image already gave 14 such lines: 13 symlinks, and Debian's `var/lib/dpkg/alternatives/builtins.7.gz`, 83 bytes of plain text that had never been scanned. **Options:** A (chosen), any `ERR`, `WRN` or `FTL` line fails, excused only by the entry's tar header (a symlink; a hardlink only when its target is a regular file of the same layer), text under a compressed name copied as text, the tar reader refusing an entry past the end and a missing end block, and every blob checked against its digest; B, an exact list of the 14 paths, which leaves the dpkg file unscanned; C, record and accept. **The strongest argument against A:** more code on the security path. **Why A's extra code fails closed** (the owner's words): a wrong copy only scans a file twice, and a missed copy leaves Gitleaks's `ERR` unexcused, so the scan fails. **Found while building it:** Gitleaks opens any path that merely contains `.gz` as gzip, so the first copies (`notes.gz.txt`) gave `ERR` themselves and the scan failed, as designed; each copy's name now has every dot turned into `_`, and two names that map to one copy are refused. On the image, the scan now reads 83 bytes more (the dpkg file) and excuses 13 symlinks and 1 copy. The diagram below is the snapshot approved with the commit before; the living source is updated.

**Added 2026-12-09, after the commit `af784da`: a runtime base with no package manager (the owner's option A for the minimatch finding; brief, N445 (10)).** Before the first tag, the owner had the open Dependabot alerts checked against the image. One was in it and unpatched: minimatch 10.2.5, inside the npm 11.19.1 that the Node base image ships (`/usr/local/lib/node_modules/npm`), not from our lockfile and never run in production (GHSA-g3hv-75wg-m249 covers `<11.0.1`, GHSA-c859-jr93-m5j4 `<=11.0.7`). **Options:** A (chosen), a final stage `FROM` Debian slim with only the `node` binary; B, delete the tools in a last layer (they stay in the published base layer, where any layer scanner still sees them); C, accept and record; D, wait for a Node image whose npm bundles a patched minimatch. **Why A over C** (the owner's words): a public image should scan clean; tools that never run in production don't ship; it removes the unverified yarn question. **The strongest argument against A:** the image leaves the official Node runtime image, so its conventions (the user, `PATH`, `NODE_VERSION`) become ours to keep, the slim base must provide every library `node` needs, and a Node update now moves two pins that must stay on one Debian release. **Built:** `debian:bookworm-20261123-slim` pinned by digest (pushed 2026-11-24, read on 2026-12-09: 15 days, the Node pin's 14-day rule), Debian 12.15 and glibc `2.36-9+deb12u14`, as in `node:24.22.0-bookworm-slim`; the final stage copies only `/usr/local/bin/node`, makes the user `node` at uid and gid 1000 and installs tini as before; the image no longer sets `NODE_VERSION` or `YARN_VERSION`, and the environment allow-list lost both. **Checked:** the Dockerfile (both pins, one release, the stated age, the final `FROM`, exactly one `COPY` from the Node image, uid 1000); in `pnpm image`, the release, glibc and `node --version` read from the image and from the Node image, Node's own argon2 (`node:crypto`, no native module: N200) run in the image through the app's password module, and no npm, npx, corepack, yarn or pnpm in any layer, from the scan's layer listing. **Measured:** 420.2 MB (464.1 MB before), ready after 47.8 s (47.1 s), the worker at rest 111.0 MiB (111.6 MiB); minimatch, npm, corepack and yarn absent. **The image's allow-list entry** for Node's C++ header matched nothing once the headers were no longer copied, and no file of the image holds the constant; the owner had it removed in this commit (stop 9's rule, N442: every entry proven needed), so `deploy/gitleaks-image.toml` now extends the repository's rules with no entry of its own, and the scan of the image is clean without it. **A correction of the text above:** when the control misses a plant, the real scan still runs and the scan fails (`return controlOk && ...`); the sentence "or the real scan does not run" was wrong from the first commit, though the outcome (exit 1, no push) was always the same.

**Added 2026-12-11, after the first deploy: a cold start survives one slow connection, and a failed start says which check failed and why (the owner's fixes 1 A and 2 A; brief, N445 (11)).** The first deploy's worker exited 69 on its first start: its first database connection reached pg's 10 s connect deadline (a plain `Error` with no code, so the line said only `errorClass: "Error"`), and Render's restart on the same instance was ready in 26 s. Why that first start was slow is not determined (N445 (11), an open observation). The fix treats the symptom, which the owner accepted knowing that: (1) the startup database check (API and worker) and the worker's mail key check try a **network** failure again (`timeout`, `refused`, `reset`, `dns`) within a budget, with a warn line before each new attempt; an HTTP answer of the mail provider, TLS, an authentication refusal, a cause not known and every 78 (a check that returns problems) are never tried again. (2) Every start-failure line keeps its fixed message and gains `check`, `cause` (a closed list derived from the error's code, class or pg's fixed text, never logged from the message) and `elapsedMs`; each process logs `startup phase` lines with `elapsedMs` since the process started; a stop signal during the start logs "start interrupted by shutdown" and exits 0. **The budgets, against Render's health checks** (docs.render.com "Health checks", read 2026-12-11): with a path set, a check succeeds "if the instance responds with a `2xx` or `3xx` status code within five seconds"; a running instance that fails "consecutive health checks for 60 seconds" is restarted; no startup grace is documented, nor whether that rule applies before a new or a woken instance first passes, so it is assumed to count from the container's first second, with 10 s kept for the probe's interval and timeout. The API's first connection came at about 22 s on the first deploy and the rest of its start takes about 3 s, so its budget B must satisfy 22 + B + 3 <= 50: two attempts of at most 10 s, 2 s apart, 22 s (worst case: listening at about 47 s). The worker is not health-checked: four attempts in 60 s (back-offs 1, 2, 4 s), 47 s at worst; the mail key check the same, with its own deadline at start lowered from 30 s to 10 s (sending keeps 30 s). **The strongest argument against, kept:** a real outage is reported after up to 47 s instead of 10 s, and the cause of the slow first start is still unknown; the phase lines exist to find it at the next cold start. The Health Check Path `/api/health` (fix 3) is a dashboard setting, not code. This amendment's diagram is the dated snapshot and is unchanged; the living sources `0016-startup-identity-sequence.mmd`, `0016-mail-http-sequence.mmd`, `0013-api-startup.mmd`, `jobs-worker-lifecycle.mmd` and `core-process-lifecycle.mmd` show the retry and the phases.

**Required tests of this ADR met here:** "the image holds no secret, before it is pushed" (ADR 0016's amendment of 2026-12-07, N437): the control and the scan above, in CI's `image` job on every pull request and in the publish job before the push; the publish workflow's policy (`tools/test/publish-image-workflow.test.ts`, with a negative control for each point).

How the image reaches GHCR (source: [docs/diagrams/0016-image-publish-sequence.mmd](../diagrams/0016-image-publish-sequence.mmd)), a dated snapshot:

```mermaid
sequenceDiagram
    %% ADR 0016, going-public stop 4 (2026-12-09, notes N444 and N445; the owner's Q1 = A): how the production image reaches GHCR, scanned for secrets before it leaves the runner, and deployed by digest.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-09: stop 4, the publish workflow".
    autonumber
    participant O as Owner
    participant G as GitHub (tag push)
    participant J as Job publish (contents read, packages write)
    participant S as pnpm image:scan (tools/src/image/secret-scan.ts)
    participant L as Gitleaks v8.30.1 (pinned by digest, no network)
    participant R as GHCR (ghcr.io)
    participant RD as Render (the owner's dashboard)

    O->>G: push one tag image-* on a commit of the branch
    Note over G: the run uses the workflow file of the tagged commit, also off the default branch (GitHub's docs, N444)
    G->>J: start, no workflow-wide permission, actions pinned to ci.yml's SHAs, checkout keeps no credential
    J->>J: pnpm install --frozen-lockfile, then docker build with the source and revision labels
    J->>S: the built image, BEFORE any login
    S->>S: control: a derived image with a planted key, a password in a URL, a .env and an environment name, deleted or set above the real layers
    S->>L: every layer of the control, unpacked as plain tar files, redacted, verbose, info level
    L-->>S: the planted key (a default rule) and the password (our URL rule) found
    alt any of the four plants not caught, or a planted value in the output
        S-->>J: FAIL, the scanner is not trusted
        J-->>O: the run fails, nothing is pushed
    else the control caught all four
        S->>S: the image: its environment names against the allow-list, every file name of every layer
        S->>L: every layer and the config, with deploy/gitleaks-image.toml (the repository rules plus one narrow entry)
        alt a finding, a forbidden name, an unknown variable, or under 10 MB of text read
            L-->>S: the rule and the file, never the value
            S-->>J: FAIL
            J-->>O: the run fails, nothing is pushed
        else clean
            S-->>J: PASS
            J->>R: docker login with the job token on standard input
            J->>R: push ghcr.io/(owner)/(repository):(commit SHA), never latest
            R-->>J: the digest
            J->>R: docker logout
            J-->>O: the digest in the run's summary
        end
    end
    O->>R: before the package is made public: re-read that it cannot be made private again and when a version can be deleted, then make it public
    O->>RD: the web service from ghcr.io/(owner)/(repository)@sha256:(digest), never by tag
    RD->>R: pull by digest, no credential (a public package)
```

This stop also updated the living sources `0016-deployment-topology.mmd`, `0016-image-check-sequence.mmd`, `0013-api-startup.mmd` and `core-process-lifecycle.mmd`; their current copies are in the brief.

**Risks, recorded:** (R1) **the package's visibility on its first push is not certain**: GitHub's docs disagree (N444), and the repository is public, so the first push may make the package public at once. The owner therefore re-reads the package docs (whether a public package can be made private again; when a version can be deleted) **before pushing the first tag**, not after. (R2) The scan matches patterns and entropy, like the repository's (ADR 0017): a secret in a shape no rule knows passes; every secret the image runs with comes from Render's environment at run time, never from the build. (R3) The job token can write every package of this repository for the run's length; the token appears in one step, on standard input.

**Sources of this amendment** (read on 2026-12-09): docs.github.com "Workflows" (section "Workflow triggers") and "Events that trigger workflows" (`push`), quoted verbatim above; GitHub Packages' pages on deleting a package version and on a package's visibility, read for the plan and re-read verbatim by the owner before the first tag (N444); Gitleaks v8.30.1 (`dir`, `--max-archive-depth`, `[extend]`), checked by running it.

**How I'd explain this in an interview:** "The image is published by a tag-triggered workflow whose one job is the only thing allowed to write a package. Before it logs in, it scans every layer for secrets, and the first scan taught me something: Docker 29 saves compressed layers, Gitleaks skipped them as binary, and a 28 MB image 'passed' after 20 KB were read. So the scan now unpacks the layers, fails if it read too little, and before each run it must catch secrets planted in a throwaway image, including one in a file deleted in a later layer. A scanner that is never shown a failure is a scanner you cannot trust."

**Περίληψη:** Το image ανεβαίνει στο GHCR από ένα workflow που ξεκινά με tag `image-*` (επιβεβαιώθηκε στα docs ότι τρέχει το workflow του tagged commit, ακόμα κι εκτός `main`). Πριν από κάθε login γίνεται έλεγχος για secrets σε κάθε layer, με Gitleaks pinned by digest. Πρώτα όμως ο έλεγχος πρέπει να πιάσει secrets που φυτεύονται σε ένα δοκιμαστικό image. Βρέθηκε ότι το Docker 29 αποθηκεύει τα layers συμπιεσμένα και το Gitleaks τα προσπερνούσε, γι' αυτό τώρα αποσυμπιέζονται και υπάρχει όριο στα bytes που διαβάστηκαν. Το migrate της Neon τρέχει από το operator machine. Το Actions migrate πάει στο stop 5, ώστε το secret να μένει σε environment μόνο για `main`. Κάθε διεργασία Node γράφει τη μνήμη της κάθε 60 s.

### 2026-12-15: stop 4 closed, what the live service measured and what was decided on it

**Status of this amendment:** the service runs on Render, deployed by hand from the public image by digest (brief, note N445 (11) to (18)). Accepted by the owner when this record is approved. This is the second amendment that the one of 2026-12-09 announced.

- **What it records:** three timed wakes, the memory of the Node processes, the cost of a login, the headers on the live site, the first usage figures, and the four decisions that waited for them: the proxy hop count, `UV_THREADPOOL_SIZE`, whether any part of the start moves after `listen`, and when this work merges. **Unchanged:** D1 to D8, O1 to O4.
- **What it corrects:** the amendment of 2026-12-09 said the container's total memory would be read in Render's Metrics. The free plan does not show them ("Upgrade to any paid compute plan to view application metrics like memory and CPU usage"), so **the container's total on the live instance is not known**; the figure for Caddy is the local one. The same amendment assumed that the branch merges at stop 10; it merges at stop 4's close-out.

Everyday analogy: a shop that closes its shutters when nobody has come for 15 minutes. The first customer rings the bell and waits: the guard wakes up (Render), the staff dress and check their badges (our start), and the door opens only when the guard, who looks every few seconds, sees the light on (the health check). Dressing one second faster does not help if the guard has just looked away.

**The numbers** (2026-12-14, the free instance: 0.1 CPU, 512 MB, Frankfurt; one client machine):

| What | Measured | Where |
|---|---|---|
| A wake, request to answer, three samples | 37.35 s, 37.35 s, 37.35 s (37.348 to 37.354 s where three decimals were kept) | N445 (13), (16), (17) |
| of it, Render bringing the instance up | 9.03, 8.98, 10.59 s | the same |
| of it, our start, the supervisor to `listening` | 26.39, 25.02, 24.98 s | the same |
| of it, waiting for Render's health check | 1.48, 3.31, 1.38 s | the same |
| What Render answers meanwhile | it holds a JSON request; a browser's request was not tried (stop 9b) | N445 (13) |
| One failed login, server time | 495 and 293 ms, one argon2 verification each | N445 (16) |
| Six failed logins at once | 6 of 6 answered 401, 1.3 to 2.5 s on the server, no 503; about 2 a second | N445 (17) |
| API memory (RSS) | about 92 MiB idle, 131 after two logins, 153.8 after the six, then 150.9 | N445 (16), (17) |
| Worker memory (RSS) | 107.5 to 109.9 MiB | the same |
| Caddy memory (RSS), **local only** | 46.6 to 47.7 MiB at rest, at most 54.3 under load | N438 (8) |
| Headers on the page, a script, the CSS, a font, `robots.txt` and an API answer | CSP, HSTS, `no-referrer`, `nosniff`, `noindex` on all six | N445 (16) |
| The CSP browser spec on the live URL | 2 of 2 | N445 (16) |

**The decisions:**

1. **`TRUSTED_PROXY_HOPS=1` (the owner, 2026-12-14).** At no count from 1 to 4 did the key match the client's address as we knew it: the one public address that Cloudflare's trace reported. *(Corrected 2026-12-15, brief N445 (20): this said that no count keyed the limiter on the client's address. The test machine leaves through more than one public address, so the key may still be its own; the choice of 1 does not depend on that, because it rests on the forged probes.)* **Options:** A, try 4 as well (done, no match); B, key on a header that the edge always overwrites (a landing row, security hardening); C (chosen), 1, the last entry, which Caddy writes for its own peer. A forged `X-Forwarded-For` made no key at 1 and none at 4. **The strongest argument against C:** the key is not shown to be the client's address, so visitors may share one (how many is not known, the tests ran from one machine), and then one client could use up the 30 logins per 15 minutes for the others. It fails towards refusing logins, never towards a key that the client chooses; the per-account limit still holds. *(Confirmed 2026-12-18, the amendment of that date: visitors do share one key. A phone on mobile data, the operator machine and GitHub's runner got the same one.)*
2. **`UV_THREADPOOL_SIZE` stays unset: a pool of 4, a gate of 2 (the owner's A, 2026-12-14).** **Options:** A (chosen); B, a pool of 2 and a gate of 1, about 38 MiB less, but one free thread for files and DNS, sooner 503s and a code change; C, a fixed `MALLOC_MMAP_THRESHOLD_`, which would give each buffer back to the system at the price of page faults on every hash (not measured). **The bound:** if each of the 4 pool threads, and the main thread as a margin, keeps one hash's 19.5 MiB, the API stays at or below 92 + 5 x 19.5, **about 190 MiB**; with the worker's 110 and Caddy's 55, **about 355 of 512 MiB**. What was seen is under it: 153.8 MiB live after a burst of six, and at most 175.2 MiB locally under twelve logins at once (N438 (8)). **What the bound rests on:** a thread reuses its buffer instead of keeping a second one. That is plausible and agrees with every run, but it is not proven, and the minute log does not see a peak between two lines. **The strongest argument against A:** nothing raises an alarm if memory grows past the bound.
3. **The start is not reordered: nothing moves after `listen`** (proposed at this close-out). Loading and building the API is 23.1 to 23.8 s of its 25.0 to 26.4 s; the parts that could move take 1.8 to 2.6 s together.

   | Part | Time | Can it move after `listen`? |
   |---|---|---|
   | Loading and building the API | 23.1 to 23.8 s | No: there is no route to serve before it |
   | The identity check | 0.7 to 1.3 s | No: a process that may be connected as the wrong role would answer requests |
   | The argon2 warm-up | 0.6 to 0.8 s | No: until the dummy hash exists, an unknown address could be told from a known one by its login's time |
   | `listen` itself | 0.4 to 0.5 s | Does not apply |
   | The worker's checks and pg-boss's start | 3.7 to 4.3 s | Already outside: the worker serves no request, and the API does not wait for it |

   **Options:** A (proposed), no change; B, move the two checks behind a readiness gate, which saves at most 1.8 to 2.6 s, less than the 3 to 4 s a wake seems to need before it gets shorter (the hypothesis below); C, make the loading itself shorter: start the worker only after the API listens, so that the two stop sharing a tenth of a CPU, or bundle the two apps. C is not a reordering of a safety check and it was not measured: it is a new landing row. **The strongest argument against A:** our start is the largest part of a visitor's wait, and this leaves it as it is.
4. **The merge (the owner, 2026-12-14):** `feat/going-public` goes into `main` at this close-out, as pull request #17, with stops 2, 3, 4, 7 and 9. Every later stop has its own branch and its own pull request.

**Why three wakes took the same time, a hypothesis and not a finding:** the first health check that passed came about 36.5 s after the request in all three, although our start varied by 1.4 s. That fits a check every 5 s counted from the wake. If it is so, a wake gets shorter in steps of 5 s, and only when the app is ready about 3 to 4 s sooner. The checks before `listening` leave no log line, so it is inferred; Render's documentation, or a wake after a shorter start, would settle it.

**The free plans' limits, with the first figures** (the owner's readings of 2026-12-14 and 2026-12-15, N445 (18)):

| Plan | Used | Limit | What it suggests |
|---|---|---|---|
| Render, instance hours | 2.7 h (2026-12-14; the page showed 0.38 h a day later, which contradicts it and the service's own logs, and is not explained) | 750 a month | not the limit that matters |
| Render, bandwidth | 51 MB (2026-12-14), 69 MB (2026-12-15) | 5 GB a month | **the first to run out:** 19 to 26 MB for each hour awake, nearly all of it traffic that the service itself starts, so about 195 to 270 hours awake a month |
| Neon, compute (0.25 CU) | 0.92 CU-hours since 2026-12-07 (0.87 on another of its pages) | 100 a month | about 0.33 CU-hours for each hour awake, so about 300 hours |
| Neon, storage and transfer | 0.07 GB, 0.04 GB | 1 GB, 5 GB (N432) | far from both |
| GitHub | $0 due; $3.01 of use, all of it discounted | $12.00 of compute included | no cost |

These come from one day of tests, with setup traffic in them: an order of magnitude, not a forecast. A wake that serves one request keeps the service up for about 15.5 minutes, so the bandwidth pays for roughly 750 to 1,000 wakes a month. **What follows:** the decision against an uptime monitor (the amendment of 2026-12-04) has a second reason: a service awake all month would need three to four times the bandwidth. What the service sends is not known (the worker's polling of the database is the likely part: three queues, every 2 seconds); measuring it, and whether a longer interval is worth it, is a landing row, and stop 8 reads the usage after a week of traffic.

**Not measured, stated:** the container's total memory and Caddy's on the live instance; a browser's view of a wake; a 503 from a full gate on the live site (seen locally, N438 (8); the web client's message for it is tested); the hosted journey with an account (no account exists until stop 6); why the very first start was slow (an open observation, N445 (11)); wakes at other hours, since all three were on one afternoon.

**Required tests of this ADR met here:** the security headers on the live page, assets and fonts; a forged `X-Forwarded-For` that moves no rate-limit key. Beyond the list: the CSP in a real browser on the live URL, and a cross-site login refused (403) for a foreign `Origin` and for `Sec-Fetch-Site: cross-site`. All were run by hand once; a committed live smoke configuration is stop 5's landing row.

One wake, with the measured times (source: [docs/diagrams/0016-wake-timeline-sequence.mmd](../diagrams/0016-wake-timeline-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, going-public stop 4 (2026-12-15, notes N445 (13), (16), (17) and (18)): one request that wakes the sleeping service, with the times of three wakes measured on 2026-12-14.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-15: stop 4 closed".
%% Times count from the moment the request left the client. The client's clock and Render's are two clocks, so only the total and our own start are exact.
sequenceDiagram
    autonumber
    participant U as Client (a JSON request)
    participant R as Render edge
    participant S as Supervisor (Caddy, API, worker)
    participant N as Neon
    U->>R: GET /api/health, the service asleep for 15 minutes or more
    Note over U,R: the edge HOLDS the request, no wake page for JSON (a browser's request is checked in stop 9b)
    R->>S: bring the instance up, 9.0 to 10.6 s
    par the API, 25.0 to 26.4 s to listening
        S->>S: load and build the app, 23.1 to 23.8 s, about 90% of the start
        S->>N: the identity check, 0.7 to 1.3 s, wakes the database
        N-->>S: saas_runtime, both timeouts set
        S->>S: the argon2 warm-up 0.6 to 0.8 s, then listen 0.4 to 0.5 s
    and the worker, on the same tenth of a CPU
        S->>S: load 21.1 to 21.4 s, its identity check, the mail key check, pg-boss, started at 25.1 to 25.4 s
    end
    R->>S: the first health check that passes, at about 36.5 s in all three wakes
    R->>S: the held request, 0.4 to 0.6 s later
    S-->>R: 200, under 1 ms in the API
    R-->>U: 200 after 37.35 s, 37.35 s and 37.35 s
    Note over R,S: Hypothesis, not verified: the checks run every 5 s from the wake, so a start 3 to 4 s shorter would save 5 s and a smaller saving nothing
```

This stop also updated the living sources `0016-stop-order.mmd`, `0016-landing-wake-sequence.mmd`, `0016-deployment-topology.mmd` and `0016-one-origin-request-sequence.mmd`; their current copies are in the brief.

**Sources of this amendment:** the service's own logs of three wakes, saved by the owner outside the repository (they hold Render's identifiers, which are not copied here); the owner's readings of Render's, Neon's and GitHub's usage pages; N438 (8) for the local memory figures.

**How I'd explain this in an interview:** "I measured the live service before deciding anything about it. Three cold starts took 37.35 seconds each, to the hundredth, although our own start varied by more than a second. That told me the wait is set by the host's health-check cycle, so shaving half a second would buy nothing; I wrote that down as a hypothesis, with what would prove it wrong. The same habit corrected two assumptions: none of the hop counts I tried gave a key that matched my own address, and I later found that my machine leaves through more than one public address, so that comparison could not prove whose address it was; I chose the setting no forged header could move, and wrote down what it may cost; and the limit to watch on the free plan is bandwidth, not the 750 hours everyone quotes."

**Περίληψη:** Τρία ξυπνήματα μετρήθηκαν στο ζωντανό site και πήραν 37,35 s το καθένα: 9–10,6 s το Render, 25–26,4 s η εκκίνησή μας, και το υπόλοιπο η αναμονή για το health check. Αποφάσεις: `TRUSTED_PROXY_HOPS=1` (κανένας client δεν διάλεξε το κλειδί του στα τεστ, αλλά ίσως κάποιοι επισκέπτες μοιράζονται ένα όριο· η αιτία δεν έχει βρεθεί)· το `UV_THREADPOOL_SIZE` μένει ως έχει, με άνω όριο περίπου 355 από τα 512 MiB· τίποτα δεν μετακινείται μετά το `listen`, γιατί το 90% του χρόνου είναι η φόρτωση του κώδικα και οι έλεγχοι ασφαλείας πρέπει να προηγούνται· το branch γίνεται merge τώρα. Στο δωρεάν πλάνο, το πρώτο όριο που θα εξαντληθεί φαίνεται να είναι το bandwidth και όχι οι 750 ώρες. Δεν μετρήθηκε η συνολική μνήμη του container, γιατί το Render τη δείχνει μόνο σε πληρωμένα πλάνα.

### 2026-12-15: stop 5, continuous deployment from main

**Status of this amendment:** the plan and the decisions D1 to D8 below were approved by the owner on 2026-12-15, with two refinements. The code is built on `feat/continuous-deployment` (brief, note N446). **Nothing of it has run on GitHub when this is written:** no environment, no key and no required check exists yet. The first real deploy, the rollback proven live and what they show are recorded after they happen. *(The first deploy: the amendment "2026-12-18: stop 5, deploy 1, and the shared key confirmed".)*

- **What it adds:** a merge to `main` deploys itself after a green CI; the migration runs from Actions, and only when there is one; a smoke test over the internet; the previous image put back by itself when that fails; a weekly audit of the production dependencies.
- **What it corrects:** the amendment of 2026-12-07 and note N430 say that a Render API key is limited only by workspace. Render now offers permissions per resource (its documentation, read 2026-12-15), so the key here has one: **Deploys: Run**, which includes reading deploys. It still covers every service of the workspace. And this ADR's deploy diagram had the smoke test use a demo session and a forged `X-Forwarded-For`: the demo does not exist before stop 6, and the forged header was settled by hand in stop 4, so both are gone from it.
- **Unchanged:** the host, the database, the image and the publisher's own rules.

Everyday analogy: a theatre that changes the set between two performances. The stagehands bring the new set in a sealed crate with a number on it (the digest), and nobody touches the stage until the crate was checked (CI, the secret scan). If the building itself needs work (the database), the owner signs for it first. Someone then sits in the audience and looks (the smoke test). If it looks wrong, twice, the old crate, still backstage, goes up again.

**The decisions** (all eight: the owner, 2026-12-15, option A each):

| | Chosen | Rejected | The strongest argument against the choice |
|---|---|---|---|
| **D1**, the tag `image-*` | Kept: it publishes and never deploys. One file, `publish-image.yml`, writes packages, and `deploy.yml` calls it | Remove it; let a tag deploy too | Two ways into the registry to guard |
| **D2**, the trigger | A workflow of its own that starts when CI has completed (`workflow_run`), so `ci.yml` holds no secret | A last job inside `ci.yml` | It exists only once it is on `main`: the merge is its first real run |
| **D3**, a failed smoke test | The previous digest goes back by itself, and the run is red. **The owner's refinement: the smoke test must fail twice, 30 seconds apart** | Stop and tell the owner | Two failures can still be a network's, and then a good release is undone |
| **D4**, documents only | No deploy when only `.md` and `.mmd` files changed since the live image's commit; if unsure, deploy | Deploy every push | One more rule that could skip wrongly |
| **D5**, TLS in `ops` | Every database URL of every command carries `sslmode=verify-full`, except for this machine (127.0.0.1, localhost, ::1) | Only when `NODE_ENV=production` | A tunnel that listens on localhost goes unchecked |
| **D6**, a migration the old version cannot survive | A test refuses it, so it is split into two releases (expand, then contract). What cannot be split stops the pipeline before the database is touched | Leave it to the review | A check of the text misses some unsafe changes |
| **D7**, required checks | CI's six jobs, with the owner on the bypass list | No bypass (documents would need pull requests too, against rule 13); none | The owner can still push past a red check, although a red `main` never deploys |
| **D8**, comparing Neon's grants with the manifest | Deferred to stop 8 | Build it now | A drift stays unseen until then |

**Who approves, and when (the owner's second refinement).** The job that migrates is bound to the environment `production-database`, whose required reviewer is the owner, for good. It runs only when the release changes something `ops migrate` applies. Any other release deploys without waiting for anybody: **the merge is the approval.**

**How "adds a migration" is decided.** Not from the last push but from what is live: the plan asks Render for the live digest, reads from the registry which commit that image was built from, and compares the two commits' files with `git diff`. A migration that was merged but never went live therefore still counts. The inputs are the folder `packages/db/drizzle/` **and the six source files the command is made of**, because `ops migrate` applies more than SQL: pg-boss's schema, the job queues and schedules, the runtime role's grants on them, and the audit partitions. A worker whose queue is missing does not start, so a new queue without this job would be a broken release. A test computes the six files from the imports of `migrate.ts` and fails when the list is out of date. If the live commit cannot be read, the job runs and waits.

**What stops a release before anything is touched:**

1. **Another version of pg-boss.** It starts only on exactly its own schema version, so after such a migration neither the running version nor a rollback could start its worker. That release is planned: migrated by hand, then deployed by hand with `forward_only`, which switches the automatic rollback off.
2. **A contraction that comes too early.** A migration that takes something away starts with the line `-- contract-after: <commit>`, the oldest version that works without it. The plan stops unless the live version holds that commit, and refuses a rollback by hand to a version that does not.

The whole decision (source: [docs/diagrams/0016-deploy-decision-flowchart.mmd](../diagrams/0016-deploy-decision-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, going-public stop 5 (2026-12-15, note N446): what a deploy run decides before it builds or touches anything (tools/src/deploy/plan.ts).
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-15: stop 5".
    start(["CI completed on main, or a start by hand with a digest"])
    start --> how{"How did it start?"}

    how -->|"CI completed"| gate{"Green, a push, this repository,<br/>and still the tip of main?"}
    gate -->|"no"| nothing["Nothing happens"]
    gate -->|"yes"| known{"Is the live image's commit known?<br/>(its revision label on GHCR)"}
    known -->|"no"| careful["Deploy, and run ops migrate<br/>after the owner's approval: never a guess"]
    known -->|"yes"| docs{"Did anything but .md and .mmd change<br/>between the two commits?"}
    docs -->|"no"| skip["No deploy"]
    docs -->|"yes"| boss{"Another pg-boss version?"}
    boss -->|"yes"| stop["STOP, red, nothing changed.<br/>pg-boss: a planned forward-only release.<br/>A contraction: first release the commit it names"]
    boss -->|"no"| contract{"A migration that takes something away,<br/>and the live version does not hold<br/>the commit it names?"}
    contract -->|"yes"| stop
    contract -->|"no"| adds{"Did anything ops migrate applies change?<br/>packages/db/drizzle/, or the six files<br/>the command is made of"}
    adds -->|"yes"| review["Deploy, with ops migrate first,<br/>after the owner's approval"]
    adds -->|"no"| free["Deploy, waiting for nobody"]

    how -->|"by hand"| forward{"forward_only?"}
    forward -->|"yes"| only["Deploy with no schema check<br/>and no automatic rollback"]
    forward -->|"no"| schema{"Both commits known, the same pg-boss version,<br/>and no contraction the target cannot live with?"}
    schema -->|"no"| stop2["STOP, red, nothing changed"]
    schema -->|"yes"| back{"An older commit of the live one?"}
    back -->|"yes"| rollback["Deploy it: a rollback by hand,<br/>never undone automatically"]
    back -->|"no"| needs{"Does it need a migration?"}
    needs -->|"yes"| stop2
    needs -->|"no"| byhand["Deploy it, with the full smoke test<br/>and the automatic rollback"]
```

**Who holds what:**

| Job | Environment | Secret | Third-party code in it |
|---|---|---|---|
| gate | none | none | none |
| plan, deploy, rollback | `production-deploy`, `main` only | the Render key and the service id | none: one file run by Node with no install, importing only Node's own modules |
| image | none | the job's own token, `packages: write` | the dependencies, for the scan |
| migrate | `production-database`, `main` only, the owner's approval | the migration role's URL | the image that was just scanned |
| smoke, restored | none | none | the dependencies, and Chromium in `smoke` |

The rule behind the table: **a job that is given a deploy secret installs nothing, and a job that installs something is given no deploy secret.** Two exceptions, stated: the image job installs the dependencies and also holds its own registry token, which only its last step is given; and the migrate job runs our own image, dependencies included, because that is the program it is there to run. The repository is public and so are its run logs, so the Render client prints statuses and codes, never the key, the service id or an answer's body, and `ops` now cuts the database's host name and every address out of its error messages.

**One deploy** (source: [docs/diagrams/0016-deploy-sequence.mmd](../diagrams/0016-deploy-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, going-public stop 5 (2026-12-15, note N446): continuous deployment from main to Render, as built in .github/workflows/deploy.yml. Not run yet when this was drawn.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-15: stop 5".
%% The 2026-12-01 version (Northflank jobs) stays only in ADR 0016's Diagram section. Which release deploys, migrates or stops: 0016-deploy-decision-flowchart.mmd.
sequenceDiagram
    autonumber
    participant M as main (a merged pull request)
    participant CI as CI (six jobs, no secrets)
    participant D as Deploy workflow (one at a time)
    participant O as Owner (reviewer of production-database)
    participant G as GHCR (a public package)
    participant N as Neon
    participant H as Render
    M->>CI: push to main
    alt a job is red, or the run is of a pull request or a fork
        CI-->>D: the gate says no, nothing is read and nothing deployed
    else all green, and the commit is still the tip of main
        CI->>D: completed, with the commit SHA
        D->>H: plan: which digest is live? (production-deploy, key with Deploys: Run only)
        D->>G: plan: which commit was that image built from? (its revision label, no credential)
        D->>D: plan: compare the two commits: only docs, or a stop, ends here with nothing changed
        D->>G: image: build that commit, scan every layer for secrets, push, hand back the digest
        opt the release changes something ops migrate applies
            D->>O: migrate: wait for approval
            O-->>D: approved, and only now is the migration URL released to the job
            D->>N: ops migrate from that digest, over verify-full
        end
        Note over D,H: a failed build, a failed migration or a refusal stops here, the running version untouched
        D->>H: deploy: run this digest (imageUrl, Render API)
        H->>H: start, the startup identity check, the mail key check, the health check
        D->>H: read the deploy every 10 s until it is live with that digest
        D->>H: smoke: the page, its assets, robots.txt, health, sign-up off, the headers, two CSRF refusals, the CSP in Chromium
        alt failed, and failed again 30 s later, or the deploy itself failed
            D->>H: rollback: run the previous digest (imageUrl, not Render's rollback endpoint, N430)
            D->>H: restored: what every version must do, without a browser
            D-->>M: red, GitHub emails the owner
        else passed
            D-->>M: deployed
        end
    end
    Note over D,N: Expand, then contract: a migration must work with the version before it, because a rollback never touches the database
```

**The check of what was put back is narrower on purpose.** After a rollback the service runs an older version, which may rightly differ from today's exact values (a header's text, the bytes of `robots.txt`). So `restored` checks what every version must do: it answers, sign-up is off, the five headers are there, crawlers are kept out, the two CSRF refusals work. It does not repeat the browser's check.

**What this does not do, stated:**

- **The smoke test logs nobody in.** It cannot see a broken login; the demo account of stop 6 can close that.
- **A run that waits for approval holds the queue.** A rollback by hand has to wait behind it, so reject the waiting run first.
- **Cancelling a run stops it where it is,** without a rollback.
- **A release that fails stays the newest on `main`.** The next push deploys it again unless it fixes or reverts it.
- **The scan of migrations reads text.** It does not see how long a statement locks a table, nor whether a change of data is right.
- **The months of audit partitions are no longer topped up by every deploy,** since most deploys do not migrate. The last `ops migrate` made six months; the scheduled `ops audit-partitions` (stop 8) has to be running before they are used up. It needs the same secret, and an environment with a required reviewer would make a scheduled run wait for a person: stop 8 decides where that URL lives.

**Required tests of this ADR met here, in the code:** every point of the table and of both diagrams, with negative controls; the conditions of all eight jobs run over every way a deploy can go; 33 mutations of the code, each caught. **Not shown yet:** anything that only GitHub or Render can show (the environments, the approval, a pull request that cannot read a secret, a deploy, a rollback).

**Sources of this amendment, read on 2026-12-15:** GitHub's documentation on `workflow_run`, reusable workflows, environments and required reviewers, and concurrency; Render's on API keys and their permissions and on its deploys API; pg-boss 12.38.0's own code for the schema check.

**How I'd explain this in an interview:** "A merge to main deploys itself, but the interesting part is what can stop it. Before anything is built, a small script asks what is live right now, which commit that image came from, and what changed since. If nothing touches the database, it just ships. If something does, I have to approve it, and only then does the job get the database URL. The database is never rolled back, so every migration has to work with the version before it; a test refuses one that doesn't, and the one dependency that breaks that rule, the job queue's own schema, stops the pipeline instead of surprising it. After the deploy, a smoke test looks at the real site from outside; if it fails twice, the previous image goes back by itself. And the key that can deploy is only ever given to one small file with no dependencies."

**Περίληψη:** Κάθε merge στο `main` με πράσινο CI κάνει μόνο του deploy. Πρώτα ένα μικρό script βρίσκει ποιο commit τρέχει τώρα live και τι άλλαξε από τότε: αν άλλαξαν μόνο docs, δεν γίνεται deploy· αν δεν αλλάζει τίποτα στη βάση, το deploy προχωρά χωρίς αναμονή· αν υπάρχει migration, περιμένει την έγκριση του owner. Μετά το deploy ένα smoke test ελέγχει το δημόσιο site, και αν αποτύχει δύο φορές επιστρέφει αυτόματα η προηγούμενη έκδοση. Η βάση δεν γυρίζει ποτέ πίσω, άρα κάθε migration πρέπει να δουλεύει και με την προηγούμενη έκδοση· η αναβάθμιση του pg-boss δεν το επιτρέπει, γι' αυτό σταματά τη διαδικασία και γίνεται προγραμματισμένα. Τίποτα από αυτά δεν έχει τρέξει ακόμα στο GitHub.

### 2026-12-18: stop 5, deploy 1, and the shared key confirmed

**Status of this amendment:** what the first automatic deploy showed (brief, note N446 (18)), and one finding it confirmed. Nothing in the decisions D1 to D8 changes. The rollback is still to be shown live. *(Later the same day: the automatic rollback shown live by the drill, and a gap found in the forward-only path, a digest the registry does not hold; brief, note N446 (19) and (20).)*

- **Deploy 1 went as the amendment of 2026-12-15 describes.** The merge of pull request #18 (`5e687d7`) passed CI on `main`; the deploy run then checked the commit, published the image, skipped `ops migrate` (no release input changed since the live commit), deployed the digest and ran the smoke test, green at the first attempt, with no rollback: 10 minutes 7 seconds from the merge. The live image is `sha256:698ffe99…e9b3`.
- **The finding, confirmed:** the API does not see the visitor's address. A phone on mobile data, the operator machine and GitHub's runner all got the same pseudonym in the log, so every visitor reaches the API as one address in front of the service, most likely Render's edge. Decision 1 of the amendment of 2026-12-15 (`TRUSTED_PROXY_HOPS=1`) named this as its strongest argument against; it is now a fact, not a risk. **The impact:** one client can use up the per-address login limit, 30 per 15 minutes, for everyone, and the other per-address limits are shared the same way. Nothing is exposed, and the per-account limit still holds.
- **Decided by the owner (2026-12-18):** find the real client address before stop 6, whose public demo opens logins to anyone. The first steps are in the brief's landing row "Key the rate limit on a client address the edge always overwrites": a temporary diagnostic that logs the pseudonym of each candidate address header, the phone test again, a spoofing test, Caddy's trusted proxies, then trust only that header, with a forged-header test. Which header, and how it is trusted, is a decision with options of its own, not made here.

Everyday analogy: a building's visitor book that records who came in. It turns out every line says "the doorman", because the doorman signs everyone in. Nobody's private details leak, but a limit of "thirty visits per person" is now thirty visits for the whole street, and one rude visitor can use them all up.

One request on the public site (source: [docs/diagrams/0016-one-origin-request-sequence.mmd](../diagrams/0016-one-origin-request-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016: one request on the public site, as planned (D6, note N418). The hop count is measured in stop 4, not assumed.
%% Updated 2026-12-14 (going-public stop 4, note N445 (12)): measured on Render, no count from 1 to 4 keyed a known client, so TRUSTED_PROXY_HOPS is 1.
%% Corrected 2026-12-15 (note N445 (20)): the client was known by one of its public addresses only, so whose address the key is stays open.
%% Updated 2026-12-18 (going-public stop 5, note N446 (18)): every visitor gets the same key, confirmed by the phone test; finding the real client address comes before stop 6.
sequenceDiagram
    autonumber
    participant B as Browser
    participant I as Host ingress
    participant C as Caddy (API container)
    participant A as API (Node)
    participant DB as PostgreSQL
    B->>I: GET /projects (a page of the SPA)
    I->>C: same request, X-Forwarded-For client
    C-->>B: index.html with CSP, HSTS, Referrer-Policy no-referrer, no-cache
    B->>I: POST /api/organizations/:id/projects with Origin, Sec-Fetch-Site same-origin, X-CSRF-Token, cookie __Host-sid
    I->>C: X-Forwarded-For client
    Note over C: trusted_proxies private_ranges: a peer's X-Forwarded-For is kept only if the peer is trusted, otherwise ignored (Caddy docs), and what Render's ingress sends and from where is not documented
    C->>A: POST /organizations/:id/projects (the /api prefix stripped)
    Note over A: TRUSTED_PROXY_HOPS is 1, the entry Caddy writes for its peer, which no client chose in the tests of stop 4. It is not the visitor's: a phone on mobile data, the operator machine and GitHub's runner got the same key (2026-12-18), so every visitor shares the per-address limits. Finding the real client address is a landing row, before stop 6
    A->>A: CSRF layer 1 (same-origin only), session, layer 2 token, membership and permission
    A->>DB: the write as saas_runtime, in one transaction with its audit event
    DB-->>A: committed
    A-->>B: 201 through Caddy and the ingress
    Note over B,A: Separate app and api subdomains were rejected: the browser would send Sec-Fetch-Site same-site, which layer 1 refuses (ADR 0013 D3, note N417 R1)
```

**How I'd explain this in an interview:** "The first automatic deploy worked, but I had also planned a small test for an open question: whose address does the rate limiter actually see? I opened a page from my phone on mobile data and sent a request from my laptop, and compared the two pseudonyms in the log. They were the same, and so were the requests from GitHub's servers. So the per-address limit was really one limit for everyone. It leaks nothing, and the per-account limit still protects each account, but anyone could block logins for everyone. I recorded it as a confirmed finding and put the fix before the public demo."

**Περίληψη:** Το πρώτο αυτόματο deploy πέτυχε όπως είχε σχεδιαστεί: χωρίς migration, με πράσινο smoke test από την πρώτη προσπάθεια και χωρίς rollback, σε περίπου 10 λεπτά από το merge. Το τεστ με το κινητό επιβεβαίωσε ένα εύρημα: το API δεν βλέπει τη διεύθυνση του επισκέπτη, και όλοι οι επισκέπτες, ακόμα και το GitHub, παίρνουν το ίδιο κλειδί. Άρα το όριο ανά διεύθυνση στο login είναι κοινό για όλους, και ένας επισκέπτης μπορεί να μπλοκάρει το login όλων. Δεν διαρρέουν δεδομένα και το όριο ανά λογαριασμό ισχύει. Η πραγματική διεύθυνση του επισκέπτη πρέπει να βρεθεί πριν από το δημόσιο demo.

### 2026-12-18: stop 5b, the real client address, and a manual deploy that refuses an unknown digest

**Status of this amendment:** decided by the owner on 2026-12-18 and built on `fix/client-address-and-forward-only` (brief, note N447). **Not live until its pull request is merged and deployed.** *(Merged as `5073c69`, pull request #20, and deployed by Deploy #7 on 2026-12-19; two visitors shown to get two keys on 2026-12-22; brief, note N447 (6).)* The diagnostic that the decision rests on ran live once, on a throwaway image, and the previous image was put back the same hour. Two fixes before stop 6's public demo, the landing rows "Key the rate limit on a client address the edge always overwrites" and "`forward_only` must not deploy a digest that this repository's registry does not hold".

- **What it adds:** the API keys the rate limiter, and names the client in its log, by `CF-Connecting-IP` when, and only when, the request came through Cloudflare and Render's proxy; Cloudflare's IP ranges pinned in the repository; a smoke check, in both modes, that the edge refuses a client's own `CF-Connecting-IP`; a manual deploy that stops on a digest whose commit is not known, with or without `forward_only`.
- **What it corrects:** (1) the amendment of 2026-12-18 above said every visitor reaches the API "as one address in front of the service, most likely Render's edge". The shared key is **Caddy's peer, Render's proxy reaching Caddy on the IPv6 loopback (`::1`)**. (2) Stop 4's range test (N445 (12)) searched the private ranges but not 127.0.0.0/8 or `::1`, so "key A is in none of them" fits loopback. (3) The first reading of this stop (N447 (1), b1) said that Caddy drops Render's `X-Forwarded-For` because its peer is outside `private_ranges`. It does not: the peer is loopback, which `private_ranges` trusts, so Caddy keeps the header and appends its peer. (4) The owner's design said that "a bypass of Cloudflare, a changed hop count or outdated ranges all degrade to the shared key, never to a client-chosen one". The last two hold; a bypass holds only for one that comes from outside Cloudflare (the strongest argument against, below).
- **Unchanged:** `TRUSTED_PROXY_HOPS=1`, the Caddyfile, every Render setting; the limits and the per-account key; D1 to D8 of the amendment of 2026-12-15. No deploy beyond the merge's.

Everyday analogy: a parcel passes three post offices, and each one stamps the label on the right. The sender can draw fake stamps on the left before posting it, so the left end proves nothing. The first office, Cloudflare, also prints its own "sent by" label and turns away a parcel that already carries one. We read that label, but only on a parcel whose last two stamps are the ones we expect: our own doorman's (loopback), and, two places before it, one of Cloudflare's offices. Any other parcel is filed under "the street", as every parcel was before.

**What the live service showed** (one diagnostic image, 2026-12-18 13:00 to 13:13 UTC, N447 (2); every value seen only as a keyed pseudonym and an address class, never written):

| `X-Forwarded-For` at the API, left to right | Phone (mobile data) | This machine | GitHub's runner | What it is |
|---|---|---|---|---|
| 1, public | its own | its own | its own | the client; a value the client sends is kept, to its left |
| 2, public | changes per request | changes per request | changes per request | in Cloudflare's published IPv4 ranges, all 11 values (checked in the process) |
| 3, private | shared | shared | shared | Render's internal proxy |
| 4, loopback (`::1`) | the same for all | the same for all | the same for all | Caddy's peer: **the key every visitor shared** |

`CF-Connecting-IP` and `True-Client-IP` held the client's own address, different for the phone and this machine; `X-Real-IP` never arrived. Render's health checks come from a private peer straight to Caddy, with no `X-Forwarded-For` and no Cloudflare header. **Forged one at a time:** `X-Forwarded-For` was kept on the left; `CF-Connecting-IP` was refused by the edge with a 403 that carried none of our headers, and never reached the API; `True-Client-IP` was overwritten with the client's address; `X-Real-IP` was dropped.

**The options** (the owner, 2026-12-18):

| | Option | The strongest argument against it |
|---|---|---|
| **A (chosen, made fail-safe by the owner)** | `CF-Connecting-IP`, believed only when the socket and Caddy's peer are loopback and the entry third from the right is in Cloudflare's pinned ranges; otherwise today's key | Below |
| B | `True-Client-IP`, the same way | It is overwritten, not refused, so no check from outside can see it; Cloudflare adds it only on an Enterprise zone with a setting Render controls, and "If you do not add this header, its value can be spoofed to any value" (Cloudflare) |
| C | Count from the right: `TRUSTED_PROXY_HOPS=4`, a Render setting and no code | The fragile count the landing row warned about: one hop fewer and the key is what the client wrote; stop 4's key at 2 hops does not match today's chain, so the count may not be stable |
| D | Keep the shared key | On the public demo, one client can refuse every login for everyone |

**The rule, as built** (`apps/api/src/client-address.ts`, the flowchart below). `request.clientAddress` is `CF-Connecting-IP` when all four hold: the socket is loopback (Caddy); the last `X-Forwarded-For` entry, which Caddy writes for its own peer, is loopback (`127.0.0.0/8` or `::1`: Render's proxy); the entry third from the right, the hop that delivered the request to Render's proxy, is in the pinned ranges; and the header holds exactly one address. Otherwise it is `request.ip`, today's key. Without `TRUSTED_PROXY_HOPS` (development, most tests) no header is believed, as before. The limiter's address key and the log's `clientKey` both read it (the log through `clientAddressOf`, which is `request.ip` in an app that does not install it, such as the Stripe spike's), and a tools test refuses `request.ip` anywhere else in the API. The check runs in the API, not in Caddy: Caddy cannot compare a position in the header with a list of ranges, and the API's header ends with Caddy's own entry, which is why the Cloudflare hop is third from the right there and second in the header Caddy receives.

**The pinned ranges** (`packages/shared/src/cloudflare-ranges.ts`): 15 IPv4 and 7 IPv6 ranges, copied from `https://www.cloudflare.com/ips-v4` and `ips-v6` on 2026-12-18 at 13:29 UTC; Cloudflare's page said "Last updated: Sep 28, 2023". A range Cloudflare adds later is not trusted until it is copied, so its visitors fall back to the shared key. Comparing the copy with Cloudflare's list is a landing row.

**The strongest argument against A, and why the owner accepts it.** Cloudflare's own reference says: "A connection from a Cloudflare IP address does not prove that a request passed through your zone or its security rules. Cloudflare IP ranges are shared across customers", and "For Worker subrequests to destinations not proxied by Cloudflare, the Worker can set or overwrite `CF-Connecting-IP`." So an attacker with a Cloudflare Worker of their own, **and** a direct path to Render's load balancer that does not pass through Render's Cloudflare zone, could arrive from a Cloudflare address with a `CF-Connecting-IP` of their choice and pass every check. Render documents no such path and does not document Cloudflare at all; whether it exists is not known, and it was not tested (that would need a Worker). **Accepted by the owner (2026-12-18) because:** today anyone can refuse every login, with certainty; afterwards only that attacker could, and only to escape the per-address limit or to fill the counter of an address they already know; the per-account limit still holds; nothing is exposed; and the full fix, an authenticated connection from Cloudflare to the origin (Cloudflare recommends mutual TLS or a Tunnel), is Render's to configure, not ours.

**The owner's overclaim, corrected:** a bypass degrades to the shared key when it comes from outside Cloudflare's ranges (the third entry is then not Cloudflare's) or does not pass through Render's proxy (Caddy's peer is then not loopback). A bypass from inside Cloudflare's ranges, the Worker case, does not.

**What the smoke test can and cannot check** (the owner: yes, in both modes). It sends `GET /api/health` with a TEST-NET `CF-Connecting-IP` and passes only on a 403 without our `Content-Security-Policy`, which Caddy puts on every answer of ours: the edge, not our origin, refused it. That is the property option A rests on, and it belongs to the edge, not to the image, so it is checked after a rollback too. It cannot see the key: it has no database and no log, and the Render key can only deploy. The key is shown in the suite (below) and, once, live at the merge's deploy.

**`forward_only`** (the landing row; the owner's a1, 2026-12-18): a manual deploy now first needs the digest's commit label, of a commit the clone holds, with or without `forward_only`; only then does `forward_only` skip the schema checks. It still switches the automatic rollback off. Mutations: the check removed, the label without the clone, the check only without `forward_only` (the old behaviour): each caught.

**Not shown, stated:** the Worker case (above); whether Cloudflare's 403 for a client's `CF-Connecting-IP` is documented (it is not, in the pages read; it was observed, and the smoke test now watches it); the IPv6 ranges were not searched against the log (no value needed them); the key on the live service after the fix, until the merge's deploy and its phone test; what Render's inbound IP rules match (they need a paid plan).

**Required tests of this decision, in the code:** the rule's every branch with negative controls (`apps/api/test/client-address.test.ts`, 26 tests: IPv4 and IPv6 loopback, a mapped loopback, an IPv6 Cloudflare hop and client, entries the client wrote, one hop fewer and one more, no socket, a non-loopback peer, a hop outside the ranges or with a port, no header, an empty, malformed or repeated header, no proxy declared, and an app with the API's logger but not the decorator, whose log names today's key and whose request is still answered); the limiter through the real API on a real database (two visitors get two counters, each keyed on its own header; with a hop that is not Cloudflare's, every header shares one counter, Caddy's peer); the image check through the real Caddy (from loopback over `127.0.0.1` and over `::1`, the header's address; through a hop that is not Cloudflare's, Caddy's peer; from a peer that is not loopback, never the header's); the tools test that refuses `request.ip` outside `client-address.ts`; the smoke check and its negative controls. Each branch's mutation caught (N447 (3)).

**Sources, read on 2026-12-18:** Render, `render.com/docs/web-services` ("Render forwards inbound requests to your web service at this port (it is not _directly_ reachable via the public internet)"), `render.com/docs/private-network` ("Free web services can _send_ private network requests, but they can't _receive_ them"), `render.com/docs/inbound-ip-rules` (paid plans only, public connections only); Cloudflare, `developers.cloudflare.com/fundamentals/reference/http-headers/` (the quotes above, and "`CF-Connecting-IP` provides the client IP address connecting to Cloudflare to the origin web server"), `www.cloudflare.com/ips/`; Caddy 2.11.9's behaviour shown locally (a trusted peer's `X-Forwarded-For` is appended to; an untrusted peer's is replaced); the diagnostic's log, saved by the owner outside the repository, read only through a script that printed labels.

Which address keys the limiter (source: [docs/diagrams/0016-client-address-flowchart.mmd](../diagrams/0016-client-address-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, going-public stop 5b (2026-12-18, note N447): which address keys the rate limiter and names the client in the log (apps/api/src/client-address.ts).
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-18: stop 5b".
    %% What the live service delivers (measured 2026-12-18): X-Forwarded-For is client, Cloudflare's hop, Render's proxy, then Caddy's peer, Render's proxy on ::1.
    start(["A request reaches the API"]) --> proxy{"Is TRUSTED_PROXY_HOPS set?<br/>(always in production)"}
    proxy -->|"no: development, most tests"| socket["request.ip: the socket's address,<br/>no header believed"]
    proxy -->|"yes"| caddy{"Is the socket loopback?<br/>(Caddy, in this container)"}
    caddy -->|"no"| today["Today's key: request.ip, the last<br/>X-Forwarded-For entry (Caddy's peer),<br/>shared by everyone it stands for"]
    caddy -->|"yes"| render{"Is the LAST X-Forwarded-For entry loopback?<br/>(Caddy's peer: Render's proxy, on ::1)"}
    render -->|"no: a health check, or a request<br/>that bypassed Render's proxy"| today
    render -->|"yes"| cf{"Is the entry THIRD from the right<br/>in Cloudflare's pinned ranges?<br/>(the hop that delivered to Render's proxy)"}
    cf -->|"no: another hop count, a range Cloudflare added later,<br/>a bypass from outside Cloudflare"| today
    cf -->|"yes"| one{"Does CF-Connecting-IP hold<br/>exactly one address?"}
    one -->|"no"| today
    one -->|"yes"| client["CF-Connecting-IP: the client's own address,<br/>a counter of its own"]
    edge["The edge refuses a client's own CF-Connecting-IP with a 403 before our origin;<br/>the smoke test checks it at every deploy, in both modes.<br/>Not excluded, and accepted by the owner: a Cloudflare Worker<br/>with a direct path to Render's load balancer could choose its key"]
    client -.- edge
```

One request on the public site, as measured (source: [docs/diagrams/0016-one-origin-request-sequence.mmd](../diagrams/0016-one-origin-request-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016: one request on the public site, as planned (D6, note N418). The hop count is measured in stop 4, not assumed.
%% Updated 2026-12-14 (going-public stop 4, note N445 (12)): measured on Render, no count from 1 to 4 keyed a known client, so TRUSTED_PROXY_HOPS is 1.
%% Corrected 2026-12-15 (note N445 (20)): the client was known by one of its public addresses only, so whose address the key is stays open.
%% Updated 2026-12-18 (going-public stop 5, note N446 (18)): every visitor gets the same key, confirmed by the phone test; finding the real client address comes before stop 6.
%% Updated 2026-12-18 (going-public stop 5b, note N447): the chain measured by the diagnostic, and CF-Connecting-IP trusted only through it (0016-client-address-flowchart.mmd).
sequenceDiagram
    autonumber
    participant B as Browser
    participant I as Host ingress (Cloudflare, then Render's proxy)
    participant C as Caddy (API container)
    participant A as API (Node)
    participant DB as PostgreSQL
    B->>I: GET /projects (a page of the SPA)
    I->>C: same request, from Render's proxy on ::1
    C-->>B: index.html with CSP, HSTS, Referrer-Policy no-referrer, no-cache
    B->>I: POST /api/organizations/:id/projects with Origin, Sec-Fetch-Site same-origin, X-CSRF-Token, cookie __Host-sid
    Note over I: Cloudflare sets CF-Connecting-IP to the client's address and refuses a request that brings its own (403). X-Forwarded-For becomes client, Cloudflare's hop, Render's proxy (measured 2026-12-18, N447 (2))
    I->>C: from ::1, with X-Forwarded-For and CF-Connecting-IP
    Note over C: trusted_proxies private_ranges: ::1 is trusted, so Caddy keeps the header and appends its peer, ::1 (Caddy 2.11.9, shown locally)
    C->>A: POST /organizations/:id/projects (the /api prefix stripped)
    Note over A: request.clientAddress: CF-Connecting-IP only if the socket and the last entry are loopback and the entry third from the right is in Cloudflare's pinned ranges, otherwise today's key, Caddy's peer, which every visitor shared before (0016-client-address-flowchart.mmd)
    A->>A: CSRF layer 1 (same-origin only), session, layer 2 token, membership and permission, and the limiter keys that address
    A->>DB: the write as saas_runtime, in one transaction with its audit event
    DB-->>A: committed
    A-->>B: 201 through Caddy and the ingress
    Note over B,A: Separate app and api subdomains were rejected: the browser would send Sec-Fetch-Site same-site, which layer 1 refuses (ADR 0013 D3, note N417 R1)
```

What a deploy run decides, with the manual run's new first check (source: [docs/diagrams/0016-deploy-decision-flowchart.mmd](../diagrams/0016-deploy-decision-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, going-public stop 5 (2026-12-15, note N446): what a deploy run decides before it builds or touches anything (tools/src/deploy/plan.ts).
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-15: stop 5".
%% Updated 2026-12-18 (note N446 (20)): a gap, as built: the forward_only branch does not check that the digest is in this repository's registry. A landing row, before stop 6.
%% Updated 2026-12-18 (going-public stop 5b, note N447): the gap closed: every start by hand, forward_only or not, first needs this repository's image with a commit label of a commit the clone holds.
    start(["CI completed on main, or a start by hand with a digest"])
    start --> how{"How did it start?"}

    how -->|"CI completed"| gate{"Green, a push, this repository,<br/>and still the tip of main?"}
    gate -->|"no"| nothing["Nothing happens"]
    gate -->|"yes"| known{"Is the live image's commit known?<br/>(its revision label on GHCR)"}
    known -->|"no"| careful["Deploy, and run ops migrate<br/>after the owner's approval: never a guess"]
    known -->|"yes"| docs{"Did anything but .md and .mmd change<br/>between the two commits?"}
    docs -->|"no"| skip["No deploy"]
    docs -->|"yes"| boss{"Another pg-boss version?"}
    boss -->|"yes"| stop["STOP, red, nothing changed.<br/>pg-boss: a planned forward-only release.<br/>A contraction: first release the commit it names"]
    boss -->|"no"| contract{"A migration that takes something away,<br/>and the live version does not hold<br/>the commit it names?"}
    contract -->|"yes"| stop
    contract -->|"no"| adds{"Did anything ops migrate applies change?<br/>packages/db/drizzle/, or the six files<br/>the command is made of"}
    adds -->|"yes"| review["Deploy, with ops migrate first,<br/>after the owner's approval"]
    adds -->|"no"| free["Deploy, waiting for nobody"]

    how -->|"by hand"| ours{"Is the digest this repository's image,<br/>with a commit label of a commit the clone holds?"}
    ours -->|"no"| stop2
    ours -->|"yes"| forward{"forward_only?"}
    forward -->|"yes"| only["Deploy with no schema check<br/>and no automatic rollback"]
    forward -->|"no"| schema{"The live commit known, the same pg-boss version,<br/>and no contraction the target cannot live with?"}
    schema -->|"no"| stop2["STOP, red, nothing changed"]
    schema -->|"yes"| back{"An older commit of the live one?"}
    back -->|"yes"| rollback["Deploy it: a rollback by hand,<br/>never undone automatically"]
    back -->|"no"| needs{"Does it need a migration?"}
    needs -->|"yes"| stop2
    needs -->|"no"| byhand["Deploy it, with the full smoke test<br/>and the automatic rollback"]
```

This stop also updated the living sources `0016-deploy-sequence.mmd`, `0016-deployment-topology.mmd` and `0013-rate-limit.mmd` (its current copy is in ADR 0013's amendment of 2026-12-18); their current copies are in the brief.

**How I'd explain this in an interview:** "Behind two proxies, the rate limiter saw one address for everybody: the proxy's. Instead of guessing which header to trust, I shipped a throwaway diagnostic for ten minutes that logged a keyed pseudonym and a class for every candidate, never a raw address, and compared a phone on mobile data with my laptop. Only Cloudflare's header told them apart, and the edge refuses a client that sends its own. So I trust it, but only when the request's path is the one I measured: from the local proxy, through a Cloudflare address two hops back. Every other path falls back to the old shared key, so a mistake costs availability, not a key the attacker picks. I wrote down the case that slips through: Cloudflare's own docs say a Worker could forge the header if it can reach Render's load balancer directly. I can't close that from my side; it needs an authenticated origin connection, which is Render's to configure, and the per-account limit still holds. And the smoke test checks the one property it all rests on at every deploy."

**Περίληψη:** Το rate limiter έβλεπε για όλους τους επισκέπτες την ίδια διεύθυνση, του proxy του Render πάνω στο loopback (`::1`). Ένα προσωρινό diagnostic έδειξε ότι μόνο το `CF-Connecting-IP` ξεχωρίζει το κινητό από τον υπολογιστή, και ότι το edge απορρίπτει με 403 όποιον το στέλνει μόνος του. Επιλογή του owner: το A, με ασφαλή αποτυχία. Το API εμπιστεύεται το header μόνο αν η σύνδεση και ο peer του Caddy είναι loopback και η τρίτη από δεξιά εγγραφή του `X-Forwarded-For` ανήκει στα καρφωμένα ranges του Cloudflare· αλλιώς μένει το κοινό κλειδί. Το ισχυρότερο επιχείρημα κατά: ένας Cloudflare Worker με απευθείας δρόμο προς το load balancer του Render θα μπορούσε να διαλέξει το κλειδί του. Το δέχεται ο owner, γιατί σήμερα ο καθένας μπλοκάρει όλα τα logins, το όριο ανά λογαριασμό ισχύει, τίποτα δεν εκτίθεται, και η πλήρης λύση είναι του Render. Το smoke test ελέγχει σε κάθε deploy ότι το πλαστό header απορρίπτεται. Επίσης ένα χειροκίνητο deploy σταματά πια σε digest άγνωστου commit, και με `forward_only`.

### 2026-12-22: stop 6's plan, demo access: a private organization per visitor (D3 revised)

**Status of this amendment:** decided by the owner on 2026-12-22 (brief, notes N448 and N449). **Planned, not built:** sub-steps 6.1 to 6.4 build it on `feat/demo-access`, and 6.5 deploys it. Two points that the owner's answers raised (F1 and F2 of N448) were answered by the owner the same day and are written below.

- **What it revises:** D3 (B, one shared demo organization reset every hour) becomes D3's own option C, a private organization for each visitor; guard (1) loses its log-out-everywhere half (Q4 below); guard (3) "the demo resets every hour and the screen says so" and O3 B (the reset on wake and hourly while awake) fall away, with no reset of any kind; the landing row of N417 R6 is decided by it (no reset writes anything); the seed command of stop 6 becomes a named function called by the demo route; the demo-access diagram of this ADR's Diagram section and of the 2026-12-04 amendment (both stay as they are, as dated snapshots).
- **Unchanged:** guard (2) in substance (the demo route exists only when a production setting enables it, is rate-limited per address, and issues sessions only for demo users of the right organization); demo users have no password; change-password is refused for a demo user; sign-up stays off (D4); demo invitations send no email (now through the Demo inbox); D1, D2 as revised, D6 to D8, O1, O2 and O4; the client address of stop 5b; every limit that exists today.

Everyday analogy: the old plan was one show flat that a cleaner tidies every hour, so the next visitor might walk into the last one's mess. Now each visitor gets a hotel room of their own, already furnished, and after a day the room is locked for good. It is not knocked down: the guest book (the audit log) is written in ink and bolted to the room, so a room with entries can only go once the book's pages expire.

**The decisions** (the owner, 2026-12-22; the options were presented with the plan, N448):

| | Choice | The strongest argument against it |
|---|---|---|
| **C1 = B** | One private demo organization for each visitor, made by one click; a second browser shows tenant isolation live | It builds a path that only ever adds rows to a 1 GB free database, and nothing is deleted in this stop |
| **C2 = A** | At 24 hours the demo is **sealed, not deleted**: every demo session's absolute expiry is clamped to the demo's, demo users have no password, so nobody can enter again; `auth.cleanup` removes the dead sessions. No new job. A purge waits for ADR 0012 (a landing row). Production's audit retention is not changed | The only protection against a full database is the cap of the rule below, not a mechanism that removes rows |
| **C3 = A** | Three tenant-owned tables: `demo_organizations` (the organization, `expires_at`), `demo_members` (a user, the one demo organization it belongs to; the user as primary key) and `demo_inbox`. Never a column on `sessions` (ADR 0003 rule 1) or `users` (a global table has no `organization_id`) | Three more tables to classify, grant, put in the leak suite and register, for a feature that is not the product |
| **C4 = A** | "View as" switches to a **person** of the same demo organization, with their current role; the session is replaced on the server, its expiry clamped to the demo's; **every switch is audited** (`demo.identity_switched`, Q2) | It is a second way to obtain a session for another user, the most sensitive code of the stop |
| **C5 = A** | A demo invitation's message, with its raw link, goes to the **Demo inbox**, never to the `Mailer`; the link opens a demo-only accept ("Join as the invitee") that creates a passwordless demo member; register-by-invitation refuses every demo invitation; demo invitations only to a reserved domain (RFC 2606, chosen in 6.2). **The owner's addition:** `demo_inbox.organization_id` references `demo_organizations`, so **the database refuses a raw token for a real organization**; the demo accept still compares the presented token with the invitation's stored hash | Raw tokens sit at rest in the database, a recorded exception to "store only the hash" (the brief's register row 38) |
| **C6 = A** | The seed's events name the system actor `demo-seed`, the truth; the seed's events, like every event, carry the database's clock, so they read "just now" (ADR 0010) | The first screen of the log is all "demo-seed" and all "just now" |
| **C7 = A** | The daily global cap is the rate limiter with a new key kind, `global`, in a window of one UTC day. **The owner's addition:** the "full for today" screen shows when the demo reopens in the visitor's local time, with UTC as a fallback | A fifth key kind is a change to the limiter |
| **C8 = A** | "Try something your role can't do" is a checklist item with a "Send it anyway" button in the demo bar: the real request, and the server's 403 shown. The screens keep R23 (hidden when the role can never use a control) | A demo-only control that sends a request expected to fail may look odd to a reviewer |

**The owner's answers to the plan's questions:**

- **Q1, the global cap by construction, not an alarm.** The rule: **(V + K) x S x H <= m x (L - U)**, where V is the global cap a day, K the smoke test's demos a day, S the size of one demo **measured in 6.1** (not the plan's 50 KB estimate), H = 730 days (the audit log's retention, the horizon until a purge can exist), L Neon's storage limit (1 GB on the free plan, N431), U today's use (read in 6.1 from Neon's own figure), and m the margin. V is the largest whole number that satisfies it; the arithmetic is shown in 6.1; **if V is too low for real use, work stops and the owner is told before any number is chosen.** **The owner's answer to F1 (N448):** S is the worst case a visitor can reach within the limits, not a typical demo. Today's limits allow thousands of audited writes in one demo (120 project writes an hour per user, and the visitor can switch between every user), so one bucket keyed by the demo organization bounds every audited write of a demo (project writes, invitations, role changes, removals, accepts, switches) at **N = 100 a UTC day**; a demo can span two UTC days, so S is the seed plus 2N = 200 events. **Why 100:** a visitor working through "Things to try" in one sitting writes about 20 to 30 audited events (one or two invitations and their accepts, a role change or two, a few project creates, renames and deletes, five to ten switches), so 100 leaves three to five times that; a visitor who reaches it gets the bucket's 429 until the next UTC day. 6.1 counts the events of a scripted sitting on the data layer, and 6.4 counts them again on the browser journey. **The margin m = 0.5** (the owner). **If the arithmetic is too tight** (the owner expects it may be: with a 730-day horizon even a modest worst case can give a V below real use), 6.1 stops and brings the owner the options with numbers, at least: a shorter production audit retention (C2 B), a smaller N, and a horizon shorter than 730 days covered by stop 8's storage alarm; none is chosen without the owner.
- **Q2:** every switch is audited.
- **Q3:** 24 hours; 3 demos an hour and 10 a day per client address; the global cap from the Q1 rule.
- **Q4, log out everywhere is allowed for a demo user: this reverses the log-out-everywhere half of guard (1).** Guard (1) refused it because the demo users were shared, so one visitor could end every other visitor's sessions. With a private organization per visitor, every demo user belongs to one visitor, so log out everywhere reaches only that visitor's own sessions; a refusal would be special-case code that protects no one. Change-password stays refused: a demo user has no credential, and a clear refusal is better than "wrong current password".
- **Q5:** the smoke test creates a demo on every deploy, and those demos are counted in the Q1 rule (K). **The owner's answer to F2 (N448):** the smoke test's demos go through the same global bucket, so K is inside V; a deploy on a day the cap is full then fails its smoke test and is rolled back, and **its failure message says plainly that the demo cap is full**, so it is never mistaken for a broken release (a test). **An option for 6.4, recorded and not built:** an input of the Deploy workflow's manual run that skips only the demo-creation part of the smoke test, available only on the owner's manual run from `main` and shown in the run's summary, so that a fix can still ship on a day the cap is full.
- **Q6:** `DEMO_ENABLED` is set on Render before the merge, after two checks reported to the owner (N448 (5)): the live version's environment schemas drop an unknown variable (shown on the compiled loaders), and Render's "Save only" stores a variable without a deploy. The owner sets it with "Save only" at sub-step 6.5, before the merge, and not earlier.

**Privacy (the owner's addition):** the start screen and the README say in one line that **a demo is visible only to its visitor, is kept sealed until a purge exists, and should hold no personal data.** Demo invitations go only to a reserved domain, so no real address is stored by one.

**Required tests, changed** (the others of this ADR are unchanged): the demo route answers 404 unless `DEMO_ENABLED` is on; a demo user's change-password is refused, and log out everywhere works (Q4); two demos cannot see or touch each other on any organization route (generated from the registry); the switch refuses a user of another demo, a real user, an unknown or malformed id and a removed member, with one answer, and never extends the demo; the demo accept refuses another demo's token, a token whose hash does not match, and any accept after expiry; register-by-invitation refuses a demo invitation; a demo invitation sends no email (a fake `Mailer` counts zero) and an invitation to an address outside the reserved domain is refused in a demo organization; **the database refuses a `demo_inbox` row for a real organization** (the owner's addition); forgot-password and resend enqueue nothing for a demo user and answer the same 202; the address buckets and the global cap, also under 20 concurrent starts; the seed's events carry the system actor; every switch writes its event; a demo's audited writes stop at N a UTC day (F1); the smoke test's failure on a full global cap says so plainly (Q5); each of these with the mutation that must turn it red (brief, N449).

**Risks:** demo organizations and their rows are only ever added until the purge exists (the cap of Q1 bounds them); a script can still keep the app awake and use up Render's bandwidth (unchanged by the demo, the brief's risk "The free hosts can stop the demo for the rest of a month"); if Render or Cloudflare changes the measured path, the per-address buckets fall back to the one shared key (stop 5b), and the global cap is then reached sooner.

**What it means for stop 9b:** the demo cannot start from the landing page. A POST from GitHub Pages is cross-site, which CSRF layer 1 refuses, and the cookie must come from the app's origin. The landing page's button opens the app's start screen (a GET that creates nothing), where one click starts the demo. The living sources `0016-landing-wake-sequence.mmd` and `0016-deployment-topology.mmd` are updated (no demo reset; their current copies are in the brief).

The demo tables (source: [docs/diagrams/0016-demo-er.mmd](../diagrams/0016-demo-er.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): the demo tables, as planned for sub-step 6.1. Not built.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-22: stop 6's plan".
%% A demo user is a users row with a demo_members row and no user_credentials row. The three demo tables are tenant-owned (C3 A), never a column on users or sessions (ADR 0003 rule 1, the classification's global definition).
erDiagram
    organizations ||--o| demo_organizations : "is a demo, at most once"
    demo_organizations ||--o{ demo_members : "has passwordless members"
    users ||--o| demo_members : "is a demo user of exactly one"
    organizations ||--o{ memberships : "has"
    users ||--o{ memberships : "holds"
    organizations ||--o{ invitations : "has"
    demo_organizations ||--o{ demo_inbox : "only a demo has an inbox"
    invitations ||--o| demo_inbox : "its message, with the raw link"
    organizations ||--o{ audit_logs : "RESTRICT and append-only, so no delete for 24 months"
    demo_organizations {
        uuid organization_id PK, FK "organizations, RESTRICT"
        timestamptz created_at "the database's clock"
        timestamptz expires_at "created_at plus 24 hours, the database's clock"
    }
    demo_members {
        uuid user_id PK, FK "users, RESTRICT, so one demo organization per user"
        uuid organization_id FK "demo_organizations, RESTRICT"
    }
    demo_inbox {
        uuid id PK
        uuid organization_id FK "demo_organizations, so the database refuses a real organization"
        uuid invitation_id FK "invitations, of the same organization"
        text link_token "the raw token, demo organizations only (register row 38)"
        timestamptz created_at "the database's clock"
    }
```

Trying the demo (source: [docs/diagrams/0016-demo-access-sequence.mmd](../diagrams/0016-demo-access-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016: trying the demo without signing up (the owner's decision D3 with its three guards, note N418). Planned for stop 6, not built.
%% Amended 2026-12-04 (notes N425 and N427): the reset ran on wake and hourly while awake (the owner's choice O3 B).
%% Amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): D3 revised, a private organization per visitor (C1 B), sealed after 24 hours and never reset (C2 A). Living source; ADR 0016 keeps the 2026-12-01 version and the 2026-12-22 snapshot.
sequenceDiagram
    autonumber
    participant V as Visitor
    participant W as Web app (the start screen at /)
    participant A as API
    participant DB as PostgreSQL
    V->>W: opens the app, signed out
    W->>A: GET /auth/options
    A-->>W: signUp false, demo true (DEMO_ENABLED)
    W-->>V: one primary action, Try the live demo, no sign-up,<br/>a small Sign in link, and the privacy line
    V->>W: one click, a POST, so a link preview or a crawler creates nothing
    W->>A: POST /demo
    alt DEMO_ENABLED is off
        A-->>W: 404, the route is not registered
    else on
        A->>A: CSRF layer 1, then the address buckets (3 an hour, 10 a day,<br/>keyed by the stop 5b client address) and the global bucket<br/>(a UTC day, its size from the N449 rule)
        alt a bucket is full
            A-->>W: 429, and for the global bucket the time it reopens
            W-->>V: The demo is full for today, it reopens at a local time (UTC as a fallback)
        else allowed
            A->>DB: createDemoOrganization in ONE transaction, the organization and its demo row (24 h),<br/>fictional users with no credential, memberships in every role, projects,<br/>pending invitations, every event by the system actor demo-seed
            A->>DB: a session for the demo owner, its absolute expiry clamped to the demo's
            A-->>W: Set-Cookie __Host-sid, the organization
            W-->>V: the organization, with the demo bar<br/>(View as, the time left, Things to try, the Demo inbox)
        end
    end
    Note over V,DB: At expiry every demo session has ended (the clamp) and demo users have no password,<br/>so nobody can enter again. The organization is SEALED, not deleted, because its audit rows<br/>RESTRICT the delete for 24 months (ADR 0010). auth.cleanup removes the dead sessions.<br/>A purge waits for ADR 0012 (a landing row)
    V->>W: a later visit, with the dead cookie
    W-->>V: Your demo has ended, with one button to start a new one
    Note over A,DB: Refused for a demo user, change password, create an organization,<br/>accept into a non-demo organization, the login form (no credential),<br/>forgot-password and resend (the same 202, nothing enqueued).<br/>Log out everywhere is allowed (N449 Q4, D3 guard 1 reversed)
```

"View as" (source: [docs/diagrams/0016-demo-switch-flowchart.mmd](../diagrams/0016-demo-switch-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): the "View as" switch (C4 A), as planned for sub-steps 6.1 and 6.2. Not built.
    %% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-22: stop 6's plan".
    start(["POST /demo/switch with a userId, from a signed-in session"]) --> guards{"CSRF layers 1 and 2, the session,<br/>the demo-switch-user bucket?"}
    guards -->|"no"| own["The guard's own refusal"]
    guards -->|"yes"| caller{"Is the caller a demo member?<br/>(demo_members by the session's user)"}
    caller -->|"no"| same["ONE refusal, the same for every case below,<br/>nothing written"]
    caller -->|"yes"| live{"Is the caller's demo still live?<br/>(expires_at after now, the database's clock)"}
    live -->|"no"| same
    live -->|"yes"| target{"Is the target a demo member<br/>of the SAME demo organization?"}
    target -->|"no: another demo's, a real user,<br/>unknown, malformed"| same
    target -->|"yes"| member{"Is the target still a member<br/>of that organization?"}
    member -->|"no: removed"| same
    member -->|"yes"| switch["ONE transaction: this session deleted, the target's created<br/>with its absolute expiry clamped to the demo's and a new CSRF token,<br/>and demo.identity_switched (actor the caller, target the new user, N449 Q2)"]
    switch --> done["Set-Cookie and the new identity,<br/>announced in a status live region"]
```

The Demo inbox (source: [docs/diagrams/0016-demo-inbox-sequence.mmd](../diagrams/0016-demo-inbox-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): a demo invitation goes to the Demo inbox, never to email (C5 A), as planned for sub-step 6.3. Not built.
%% Living source: embedded in the brief's "Going public decision notes (step l)" and, as a dated snapshot, in ADR 0016's amendment "2026-12-22: stop 6's plan".
sequenceDiagram
    autonumber
    participant V as Visitor (as a demo member who may invite)
    participant A as API
    participant DB as PostgreSQL
    participant WK as Worker (invitation.send)
    V->>A: POST invitations, an address at the reserved demo domain, a role
    A->>A: the usual permission and buckets,<br/>and in a demo organization the reserved domain only
    A->>DB: the invitation and its job in one transaction (ADR 0005 rule 1)
    WK->>DB: the handler makes the token and stores its hash on the invitation (ADR 0014)
    alt the organization has a demo_organizations row
        WK->>DB: the message with its raw link into demo_inbox, whose foreign key<br/>to demo_organizations refuses any real organization
        Note over WK: the Mailer is never called for a demo organization<br/>(a test counts zero sends)
    else a real organization
        WK->>WK: the Mailer sends the email as today,<br/>and nothing goes into demo_inbox
    end
    V->>A: GET the Demo inbox, of the caller's own demo organization only
    A-->>V: the messages, each with its link
    V->>A: opens a link, the demo accept, Join as the invitee (demo)
    A->>DB: the invitation found by the HASH of the presented token, live,<br/>of the caller's own demo organization, the demo not expired
    alt any check fails
        A-->>V: one refusal, nothing written
    else every check passes
        A->>DB: ONE transaction, a fictional user with no credential, its membership<br/>with the invited role, its demo_members row, the invitation consumed,<br/>the events, and the session switched to the new member (clamped)
        A-->>V: now viewing as the new member
    end
    Note over A,DB: Register by invitation (with a password) refuses every invitation of a demo organization,<br/>so the demo is never a way around sign-up being off (D4)
```

**How I'd explain this in an interview:** "An interviewer on an earlier project never got in, because the instant-login buttons sat next to a login form. So here the first screen has one button, and one click makes a private company just for you, filled with fictional people in every role. 'View as' really swaps your session on the server, so when you are a viewer the API refuses you, and a button lets you watch it refuse. Invitations land in an in-app inbox instead of anyone's email. I planned to delete expired demos with a job and found I couldn't: my audit log is append-only and every event references its organization, so a demo with history cannot be deleted until its log partitions expire. I kept the audit log's guarantee and sealed demos instead, and I sized the daily cap so that the worst case fits the free database by arithmetic, not by hoping an alarm fires."

**Περίληψη:** Το D3 αλλάζει με απόφαση του owner: κάθε επισκέπτης παίρνει με ένα κλικ δικό του ιδιωτικό demo οργανισμό, με φανταστικά μέλη σε κάθε ρόλο, και μετά από 24 ώρες ο οργανισμός σφραγίζεται. Δεν διαγράφεται, γιατί το append-only audit log τον αναφέρει με RESTRICT· η διαγραφή περιμένει το ADR 0012. Το «View as» αλλάζει το session στον server μόνο μέσα στον ίδιο demo οργανισμό, και κάθε αλλαγή γράφεται στο audit log. Οι προσκλήσεις πηγαίνουν σε εσωτερικό Demo inbox, και η βάση αρνείται raw token για πραγματικό οργανισμό. Το ημερήσιο όριο υπολογίζεται ώστε η χειρότερη περίπτωση να χωράει στο δωρεάν όριο αποθήκευσης. Το χειρότερο demo φράσσεται με N = 100 audited writes ανά UTC ημέρα, τα demos του smoke test μετράνε στο ίδιο όριο με σαφές μήνυμα όταν είναι γεμάτο, και αν οι αριθμοί δεν βγαίνουν, ο owner διαλέγει ανάμεσα σε επιλογές με αριθμούς.

### 2026-12-22: stop 6.1, the demo tables built, and the storage bound (the owner's combination of B, A and C)

**Status of this amendment:** decided by the owner on 2026-12-22 (brief, note N450). **Built on `feat/demo-access`, not merged:** migrations `0010_demo_tables` and `0011_demo_grants`, the classification, the grants manifest, the named function `createDemoOrganization`, "View as" and the demo accept at the data layer, the session clamp, the leak tests (register rows 35 to 37 Registered, 38 half built, 39 new). **Not built here:** the per-demo bucket and the global cap (6.2), the inbox writer (6.3), the purge and the production retention (stop 8).

Everyday analogy: a hotel that never throws a room away needs a rule for how many guests it lets in a day. The first count said one guest a day, because every room was assumed to be wrecked to the limit and kept for two years. So the owner did three things at once: each guest may wreck the room less (the bucket), rooms are cleared out after about three months instead of two years (the retention and the purge), and until the cleaners are hired (stop 8) the hotel does not advertise (the link is not published) and knows the day it would be full (the deadline).

**The two choices raised by rule 16 during the build** (the owner, 2026-12-22):

| | Options | Choice | The strongest argument against it |
|---|---|---|---|
| **The key from `demo_inbox` to its invitation** | A: `(organization_id, invitation_id)` to `invitations` ON DELETE CASCADE; B: RESTRICT, so the accept and the revoke must delete the inbox row first (both paths of `invitations.ts` change, and the runtime needs `DELETE` on `demo_inbox`); C: no key to the invitation (a message could outlive its invitation, a dead link) | **A** (recommended). The plan named no action, and the repository's default, RESTRICT, would have refused every accept and every revoke, which delete the invitation row | A delete on `invitations` now reaches a second table without a line of code saying so: a named exception in the foreign-key pins (`TENANT_CASCADE`), and a message can vanish while a visitor is looking at it (its link would be dead anyway) |
| **The demo email domain** | A: `demo.example`, under the `.example` top-level domain that RFC 2606 reserves (never resolves, never deliverable); B: a subdomain of a domain we own (none, D2 revised); C: `example.com` (a real domain, IANA's) | **A** (recommended), in `@saas/shared` as `DEMO_EMAIL_DOMAIN`, needed in 6.1 because the accept creates the invitee's user | Every demo address looks plainly fake; and nothing stops a real user from typing an address at `demo.example` except the reserved-domain check of 6.2 (M9) and sign-up being off |

**The storage bound.** The Q1 rule of the plan's amendment is **(V + K) x S x H <= m x (L - U)**, with m = 0.5 and L = 1 GiB (1,073,741,824 bytes, Neon's "1024 MB"). S was measured on scratch clones with `pg_total_relation_size` (tables, indexes, TOAST) of every table a demo touches, over 200 demos (N450 has every table and case). With the plan's bounds (N = 100 a UTC day, so seed + 200 events, invitations unbounded) the worst case was **S = 435,569 bytes**, so S x H = 303.2 MiB for each demo a day and **V = 1** for any U (V = 2 would need L - U >= 1,213 MiB). That is below real use: one deploy's smoke test fills the day. The options brought to the owner, with V at U = 0:

| Option | V a day |
|---|---|
| A: a shorter production audit retention with a purge (C2 B), H = 365 / 180 / 90 / 30 days | 3 / 6 / 13 / 41 |
| B: a smaller N at H = 730, N = 50 / 25 / 15 | 3 / 6 / 9 |
| C: a horizon under 730 days covered by stop 8's alarm (the same V as A for the same H, nothing built) | as A |

**The owner's decision, a combination:**

1. **B:** a demo is bounded at **N = 50 audited writes and at most 10 invitations**. The rate limiter's windows are fixed and aligned to the epoch (`floor(epoch / seconds) x seconds`, at most 31 days), so no window length stops a 24-hour demo from straddling a boundary: **the bound stays per UTC day**, as the owner's instruction said if a lifetime bound was not simple, and a demo can reach 100 writes and 20 invitations. A lifetime bound (a window starting at the demo's `created_at`, or a count of the demo's own audit rows under the organization lock) is an option for 6.2; it would roughly halve S (an estimate, about 108 KB, not measured).
2. **A:** **production's audit retention becomes a few months, as a production setting only;** ADR 0010's 24 months (and 12 for `audit_subjects`) stay the documented default for real deployments. ADR 0010 already says retention is one period for all organizations; that is acceptable in production because **every production organization is a demo**: sign-up is off (D4; `SIGNUP_ENABLED` is required in production and every deploy's smoke test checks "/api/auth/options says sign-up is off"), no `ops` command creates a user or an organization, and the paths a demo could use to make a real organization are refused by M8 (6.3) and M12 (6.2). **The purge of sealed demos is built in stop 8**, after register row 8 (ADR 0012) is decided, beside the scheduled `ops audit-partitions`.
3. **C as the bridge:** until stop 8 ships nothing is deleted; **stop 8's deadline** is the number of days until m x (L - U) is reached at the full daily cap with no purge, counted from the day the demo opens (6.5); **the demo link is not published before stop 8 is live.**

**Re-measured with the new bounds** (200 demos; requests counted as bucket hits, so an accept is one request and two events, the conservative count): 20 invitations at the longest address, an accept of every invitation the demo holds (2 seeded + 20), each with the inbox row 6.3's worker will write (the accept's CASCADE removes it), one switch back, then 57 project creates at the longest name (the heaviest of creates, renames and role changes): **S = 203,776 bytes**, 131 audit events. Leaving the invitations unaccepted is lighter (about 181,574 bytes, estimated from the first run's per-event figures).

**What rule 16 found in the decision's words (N450):** (a) retention is set in **whole months** (a month's partition is dropped when all of it lies before the current month minus the retention), so "90 days" is either **2 months** (a row lives at most 92 days) or **3 months** (at most 123 days); H adds one day for a demo spanning two months and one for a daily purge. The plan's H = 730 had the same gap: 24 months is up to about 761 days. (b) Stop 8's row plans the scheduled `ops audit-partitions` and its alarm, but **no storage alarm**; the instruction's "the storage alarm already planned there" is not in the record, so none is added here (an open question for the owner, N450).

**The arithmetic,** V = floor(m x (L - U) / (S x H)) and the deadline D = floor(m x (L - U) / (V x S)):

| H | S x H | V at U = 0 | V at U = 100 MiB | D at that V | U at which V falls below 10 |
|---|---|---|---|---|---|
| 90 days (the instruction's figure) | 18,339,840 B | 536,870,912 / 18,339,840 = 29.27, **29** | 484,442,112 / 18,339,840 = 26.41, **26** | 90 days (U = 0), 91 (U = 100 MiB) | over 674 MiB |
| 94 days (2 months, at most 92, plus 2) | 19,154,944 B | 28.03, **28** | 25.29, **25** | 94, 95 | over 658 MiB |
| 125 days (3 months, at most 123, plus 2) | 25,472,000 B | 21.08, **21** | 19.02, **19** | 125, 125 | over 538 MiB |

V is at least 19 a day in every case, above the owner's threshold of 10. **The cap that 6.2 builds waits for two inputs:** U (the production branch's "Data size" on Neon's Branches page, read by the owner) and the retention in months (2 or 3, the owner's choice). By construction D is about H: the deadline is H days after the demo opens, when the first demos' partitions can drop.

The demo tables as built (source: [docs/diagrams/0016-demo-er.mmd](../diagrams/0016-demo-er.mmd)), a dated snapshot:

```mermaid
%% ADR 0016, amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): the demo tables, as planned for sub-step 6.1.
%% Updated 2026-12-22 (going-public stop 6.1, note N450): as built in migration 0010. Each demo table also has the foreign key to organizations that the classification asks of every tenant-owned table; demo_inbox's key to its invitation CASCADEs (the owner's choice, N450), every other key is RESTRICT. The audit edge says "within the retention": production's retention becomes a few months in stop 8 (the owner, N450).
%% Living source: embedded in the brief's "Going public decision notes (step l)"; dated snapshots in ADR 0016's amendments "2026-12-22: stop 6's plan" and "2026-12-22: stop 6.1".
%% A demo user is a users row with a demo_members row and no user_credentials row. The three demo tables are tenant-owned (C3 A), never a column on users or sessions (ADR 0003 rule 1, the classification's global definition).
erDiagram
    organizations ||--o| demo_organizations : "is a demo, at most once"
    demo_organizations ||--o{ demo_members : "has passwordless members"
    users ||--o| demo_members : "is a demo user of exactly one"
    organizations ||--o{ memberships : "has"
    users ||--o{ memberships : "holds"
    organizations ||--o{ invitations : "has"
    demo_organizations ||--o{ demo_inbox : "only a demo has an inbox"
    invitations ||--o| demo_inbox : "its message, CASCADE: it dies with the invitation"
    organizations ||--o{ audit_logs : "RESTRICT and append-only, so no delete within the retention (24 months by default; production a few months from stop 8, N450)"
    demo_organizations {
        uuid organization_id PK, FK "organizations, RESTRICT"
        timestamptz created_at "the database's clock"
        timestamptz expires_at "exactly created_at plus 24 hours (CHECK), the database's clock"
    }
    demo_members {
        uuid user_id PK, FK "users, RESTRICT, so one demo organization per user"
        uuid organization_id FK "demo_organizations and organizations, RESTRICT"
    }
    demo_inbox {
        uuid id PK
        uuid organization_id FK "demo_organizations, so the database refuses a real organization"
        uuid invitation_id FK "with organization_id, invitations of the same organization, CASCADE"
        text link_token "the raw token, 43 base64url characters (register row 38)"
        timestamptz created_at "the database's clock"
    }
```

How the demo's storage stays bounded (source: [docs/diagrams/0016-demo-storage-flowchart.mmd](../diagrams/0016-demo-storage-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, amended 2026-12-22 (going-public stop 6.1, note N450): how the demo's storage stays bounded, the owner's combination of B, A and C.
    %% Living source: embedded in the brief's "Going public decision notes (step l)"; a dated snapshot in ADR 0016's amendment "2026-12-22: stop 6.1".
    %% S is measured on scratch clones (200 demos): 203,776 bytes kept per demo at the worst case of the bounds below. V is the daily global cap, K (the smoke test's demos) inside it.
    visit(["A visitor's demo, 24 hours"]) --> bounds["B: the per-demo bucket, 50 audited writes and 10 invitations a UTC day.<br/>The limiter's windows are fixed UTC windows, so a demo can see two:<br/>at most 100 writes and 20 invitations, S = 203,776 bytes"]
    bounds --> cap["The global cap V a day, from (V + K) x S x H <= m x (L - U),<br/>m = 0.5, L = 1 GiB, U read on Neon's Branches page,<br/>H = the longest a demo's rows can live"]
    cap --> stop8{"Is stop 8 live?<br/>(the purge of sealed demos, the production retention,<br/>the scheduled audit-partitions)"}
    stop8 -->|"no: the bridge, C"| bridge["Nothing is deleted. The rows grow by at most V x S a day,<br/>so m x (L - U) is reached H days after the demo opens:<br/>stop 8's deadline. The demo link is not published"]
    stop8 -->|"yes: A"| purge["Production keeps the audit log for a few months (a production setting;<br/>ADR 0010's 24 months stays the default). A sealed demo is purged<br/>once its audit partitions are dropped, the organization row last"]
    bridge --> late{"Deadline reached<br/>before stop 8?"}
    late -->|"yes"| off["Not decided (an open point of N450). DEMO_ENABLED off stops the growth;<br/>left on, Neon's limit fails every INSERT and UPDATE,<br/>logins included"]
    late -->|"no"| purge
    purge --> steady["Steady state: at most V x S x H bytes of demos,<br/>within half of what is left of Neon's free storage"]
```

**How I'd explain this in an interview:** "I sized the demo's daily cap from a measured worst case, not a guess, and the first answer was one demo a day. That was the useful result: it showed that the horizon, how long rows must be kept, was the real lever, not the size of a demo. So the owner bounded each demo, made production's audit retention a few months as a production setting, and kept the public link back until the purge exists, with a dated deadline. I also found my own first measurement was wrong: a size query that silently returned zero for unpartitioned tables, caught because the numbers looked too small, and fixed with a self-check."

**Περίληψη:** Το 6.1 έφτιαξε τους πίνακες του demo, τις μετακινήσεις, το κλείσιμο της συνεδρίας και τα leak tests. Μετρήσαμε το μέγεθος ενός demo στη χειρότερη περίπτωση και το ημερήσιο όριο βγήκε 1 demo, πολύ λίγο. Ο owner αποφάσισε συνδυασμό: κάθε demo φράσσεται σε 50 audited writes και 10 προσκλήσεις ανά UTC ημέρα, η διατήρηση του audit log στην παραγωγή γίνεται λίγοι μήνες (τα 24 μήνες μένουν η προεπιλογή), και ο καθαρισμός των σφραγισμένων demos χτίζεται στο stop 8. Μέχρι τότε δεν σβήνεται τίποτα, ο σύνδεσμος του demo δεν δημοσιεύεται, και η προθεσμία του stop 8 είναι περίπου H ημέρες από το άνοιγμα. Με τα νέα όρια το όριο βγαίνει 19 έως 29 demos την ημέρα· μένουν το U από το Neon και η επιλογή 2 ή 3 μηνών.

### 2026-12-22: stop 6.1 approved, the owner's answers, the storage fuse, and a correction to the plan's Q1 text

**Status of this amendment:** decided by the owner at the approval of stop 6.1 on 2026-12-22 (brief, note N450; the commit `3a766d1` on `feat/demo-access`). Nothing here is built: the storage fuse is 6.2's, the storage alarm, the purge and the retention setting are stop 8's.

**A correction to the plan's amendment ("2026-12-22: stop 6's plan", Q1).** Its text names "a horizon shorter than 730 days covered by stop 8's storage alarm". Stop 8's row held no storage alarm then: it planned the scheduled `ops audit-partitions` and the alarm of a failed or missed run. The sentence stays as written (an amendment is a dated snapshot); this note corrects it, and **stop 8 now gets a storage alarm** by the owner's decision below.

**The owner's answers:**

1. **Stop 8 gets a storage alarm** (its threshold and channel are stop 8's to decide). **And 6.2 gets a storage fuse:** before creating a demo, `POST /demo` reads the database's size and answers the "demo is full" response when it is above **m x L = 512 MiB**; it **fails closed** (no new demo when the size cannot be read), reads the size **at most about once a minute**, and records which size it reads compared with Neon's own figure; tests and a mutation prove it. It answers "what if stop 8's deadline comes first": demos stop while the database is still far below Neon's limit, so logins keep working. **Which size:** 6.2 finds out which figure Neon's 1 GB limit counts and compares against that one, or the larger one if Neon's documentation does not say.
2. **Production's audit retention is 3 months** (H = 125 days: a row lives at most 123, plus a day for a demo that spans two months and a day for a daily purge). `audit_subjects` references `audit_logs`, and a logs partition that a subject row still references is refused (23503), so the subjects' production retention cannot be longer: 3 months as well (rule 16, N450).
3. **No lifetime bound:** the per-demo bucket stays per UTC day; a lifetime bound was not needed, since V is well above 10 without it.
4. **The owner's readings** (Neon's SQL editor on the production branch, 2026-12-22): `SELECT count(*) FROM organizations` returned **0**, so production holds no organization at all today and every future one is a demo (N450); `pg_size_pretty(pg_database_size(current_database()))` returned **10 MB**; the branch overview showed "Storage 35.12 MB" under Usage (since 2026-12-07). **The owner chose U = 10 MB** (pg_size_pretty's MB is 1,048,576 bytes).

**The arithmetic with U = 10 MiB and H = 125:** m x (L - U) = 0.5 x (1,073,741,824 - 10,485,760) = 531,628,032 bytes; S x H = 203,776 x 125 = 25,472,000; 531,628,032 / 25,472,000 = 20.87, so **V = 20 a day**, K inside it. **Stop 8's deadline:** 531,628,032 / (20 x 203,776) = 130.4, so **130 days after the demo opens** in 6.5. V = 20 holds for any U from 3.7 to 52.3 MiB, so both of the owner's figures (10 MB and 35.12 MB) give the same cap, and the deadline moves only from 130 to 127 days. At the cap's worst case the demos hold V x S x H = 509,440,000 bytes (485.8 MiB), plus U, about 496 MiB: below the fuse's 512 MiB, so the fuse trips only if an assumption fails.

**What rule 16 found in the answers (N450):** (a) the plan and 6.1 said U is "Neon's own figure", the Branches page's "Data size"; the owner's U is the size of the application's database alone, which leaves out the branch's other databases (Neon's documentation sizes a branch as the sum over every database, about 8 MB for each system one). It does not change V (above), and the fuse's question of which size Neon counts is 6.2's first task. (b) **Once the fuse trips, every deploy fails its smoke test**, which creates a demo (F2), and is rolled back; while it is tripped nothing can ship, including stop 8's purge, unless the recorded 6.4 option (a manual run that skips the demo part of the smoke test) exists. That option is now needed in practice, not only on a full day; the owner decides in 6.2 or 6.4.

How the demo's storage stays bounded (source: [docs/diagrams/0016-demo-storage-flowchart.mmd](../diagrams/0016-demo-storage-flowchart.mmd)), a dated snapshot:

```mermaid
flowchart TD
    %% ADR 0016, amended 2026-12-22 (going-public stop 6.1, note N450): how the demo's storage stays bounded, the owner's combination of B, A and C.
    %% Updated 2026-12-22 (the owner's answers at 6.1's approval, N450): the storage fuse of 6.2, stop 8's storage alarm, 3 months of production audit retention, V = 20.
    %% Living source: embedded in the brief's "Going public decision notes (step l)"; dated snapshots in ADR 0016's amendments "2026-12-22: stop 6.1" and "2026-12-22: stop 6.1 approved".
    %% S is measured on scratch clones (200 demos): 203,776 bytes kept per demo at the worst case of the bounds below. V is the daily global cap, K (the smoke test's demos) inside it.
    visit(["A visitor asks for a demo: POST /demo"]) --> fuse{"6.2's storage fuse: the database's size,<br/>read at most about once a minute,<br/>at or below m x L (512 MiB)?"}
    fuse -->|"no, or the size cannot be read (fails closed)"| full["The demo is full answer: no new demo.<br/>Logins and existing demos keep working,<br/>because the database is still below Neon's limit"]
    fuse -->|"yes"| cap{"The global cap V = 20 a day not yet reached?<br/>(V + K) x S x H <= m x (L - U), m = 0.5, L = 1 GiB,<br/>U = 10 MiB, H = 125 days (3 months of retention)"}
    cap -->|"no"| full
    cap -->|"yes"| bounds["A new demo, 24 hours. B: the per-demo bucket,<br/>50 audited writes and 10 invitations a UTC day (fixed UTC windows,<br/>so at most 100 and 20 in a demo): S = 203,776 bytes"]
    bounds --> stop8{"Is stop 8 live?<br/>(the purge of sealed demos, 3 months of production retention,<br/>the scheduled audit-partitions, the storage alarm)"}
    stop8 -->|"no: the bridge, C"| bridge["Nothing is deleted, and the demo link is not published.<br/>At the full cap m x (L - U) is reached 130 days after the demo opens:<br/>stop 8's deadline. If it comes first, the fuse stops new demos"]
    stop8 -->|"yes: A"| purge["Production keeps the audit log 3 months (a production setting;<br/>ADR 0010's 24 months stays the default). A sealed demo is purged<br/>once its audit partitions are dropped, the organization row last"]
    purge --> steady["Steady state: at most V x S x H = 485.8 MiB of demos plus U,<br/>below the fuse; stop 8's storage alarm warns if that fails"]
```

**Περίληψη:** Ο owner ενέκρινε το 6.1. Το stop 8 παίρνει ειδοποίηση για τον χώρο αποθήκευσης, και το 6.2 παίρνει μια «ασφάλεια»: πριν φτιάξει demo, το POST /demo διαβάζει το μέγεθος της βάσης (το πολύ περίπου μία φορά το λεπτό) και απαντά ότι το demo είναι γεμάτο πάνω από τα 512 MiB ή αν δεν μπορεί να το διαβάσει, ώστε τα logins να συνεχίζουν να δουλεύουν. Η διατήρηση του audit log στην παραγωγή γίνεται 3 μήνες (H = 125 ημέρες), δεν χρειάζεται όριο για όλη τη ζωή του demo, και με U = 10 MB το ημερήσιο όριο είναι V = 20 και η προθεσμία του stop 8 είναι 130 ημέρες από το άνοιγμα. Διορθώνεται επίσης η αναφορά του σχεδίου σε ειδοποίηση του stop 8 που δεν υπήρχε.

### 2026-12-22: stop 6.2, the demo API and the storage fuse as built, and the manual skip decided for 6.4

**Status of this amendment:** built on `feat/demo-access` on 2026-12-22, not merged (brief, note N451). Decided by the owner the same day: the three choices below, made while building, and the manual skip of 6.4, decided at the approval of the 6.1 documents. **Not built here:** the demo accept route and the inbox writer (6.3), the start screen, the demo bar, the smoke test's demo and the manual skip (6.4), the purge and the retention setting (stop 8).

Everyday analogy: 6.1 built the hotel rooms; 6.2 builds the front desk. One button hands out a room; a guest may swap name badges only with people of their own room; every room has a daily allowance of actions; the hotel takes at most 20 new guests a day; and a fuse box closes the front desk (only the front desk) before the building runs out of space.

**First task, which size Neon's 1 GB limit counts** (Neon's documentation, read 2026-12-22): the free plan limits a branch's **logical data size**, "the total logical size of all databases on the branch" (the glossary); the Branches page's "Data size" is that figure and "does not include history"; and the "Manage branches" page reads it with `SELECT pg_size_pretty(sum(pg_database_size(datname))) FROM pg_database`, which "may differ slightly" from the Console. The documentation does not say whether the system databases are counted; the documented query counts them, and it is the larger of the two sizes the owner read (10 MB is the application's database alone). **So the fuse reads the sum of `pg_database_size` over every database of the branch** (`packages/db/src/storage-size.ts`, register row 40), and logs each reading with the number of databases, to be compared with the Console's "Data size" on the live branch at 6.5.

**The owner's decisions** (2026-12-22; options presented with a recommendation and the strongest argument against each):

| | Options | Chosen | The strongest argument against it |
|---|---|---|---|
| **How the per-demo bucket knows the demo** | A new `demo` key kind: the limiter reads the session user's `demo_members` row on routes that declare a demo bucket (recommended); or a demo flag on `VerifiedContext`, joined by `verifyMembership` | **The `demo` key kind** | Every audited write of a real account also pays one indexed read, for a feature that is not the product |
| **Where the global cap is counted** | In `POST /demo`'s handler, in its own committed transaction, after the address buckets and the storage fuse (recommended); inside the creation transaction (exact, but holds the counter's lock for the whole seed); in the limiter's hook (one address could use up the day: every refused request would take a place) | **In the handler** | One bucket is counted outside the one hook every other route uses, so it needs its own tests and mutation (M5); a creation that fails after its place was taken loses that place |
| **A visitor who leaves the demo organization while viewing as someone** | Keep the switch as built (the caller must be a member), and 6.4 offers "Start a new demo" (recommended); refuse leaving in a demo organization; let a removed demo person switch | **Keep, 6.4 offers a new demo** | The visitor loses their demo for one click, and it reads as a dead end |
| **The manual skip for 6.4** (consequence (b) of the amendment "stop 6.1 approved") | Build it; or leave every deploy blocked while the fuse is tripped | **Build it in 6.4:** a manual Deploy run from `main` gets an input that skips ONLY the demo-creation part of the smoke test; every other smoke check still runs; the run's summary says plainly that the demo part was skipped and why; an automatic deploy after a merge can never skip it | **It is a pipeline bypass:** a way to ship a release without the check that guards the stop's most sensitive feature, and a skip used out of habit would hide a broken demo. **Accepted because** a tripped fuse would otherwise block every deploy, stop 8's purge included, the one release that would untrip it; the skip is narrow (manual, from `main`, the demo part only) and visible in the summary |

**Built** (the full list in N451): `DEMO_ENABLED` (required in production, off by default elsewhere); `GET /auth/options` says `demo`, `GET /auth/me` carries the caller's demo or null; `POST /demo` (the address buckets of N449 Q3, the storage fuse, the global cap, `createDemoOrganization`); `POST /demo/switch` (one refusal, the generic 404); the `demo` and `global` key kinds, the `demo-write` bucket on the nine audited organization routes and the switch, the `demo-invitation` bucket on invitation create; the route policy refuses a route that declares the global bucket; the reserved domain both ways (a demo invites only at `demo.example`, a real organization and sign-up never take an address under it); a demo account's change password and create an organization refused (403 `demo_account`), forgot-password and resend enqueue nothing for an address under the reserved domain (the same 202); log out everywhere allowed. The two routes join ADR 0011 rule 7's explicit list (ADR 0011's amendment of 2026-12-22).

**Rule 16 and findings while building** (N451): (1) **the deploy's options check would have broken:** the image check and the live smoke test compared `/api/auth/options` with exactly `{"signUp":false}`, and the rollback check of the Deploy workflow reads the same expectation from a release older than 6.2; it now checks the part `"signUp":false`, which both versions give. (2) **The image check runs with `DEMO_ENABLED=false`,** required in production since 6.2, and checks that `POST /api/demo` is then a 404. (3) **An open browser tab from before a deploy** parses `/auth/me` with the old strict schema, so it shows its error until it is reloaded (and the reverse after a rollback); production has no real users at 6.5; accepted and recorded. (4) **Locally the runtime role reads every database** (PUBLIC holds CONNECT); on Neon this is unknown until 6.5: if refused, the fuse fails closed, and from 6.4 the smoke test shows it on the first deploy. (5) **Stated limit of the fuse:** within one minute's kept reading, the few demos of that minute can pass it, far below the half it keeps. (6) **The full suite caught a broken login** (rule 17): the login's answer is parsed with the same shared schema as `/auth/me`, which now requires `demo`, and only `/auth/me` had the field, so every successful login answered 500 (41 failed tests in 7 files). One helper now builds the field for both answers, and the login test pins it.

**The demo access, as built in 6.2** (source: [docs/diagrams/0016-demo-access-sequence.mmd](../diagrams/0016-demo-access-sequence.mmd)), a dated snapshot:

```mermaid
%% ADR 0016: trying the demo without signing up (the owner's decision D3 with its three guards, note N418). Planned for stop 6, not built.
%% Amended 2026-12-04 (notes N425 and N427): the reset ran on wake and hourly while awake (the owner's choice O3 B).
%% Amended 2026-12-22 (going-public stop 6's plan, notes N448 and N449): D3 revised, a private organization per visitor (C1 B), sealed after 24 hours and never reset (C2 A). Living source; ADR 0016 keeps the 2026-12-01 version and the 2026-12-22 snapshot.
%% Updated 2026-12-22 (going-public stop 6.1, note N450): sealed demos are purged by stop 8 after a production audit retention of 3 months; the global bucket sized by the Q1 rule with the measured worst case (20 a day); the storage fuse of 6.2 (the owner, at 6.1's approval).
%% Updated 2026-12-22 (going-public stop 6.2, note N451): the API as built, in its real order. The address buckets in the limiter's hook, then the storage fuse, then the global cap counted in the handler (the owner's choice), then the demo. The start screen and the demo bar are 6.4's.
sequenceDiagram
    autonumber
    participant V as Visitor
    participant W as Web app (the start screen at /)
    participant A as API
    participant DB as PostgreSQL
    V->>W: opens the app, signed out
    W->>A: GET /auth/options
    A-->>W: signUp false, demo true (DEMO_ENABLED)
    W-->>V: one primary action, Try the live demo, no sign-up,<br/>a small Sign in link, and the privacy line
    V->>W: one click, a POST, so a link preview or a crawler creates nothing
    W->>A: POST /demo
    alt DEMO_ENABLED is off
        A-->>W: 404, the route is not registered
    else on
        A->>A: CSRF layer 1, then the address buckets in the limiter's hook<br/>(3 an hour, 10 a day, keyed by the stop 5b client address)
        alt an address bucket is full
            A-->>W: 429 rate_limited, the limiter's own answer
        else
        A->>DB: the storage fuse: the sum of pg_database_size over every database<br/>(Neon's logical data size, N451), read at most about once a minute
        alt above m x L (512 MiB), or the size cannot be read
            A-->>W: 429 demo_full, reopensAt null, and no place taken
            W-->>V: The demo is full (6.4)
        else
        A->>DB: the global cap, counted in the handler in its own transaction<br/>(20 a UTC day by the Q1 rule, N450, the smoke test's demos inside it)
        alt the 21st place of the day
            A-->>W: 429 demo_full, reopensAt the next UTC midnight
            W-->>V: The demo is full for today, it reopens at a local time (UTC as a fallback, 6.4)
        else allowed
            A->>DB: createDemoOrganization in ONE transaction, the organization and its demo row (24 h),<br/>fictional users with no credential, memberships in every role, projects,<br/>pending invitations, every event by the system actor demo-seed
            A->>DB: a session for the demo owner, its absolute expiry clamped to the demo's
            A-->>W: Set-Cookie __Host-sid, the organization
            W-->>V: the organization, with the demo bar<br/>(View as, the time left, Things to try, the Demo inbox, 6.4)
        end
        end
        end
    end
    Note over V,DB: At expiry every demo session has ended (the clamp) and demo users have no password,<br/>so nobody can enter again. The organization is SEALED, not deleted, because its audit rows<br/>RESTRICT the delete within the audit retention (ADR 0010). auth.cleanup removes the dead sessions.<br/>Stop 8 purges a sealed demo once its audit partitions are dropped, with a production retention of 3 months<br/>(ADR 0012 decided first, N450). Until then nothing is deleted and the demo link is not published
    V->>W: a later visit, with the dead cookie
    W-->>V: Your demo has ended, with one button to start a new one
    Note over A,DB: Refused for a demo user (6.2), change password and create an organization (403 demo_account),<br/>the login form (no credential), forgot-password and resend (the same 202, nothing enqueued),<br/>an invitation outside @demo.example (400). Accept into a non-demo organization is 6.3's.<br/>Every audited write of a demo counts in its bucket, 50 a UTC day and 10 invitations (N450).<br/>Log out everywhere is allowed (N449 Q4, D3 guard 1 reversed)
```

**How I'd explain this in an interview (one line):** "The demo's front door checks, in order, the visitor's address allowance, a fuse that reads the same size Neon bills against, and a daily cap counted only for requests that passed both, so no one client and no slow purge can fill a 1 GB database; every write inside a demo counts in that demo's own allowance."

**Περίληψη:** Χτίστηκε το API του demo: το `DEMO_ENABLED`, το `POST /demo` (όρια ανά διεύθυνση, η «ασφάλεια» χώρου, το ημερήσιο όριο των 20 που μετράει μόνο όσα πέρασαν τα προηγούμενα, και η δημιουργία), το `POST /demo/switch` με μία άρνηση, το όριο εγγραφών κάθε demo (50 την ημέρα, 10 προσκλήσεις), ο δεσμευμένος τομέας `demo.example` και προς τις δύο κατευθύνσεις, και οι αρνήσεις για λογαριασμό demo. Η «ασφάλεια» διαβάζει το άθροισμα όλων των βάσεων του branch, όπως το μετράει το Neon. Ο owner διάλεξε: νέο είδος κλειδιού `demo`, το ημερήσιο όριο μέσα στον handler, και όποιος φύγει από τον οργανισμό του demo ξεκινά νέο demo (6.4). Αποφασίστηκε επίσης η χειροκίνητη παράκαμψη του 6.4 (μόνο το κομμάτι του demo στο smoke test, μόνο σε χειροκίνητο run από το `main`): είναι παράκαμψη του pipeline, αλλά χωρίς αυτήν μια ενεργή «ασφάλεια» θα μπλόκαρε κάθε deploy, και το purge του stop 8.
