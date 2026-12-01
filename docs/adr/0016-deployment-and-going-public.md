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
