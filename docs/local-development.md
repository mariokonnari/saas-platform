# Local development

How to run the local services (PostgreSQL and a mail catcher) and how the apps read their configuration. Written for Windows 11 with Docker Desktop; the commands work the same elsewhere unless noted.

Everyday analogy: the repository is a workshop, and `compose.yaml` is the delivery of two machines to the bench: a database (PostgreSQL) and a mailbox that catches every email the app sends (Mailpit), so nothing leaves your computer. `.env` is the sticky note on the bench with the machines' addresses and passwords.

## What runs where

Source: [docs/diagrams/local-services.mmd](diagrams/local-services.mmd). Keep the two in sync.

```mermaid
flowchart LR
    %% Solid arrows: wired. Dotted arrows: planned, not wired yet.
    browser["Browser<br/>opens http://127.0.0.1:5180"]
    envfile[(".env<br/>copied from .env.example,<br/>git-ignored")]

    subgraph apps["Apps: each env.ts validates only its own variables"]
        web["apps/web, Vite dev server<br/>127.0.0.1:5180<br/>WEB_PORT, API_HOST, API_PORT"]
        api["apps/api, Fastify<br/>127.0.0.1:3100, GET /health<br/>RUNTIME_DATABASE_URL, LOG_LEVEL,<br/>API_HOST, API_PORT, SHUTDOWN_TIMEOUT_MS"]
        worker["apps/worker, waits for jobs<br/>RUNTIME_DATABASE_URL, LOG_LEVEL,<br/>SHUTDOWN_TIMEOUT_MS, NODE_ENV,<br/>MAIL_TRANSPORT, SMTP_*, MAIL_FROM,<br/>APP_BASE_URL; MAIL_API_KEY and MAIL_API_URL<br/>only for the http transport (production, stop 7)"]
        ops["apps/ops, command line<br/>bootstrap: ADMIN_DATABASE_URL and the 3 role URLs<br/>migrate: MIGRATION_DATABASE_URL<br/>erasure: ERASURE_DATABASE_URL"]
    end

    subgraph compose["Docker Desktop, compose.yaml (ports bound to 127.0.0.1 only)"]
        pg["postgres:18.6-trixie<br/>host port 54320 to 5432<br/>named volume postgres-data"]
        mp["axllent/mailpit:v1.31.6<br/>SMTP 1025, web UI 8025"]
    end

    browser -->|"one origin: the page and /api/*"| web
    web -->|"/api/x is forwarded as /x"| api

    envfile -->|"POSTGRES_*"| pg
    envfile -->|"MAILPIT_*"| mp
    envfile --> web
    envfile --> api
    envfile --> worker
    envfile --> ops

    api -.->|"later: data layer, step c onward"| pg
    worker -->|"job queue, pg-boss (sub-step 5)"| pg
    demo["apps/worker demo:email<br/>development only, runtime role"] -->|"user + job, one transaction"| pg
    ops -->|"bootstrap once, then migrate (step c2)"| pg
    worker -->|"SMTP, sub-step 6"| mp

    note["ADMIN_DATABASE_URL is the compose superuser:<br/>only ops bootstrap and the test harness read it.<br/>The API and the worker use saas_runtime only."]
    note -.- envfile
```

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node | **24.22.0** | Pinned in `.node-version` and `engines`. pnpm refuses to install on an older Node. |
| pnpm | **12.14.0** | Pinned in `packageManager`. |
| Docker Desktop | current (tested with 4.91.0) | WSL2 backend. **It must be running** before any `docker compose` command. |

No Docker? A native PostgreSQL install also works (the tests only need a connection URL), but then the same major version as CI is your responsibility, and Mailpit has to be run on its own.

## First-time setup

```powershell
# 1. Start Docker Desktop and wait until it says the engine is running.
# 2. Create your local settings (the file is git-ignored; never commit it).
Copy-Item .env.example .env        # bash: cp .env.example .env
# 3. Install dependencies and check the project.
pnpm install
pnpm typecheck
pnpm test
# 4. Start the services and wait until both report healthy.
docker compose up -d --wait
docker compose ps
# 5. Create the three database roles and apply the migrations. Both are safe to repeat.
pnpm build
pnpm --filter @saas/ops bootstrap
pnpm --filter @saas/ops migrate
```

Step 5 needs the four database lines of `.env.example` in your `.env` (`ADMIN_DATABASE_URL` and the three role URLs). If your `.env` was made before step c2, copy those four lines in; a test or command that lacks one names the missing variable.

Check that it works:

```powershell
docker compose exec postgres psql -U saas_dev -d saas_dev -c "SELECT version();"   # expect PostgreSQL 18.x
# Mailpit's web UI (captured emails): http://127.0.0.1:8025
```

Stop the services:

```powershell
docker compose stop        # stops both and KEEPS them stopped (see "They restart on their own" below)
docker compose down        # stops and removes the containers; the database volume (your data) stays
docker compose down -v     # also deletes the database volume: a fresh, empty database next time
```

**They restart on their own.** Both services have `restart: unless-stopped` in `compose.yaml` (since the projects step's housekeeping pull request; brief, note N401). Everyday analogy: a machine on the bench that switches itself back on after a power cut, but stays off when you switched it off yourself. Docker starts a container again when it crashes and when Docker Desktop starts (after the computer slept or rebooted), so a test run no longer fails with `ECONNREFUSED 127.0.0.1:54320` because the database stopped overnight. It does **not** start one you stopped: after `docker compose stop` (or `docker compose stop postgres`), the container stays stopped until your next `docker compose up -d --wait` or `docker compose start`, also across a restart of Docker Desktop. To stop them for good, run `docker compose stop` or `docker compose down`. To see the policy: `docker inspect --format "{{.Name}} {{.HostConfig.RestartPolicy.Name}}" saas-platform-postgres-1 saas-platform-mailpit-1` prints `unless-stopped` for both. Two limits: nothing starts them if Docker Desktop itself is not running (set it to start at login if you want them back after a reboot), and the policy is for this machine only: CI's service containers do not read `compose.yaml`.

## Running the apps

```powershell
docker compose up -d --wait   # needed by the database tests, and by the API and the worker, which connect at start (going-public stop 2)
pnpm dev
```

`pnpm dev` builds everything once (`tsc -b`), then runs these in parallel:

- one `tsc -b --watch` for the whole repository (it lives in `tools/`: with one watcher, several do not write the same `dist/` folders at once);
- the API and the worker, each as `node --watch` on its compiled output, reading `.env` if it exists (`--env-file-if-exists=../../.env`);
- the Vite dev server for the web app.

Open **http://127.0.0.1:5180**. Since auth stop 7a this is the app: a signed-out browser lands on the login page (the walk-through is "Walk the auth journey in a browser" below). The health check from a terminal, through the dev server and not directly:

```powershell
curl http://127.0.0.1:5180/api/health      # {"status":"ok"}
```

The browser only ever talks to one origin (ADR 0003). Vite forwards `/api/...` to the API **with the `/api` prefix removed**, because the API's own paths have no prefix. Source: [docs/diagrams/dev-request-path.mmd](diagrams/dev-request-path.mmd). Keep the two in sync.

```mermaid
sequenceDiagram
    %% The development request path, current since auth stop 7a (updated 2026-11-12): the placeholder page and its "API status" line are gone,
    %% the browser loads the app, and the health check is reached from a terminal through the same proxy. Embedded in docs/local-development.md.
    autonumber
    participant B as Browser, or curl in a terminal
    participant V as Vite dev server<br/>127.0.0.1:5180
    participant A as API<br/>127.0.0.1:3100
    participant S as @saas/shared<br/>schemas

    B->>V: GET /login, /account, ... (the app, one origin, Referrer-Policy no-referrer)
    V-->>B: index.html and the app's scripts
    B->>V: GET /api/auth/me and every other call (relative URL, same origin, so the cookie stays first-party)
    V->>V: proxy rule for /api: remove the prefix, changeOrigin off
    V->>A: GET /auth/me (Host and Origin 127.0.0.1:5180 are kept, so the CSRF origin check sees the page's origin)
    A->>A: log the request without its query string
    A->>S: build the body with the shared schema
    A-->>V: the answer, cache-control no-store under /auth
    V-->>B: the same answer
    B->>S: the API client parses a 2xx body with the same schema

    B->>V: curl http://127.0.0.1:5180/api/health (from a terminal)
    V->>A: GET /health
    A-->>V: 200 {"status":"ok"}
    V-->>B: 200 {"status":"ok"}

    alt the API is down
        V-->>B: an error status
        B->>B: the app shows the fixed sentence of the one error mapping (for /auth/me, the page "Cannot check your session" with Try again)
    end

    Note over V,A: Production must do the same: a reverse proxy removes /api, because the API has no /api prefix (ADR 0011 paths start at /organizations/...).
```

**While you edit:** save a file, the watcher recompiles it, and `node --watch` restarts the API or the worker. If the edit has a type error, **nothing is emitted** (`noEmitOnError`) and the old process keeps running the old code. The error appears in the `tools dev:` lines. Stop everything with Ctrl+C.

**Shutdown and exit codes.** On SIGTERM or SIGINT the API and the worker stop accepting work, close, and exit, waiting at most `SHUTDOWN_TIMEOUT_MS` (default 10000). A second signal while shutting down is ignored.

| Process | 0 | 1 | other |
|---|---|---|---|
| `apps/api`, `apps/worker` | clean shutdown | runtime failure, failed or timed-out shutdown | **78**: invalid configuration, the message names the variables and never their values. **69** (worker): the database is unreachable or not migrated; a supervisor may restart it |
| `apps/ops` | done (and `help`) | the command failed, **or is not implemented yet** (a pipeline must stop) | **64**: no command or an unknown command |

Windows: Ctrl+C reaches the handlers, but `taskkill` and `process.kill("SIGTERM")` end a Node process at once without running them, so the real-signal path cannot be shown on this machine. The shutdown function is tested directly instead, with a fake clock (`apps/api/src/shutdown.test.ts`).

**A clean build:** delete the `dist/` folders (and `apps/web/build/`). Each project keeps its incremental build state inside its own output folder, so that is a complete reset. (When the state sat beside the output, deleting only `dist/` made `tsc -b` think the project was up to date and skip the rebuild.)

## See an email sent: the worker and the demo (jobs and email)

Everyday analogy: the API (later) will drop a note in a tray (a row in the database) saying "send this person a message". The worker is the clerk who watches the tray, writes the message and posts it. Mailpit is a letterbox that catches every letter instead of delivering it. `demo:email` is you dropping one note in the tray by hand, so you can watch the clerk work. Source of the flow: [docs/diagrams/jobs-email-flow.mmd](diagrams/jobs-email-flow.mmd).

Windows PowerShell, from the repository root. Docker Desktop must be running.

**1. Start PostgreSQL and Mailpit.**

```powershell
docker compose up -d --wait
docker compose ps            # both should say "healthy"
```

**2. Check your `.env`.** The demo needs the four database URLs and the mail variables. If you have no `.env`, `Copy-Item .env.example .env` is all there is to do. If you have one from an earlier step, this lists the names that `.env.example` has and your `.env` lacks (names only, never values):

```powershell
$have = Get-Content .env | Where-Object { $_ -match '^\s*[A-Z_]+\s*=' } | ForEach-Object { ($_ -split '=')[0].Trim() }
Get-Content .env.example | Where-Object { $_ -match '^[A-Z_]+=' } | ForEach-Object { ($_ -split '=')[0] } | Where-Object { $have -notcontains $_ }
```

Copy every line it names from `.env.example` (lines such as `MAIL_TRANSPORT` and the ports have defaults, so a missing one is harmless). What matters for the demo:

| Variable | Value in `.env.example` | Used by |
|---|---|---|
| `ADMIN_DATABASE_URL`, `RUNTIME_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `ERASURE_DATABASE_URL` | four URLs on `127.0.0.1:54320`, four different users | `ops bootstrap` (all four), `ops migrate` (migration), the worker and the demo (**runtime only**) |
| `MAIL_TRANSPORT` | `smtp` (the default if the line is missing) | the worker |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | `127.0.0.1`, `1025`, `none` (plain text: fine for a local catcher; production refuses SMTP altogether since going-public stop 7) | the worker |
| `MAIL_API_KEY`, `MAIL_API_URL` | not set (only for `MAIL_TRANSPORT=http`, the one transport production accepts; see "Production email" below) | the worker |
| `MAIL_FROM` | `no-reply@saas.example.test` | the worker; the domain is the right-hand side of the `Message-ID` |
| `APP_BASE_URL` | `http://127.0.0.1:5180` | the worker; every link in a message starts here |
| `MAILPIT_SMTP_PORT`, `MAILPIT_UI_PORT` | `1025`, `8025` | `compose.yaml` |

**3. Build, create the roles, migrate.** Both ops commands are safe to repeat. `migrate` also creates the job queue; without it the worker exits with code 69.

```powershell
pnpm install
pnpm build
pnpm --filter "@saas/ops" bootstrap
pnpm --filter "@saas/ops" migrate
```

You should see `the job queues are in place (2 created, ...)` the first time and `0 created` afterwards.

**4. Terminal 1: start the worker.** Leave it running; this is where you read what happens.

```powershell
pnpm --filter "@saas/worker" dev
```

Expect one line: `"msg":"worker started"`. (The worker is `node --watch` on `apps/worker/dist`: after you edit its code, run `pnpm build` and it restarts.)

**5. Terminal 2: queue one email.**

```powershell
pnpm --filter "@saas/worker" demo:email alice@example.test
```

It prints `queued`, a `job id` and a `correlation id` (and never a mail setting). In one database transaction it created the user (with a demo name; a user that already has the address is left unchanged) and the job. Within a few seconds, terminal 1 prints, with the same job id and correlation id:

- `"msg":"job started"` (attempt 1)
- `"msg":"email sent"`, then `"msg":"job completed"` with `"outcome":"completed"`

The address is **not** in any worker line: the job holds a user id and a template name, and the worker logs ids only.

**6. Open http://127.0.0.1:8025.** The message "Test email" is there, sent to `alice@example.test`. Open it and look at the headers: `Message-ID` is `<job id>@saas.example.test`, with the job id from step 5. If a worker ever sends the same job twice (it can: see the duplicate window, note N144), both copies carry the same `Message-ID`.

**7. The retry experiment, with the real timings.** Stop the catcher, queue an email, watch the worker fail and retry, start the catcher.

```powershell
docker compose stop mailpit
pnpm --filter "@saas/worker" demo:email bob@example.test
# watch terminal 1 for the first "will be retried" line, then:
docker compose start mailpit
```

The real policy is in `packages/shared/src/jobs.ts`: `retryLimit 5`, `retryDelaySeconds 30`, `retryBackoff true`, `retryDelayMaxSeconds 900`. The formula pg-boss 12.38.0 applies (`plans.js`, the statement that fails a job) makes the wait before retry *n* equal to `30 s x 2^(n-1) x (a random factor from 1 to 2)`, capped at 900 s. The random factor is jitter, so two jobs do not retry in the same second.

| Retry | Wait after the failure |
|---|---|
| 1 | **30 to 60 s** |
| 2 | 60 to 120 s |
| 3 | 120 to 240 s |
| 4 | 240 to 480 s |
| 5 | 480 to 900 s (the cap) |

That is 6 attempts in all. After the fifth retry fails, the job goes to the dead-letter queue `email.send.dead` and the worker logs an error. From the first failure to that point: at least 930 s (15.5 minutes) and at most 1800 s (30 minutes), **plus** the time each failed attempt itself takes. So expect the first retry **30 to 60 seconds after the first failure**: you have time to start Mailpit again. When the next attempt finds Mailpit up, you see `email sent` and the message in the UI, with the same `Message-ID` that the failed attempts would have used.

What a failed attempt looks like in terminal 1: `"msg":"email send failed"` with `"kind":"transient"` and an `errorCode`, then `"msg":"job failed, will be retried"` with `"outcome":"retry"`, and the next attempt starts with a higher `attempt` number. How long a failed attempt takes depends on how the connection fails: a refused connection is immediate; a connection that goes nowhere waits for the 10-second connect timeout. **Not measured on this Windows machine** (a "not proven" item, note N186): in the Linux container, a stopped Mailpit gave `ETIMEDOUT` after about 10 s.

Mailpit keeps its messages in memory: stopping it **deletes the messages it had caught** (seen in the Linux run). That is expected.

To see the rows: `docker compose exec postgres psql -U saas_dev -d saas_dev -c "select state, retry_count, left(id::text, 8) as id from pgboss.job order by created_on"` (as the container's superuser; no application role is used for looking).

**What was tested with short delays.** The proof in the brief (note N186) used 2-second delays, set through an internal seam (`ensureQueuesFor` with a copy of the registry), only to make the run short. The waits it logged (4.0 s and 8.0 s) fit the same formula. The real policy is unchanged, and `ops migrate` puts it back.

**8. Stop.** Ctrl+C in terminal 1 (the worker finishes the running job and exits), then `docker compose down` (keeps the data) or `docker compose down -v` (deletes it).

### The demo command is development only

`demo:email` refuses to run when `NODE_ENV=production` (exit code 78 and a message) and checks its argument with the same guard as the mailer (exit code 64). It uses the runtime role only, reads no mail setting, and prints a job id and a correlation id. `main.ts` does not import it and no script other than `demo:email` names it; tests check all of that (`apps/worker/test/demo-email.test.ts`). It **is** compiled into `dist/` with everything else, as the test files are: there is no separate production build yet, and the deploy step must leave `dist/**/dev/` out of the image (a landing row in the brief).

### Exit codes of the demo and the worker

| Code | Meaning | What to do |
|---|---|---|
| 0 | done | |
| 1 | the job was deduplicated (demo), or a runtime failure | read the output |
| 64 | the demo got no address, two, or one the mailer would refuse | give one plain address such as `name@host` |
| 69 | a dependency is down: the database is unreachable, or `ops migrate` has not run (a missing job queue or schema) | `docker compose ps`, then `ops migrate`; a supervisor may restart the worker |
| 78 | invalid configuration, or the demo in production; the message **names the variable** and never its value | fix that variable in `.env`; restarting does not help |

### Troubleshooting the demo

| Symptom | Cause and fix |
|---|---|
| The worker exits with 78 and names `MAIL_FROM`, `SMTP_HOST`, `SMTP_PORT` or `APP_BASE_URL` | That variable is missing or invalid in `.env`. Copy it from `.env.example` (step 2). |
| The worker or the demo exits with 69 | The database is down or not migrated. `docker compose ps`; if it is up, run step 3 again. The line `worker failed to start` (or `api failed to start`) carries an error class and a code (for example `ECONNREFUSED`), never the connection string or the error's text, and since going-public stop 4 (2026-12-11) also `check` (`database-identity`, `mail-key` or `job-worker`), `cause` (`timeout`, `refused`, `reset`, `dns`, `closed`, `tls`, `auth`, `http` or `unknown`) and `elapsedMs`. A network cause (`timeout`, `refused`, `reset`, `dns`) of the database or mail key check is tried again first, each time with a warn line `startup check failed, trying again`: the API makes 2 attempts within 25 s, the worker 4 within 60 s, at most 22 s and 47 s when every attempt waits out pg's 10 s connect deadline; a stopped local database refuses at once, so the worker exits after its back-offs alone (1, 2 and 4 s, about 7 s). A refusal (the wrong user, `auth`, `tls`, an HTTP answer of the mail provider) is never tried again. |
| A start is slow, and you want to know where | Each process logs `startup phase` lines with `phase` and `elapsedMs` since the process started (Node's own boot included): the API `built`, `database-identity-checked`, `passwords-warmed-up`, `listening`; the worker `built`, `database-identity-checked`, `mail-key-checked` (with `MAIL_TRANSPORT=http` only), `started`. A stop signal (Ctrl+C) during the start logs `start interrupted by shutdown` and exits 0, not a failure line. |
| `demo:email` says `RUNTIME_DATABASE_URL` must be set | `.env` has no such line, or the command did not run through `pnpm --filter`, which sets the folder `../../.env` is read from. Use the command exactly as shown. |
| `demo:email` printed `queued` but nothing happens | The worker is not running (terminal 1), or it exited. The job waits in the database and runs when a worker starts. |
| The worker logs `email send failed` again and again | The catcher is down or the SMTP settings are wrong. `docker compose ps`; check `SMTP_HOST`, `SMTP_PORT` and `SMTP_SECURE=none`. |
| `Cannot find module ... dist/src/dev/demo-email.js` | Not built yet. `pnpm build`. |
| The message is not in http://127.0.0.1:8025 | Mailpit was restarted (it forgets its messages), or the port in `.env` differs (`MAILPIT_UI_PORT`). |
| `job queue is missing, run ops migrate` | Step 3 was skipped, or the database was recreated. |

**Where to look:** terminal 1 (the worker's JSON lines), `docker compose ps`, `docker compose logs mailpit`, `docker compose logs postgres`, and the `pgboss.job` rows (command above).

## Walk the auth journey in a browser (auth stops 7a and 7b)

The screens of stop 7a are sign-up, check your email, verify (choose a password), login, the account page and logout; stop 7b added forgot password, reset, resend on the check-your-email page, change password and log out everywhere on the account page. This is the **hand check** of stop 7: the tests run in jsdom, which has no real cookie jar, no layout and no address bar a person sees, so only a real browser shows the parts below. Chromium (Chrome or Edge) is the target (ADR 0013 note N190: Safari refuses a `Secure` cookie on plain http).

**Seen in a browser, and now a test: the browser keeps the `Secure` cookie on `http://127.0.0.1`.** The API always sets `__Host-sid` with `Secure` (`apps/api/src/auth/session.ts`), and this page is plain http. The owner's hand check of 2026-11-12 (all 19 steps below) saw the cookie after login with `HttpOnly`, `Secure` and `SameSite=Lax` (brief, note N243); since stop 8a the browser suite reads it from Chromium on every run, with `Path=/` and no `Domain` ("Run the browser tests" below). The hand check stays useful for another browser, which the suite does not run yet. If a later browser or version refuses it, step 6 says what to look at and the table at the end says what to do.

**Start everything (Windows PowerShell, from the repository root).** Your `.env` must be a copy of `.env.example` (it has `APP_BASE_URL=http://127.0.0.1:5180`, the development `RATE_LIMIT_KEY_SECRET` and the Mailpit settings).

```powershell
docker compose up -d --wait            # PostgreSQL and Mailpit; wait until both are healthy
pnpm build                             # once: ops migrate runs the compiled code
pnpm --filter "@saas/ops" migrate      # once: the tables and the job queues (safe to repeat)
pnpm dev                               # the API, the worker and the web app together, with one tsc watcher
```

`pnpm dev` prints lines prefixed `apps/api dev:`, `apps/worker dev:` and `apps/web dev:`. Wait for the web line with `http://127.0.0.1:5180/` and for the API's "server listening". Keep that terminal open; Ctrl+C stops all three.

Open **exactly** `http://127.0.0.1:5180`, not `localhost`: the CSRF check compares the page's origin with `APP_BASE_URL`, and `localhost` is another origin (every form would then say "The request was refused"). Open the developer tools (F12) before you start, on the **Network** tab with "Preserve log" ticked.

| # | Do | You should see |
|---|---|---|
| 1 | Go to `http://127.0.0.1:5180/sign-up`. | "Create your account", with Name and Email. Press **Create account** with both empty: each field turns red with a message ("Enter your name.", "Enter your email address."), focus jumps to Name, and **no request** appears in the Network tab. |
| 2 | Fill in a name and an address you have not used (for example `try-1@example.test`), then **Create account**. | One `POST /api/auth/sign-up` answering `202`, then "Check your email" ("The link works for 24 hours."). The address is not in the URL. An address that already has an account shows exactly the same page: the API cannot be asked which addresses exist. |
| 3 | Open Mailpit at `http://127.0.0.1:8025` and open "Confirm your email address". | A link like `http://127.0.0.1:5180/verify#token=...`. If no email arrives within a few seconds, look at the `apps/worker dev:` lines. |
| 4 | Click the link (it opens a new tab), and **look at the address bar at once**. | The address bar shows `http://127.0.0.1:5180/verify` with **no `#token=` part**: the page removed it before it drew anything. The page says "Choose your password", with the hint "Use 12 to 128 characters". In the Network tab, the request for `/verify` has no token anywhere (a fragment is never sent). Check the history too: press and hold the Back button (or open `chrome://history`): no entry shows the token. |
| 5 | Type a short password (under 12 characters) and press **Set password**; then a long, unusual one. | The short one: a red message under the field ("Use at least 12 characters."), focus on the field, **no request**. The good one: one `POST /api/auth/verify` answering `200`, then the login page with "Your email address is confirmed. Log in with your new password." A common password such as `password12345` gets a `400` and "This password is too common", and the link still works for another try. |
| 6 | Log in with the address and the password; then open `http://127.0.0.1:5180/account`. | One `POST /api/auth/login` answering `200`, then the landing: a new account has no organization, so "Create an organization" (orgs-and-invites stop 6a; the next section walks it). At `/account`, "Your account" with your name and email. **Check the cookie** (Application tab, Storage, Cookies, `http://127.0.0.1:5180`): one cookie `__Host-sid`, with **HttpOnly** ticked, **Secure** ticked, **SameSite** `Lax`, **Path** `/`, no Domain (the column is the host itself), and an expiry about 30 days ahead. In the Network tab, the login response's `Set-Cookie` shows the same attributes. |
| 7 | Still on the Application tab: look at Local storage and Session storage for `http://127.0.0.1:5180`. | Both empty. The CSRF token lives in the page's memory only. |
| 8 | Reload the account page. | It shows "Your account" again: the page asked `GET /api/auth/me` (look for it in the Network tab: `200`, and the request carries the cookie). |
| 9 | Press **Log out**. | One `POST /api/auth/logout` answering `204`; its request headers include `x-csrf-token` (the value is the `csrfToken` of the `/auth/me` or login response). Then the login page with "You are logged out.", and the `__Host-sid` cookie is gone from the Application tab. |
| 10 | Go to `http://127.0.0.1:5180/account` by hand. | You land on the login page (the gate). Going to `http://127.0.0.1:5180/login?returnTo=https://example.com` and logging in lands on **the landing** ("Create an organization" for an account with none), not on example.com. |
| 11 | On the login page, press **Forgot your password?**. Press **Send reset link** with the field empty. | "Reset your password", with one Email field and a "Back to log in" link. The empty field: "Enter your email address." under it, focus on the field, **no request**. |
| 12 | Enter the address of step 2 and press **Send reset link**. Then do the same with an address that has no account (for example `nobody-1@example.test`). | Each time one `POST /api/auth/forgot-password` answering `202`, and the **same** green "Check your email" message word for word ("If an account uses this address, we sent it an email ... the link works for 1 hour ..."), with focus moved to it. The page cannot tell the two addresses apart, because the API answers the same. Mailpit has one "Reset your password" email for the first address and nothing for the second. |
| 13 | Open the reset email in Mailpit and click its link; **look at the address bar at once**. | `http://127.0.0.1:5180/reset` with **no `#token=` part**, and "Choose a new password" with the hint "Use 12 to 128 characters". The history (press and hold Back, or `chrome://history`) has no entry with the token. In the Network tab the request for `/reset` carries no token. |
| 14 | Type a short password and press **Set new password**; then a long, unusual one. Then click the same email link again and set another password. | Short: the red message under the field, focus on it, **no request**. Good: one `POST /api/auth/reset-password` answering `200`, then the login page: "Your password is changed, and every device that was logged in to your account is logged out. Log in with your new password." No `__Host-sid` cookie was set (no automatic login). The link used a second time: one red alert, "This link is not valid or has expired. Ask for a new reset email. A reset link works for 1 hour.", with an **Ask for a new link** link to the forgot page. Mailpit also has "Your password was changed" (no token in it). |
| 15 | Go to `http://127.0.0.1:5180/check-email`. Under "Nothing arrived?", enter the address of step 2 and press **Send the link again**. Press it again a few times. | First: one `POST /api/auth/resend-verification` answering `202`, and a green message, the same for any address (try an unknown one too); focus moves to it. The address is confirmed already, so Mailpit gets "You already have an account" (a login link, no token). Within a few presses (the limit is 3 per email address an hour, whatever the answer) the answer is `429` with a `Retry-After` header, and the page says "Too many attempts. Try again in N minutes." in red, with focus on it. |
| 16 | Log in with the new password of step 14 (step 6). Open a **private window** (Ctrl+Shift+N; or a second browser profile) at `http://127.0.0.1:5180/login` and log in there too. Back in the first window, under "Password", type a **wrong** current password and a good new one, and press **Change password**. | One `POST /api/auth/change-password` answering `400`. Under Current password: "This is not your current password. Check it and try again.", focus on that field. You are **still on "Your account"**, logged in: reload, and the page is still there. |
| 17 | Now the right current password and a new one, **Change password**. Then reload the private window. | `200`, and a green "Password changed" message: every other device is logged out, this one stays logged in, an email was sent. In the Application tab the `__Host-sid` cookie has a **new value**. The response body holds a new `csrfToken`. The private window, reloaded, shows the **login page**: its session was ended. Mailpit: "Your password was changed". |
| 18 | Log in again in the private window. In the first window press the red **Log out everywhere**; first press **Cancel** (or Escape); then press it again and confirm with the red **Log out everywhere** inside the dialog. Then reload the private window. | A dialog "Log out on every device?" opens with **focus on Cancel** (a ring on it; Enter here closes the dialog). Cancel and Escape close it and send **nothing**. The confirm: one `POST /api/auth/logout-all` answering `204`, whose `x-csrf-token` request header equals the `csrfToken` of the step 17 response (the client replaced the old one), then the login page with "You are logged out on every device, this one included." and no `__Host-sid` cookie. The private window, reloaded: the login page. |
| 19 | Narrow the window to about **390 px** (the device toolbar, Ctrl+Shift+M, "Dimensions: Responsive", width 390), and walk steps 1, 5, 6, 11, 12, 14, 15 and 16 again, and open the dialog of step 18 (ADR 0013 D6). On the account page, use an address that is long (sign up with something like `a-very-long-address-for-the-wrap-check-1@example.test`). | Nothing scrolls sideways on any page, every label, message and alert wraps inside the page, the long address on the account page breaks inside its line instead of pushing the page wider, the dialog fits the width, and the focus ring is visible on each field, link and button when you move with Tab. |

**What to look at in the developer tools, in one place.** The cookie's attributes (step 6: `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain`, the `__Host-` prefix); no `#token=` in the address bar or in any history entry after steps 4 and 13; a new cookie value and a new `csrfToken` after step 17, and that new token on the request of step 18; no token, no password and no CSRF token in Local or Session storage (step 7); the `x-csrf-token` header on the logout request (step 9); and every response of `/api/auth/...` has `Cache-Control: no-store` (the API's own header). The page itself sends `Referrer-Policy: no-referrer` (the response headers of the document request, and a `<meta name="referrer">` in the page source).

**If login sets no cookie** (step 6 shows no `__Host-sid`, and step 8 lands on the login page):

| What you see | What it means, and what to do |
|---|---|
| In the Network tab, the login response has a `Set-Cookie` with a yellow warning ("This attempt to set a cookie was blocked because it had the Secure attribute but was not received over a secure connection", or a `__Host-` prefix warning) | The hypothesis above is false for this browser. **Do not change the cookie code to make it work.** Tell the owner: the options are a decision (ADR 0013 "Further rules": a dev-only cookie name, which on its own is not enough because the API always sets `Secure`; or serving the dev server over https with a local certificate), and the finding is recorded as a note. Stop 8 then tests whichever is chosen. |
| The login response has no `Set-Cookie` at all | The login did not succeed (look at its status), or the proxy dropped the header: copy the response headers into the note. |
| The cookie is there but `GET /api/auth/me` answers `401` | The request did not carry it: check the request's Cookie header, and that the page is on `127.0.0.1:5180` and not on `localhost`. |
| A form says "The request was refused" | A `403 csrf_rejected`: the page is not on the origin of `APP_BASE_URL`. |

Write down what you saw at steps 4, 6, 13, 17, 18 and 19 (the cookie's attributes as the tab shows them, whether the address bar ever showed a token, whether the private window was signed out, and the 390 px check): that is the evidence the brief's open hypothesis and the close of stop 7 are waiting for.

## Walk the organizations in a browser (orgs-and-invites stop 6a)

The hand check of stop 6a: the identity in indigo, the app shell, creating and renaming an organization, and switching between two. The tests run in jsdom (no layout, no real colour); this is where a person sees them. Start everything as in the section above (`docker compose up -d --wait`, `pnpm build` and `pnpm --filter "@saas/ops" migrate` once, then `pnpm dev`), open exactly `http://127.0.0.1:5180`, and keep the developer tools open on the **Network** tab.

| # | Do | You should see |
|---|---|---|
| 1 | Sign up with a new address, open the link from Mailpit (`http://127.0.0.1:8025`), choose a password (steps 1 to 5 of the section above). | Every auth page now stands on a **faint indigo wash** that fills the window, with the wordmark (an indigo square with a white S, and "SaaS platform") above a white panel holding the page. The buttons and links are **indigo**, not blue. |
| 2 | Log in. | One `POST /api/auth/login` (`200`) and one `GET /api/organizations` (`200`, `{"organizations":[]}`). You land on **"Create an organization"** at `/organizations/new`, with a sentence that an invitation arrives as an email link, and links to "Your organizations" and "Your account". Focus is on the heading (press Tab once: the field is next). |
| 3 | Press **Create organization** with the field empty; then type a name (for example `Ada's team`) and press it again. | Empty: "Enter a name for the organization." under the field, focus on the field, **no request**. With a name: one `POST /api/organizations` answering `201`, then the organization's page at `/organizations/<its id>`: the heading is the name, with an empty state "No projects yet", "Create the first project of this organization." and a **New project** button (projects stop 4). |
| 4 | Look at the page around it (the shell). | On the left (above, on a narrow window): the wordmark; **Organization**, a select showing `Ada's team`; **Overview** (marked as the current page: indigo text on a light indigo tint) and **Settings**; a "Create an organization" link; and at the bottom your initials in an indigo circle beside a button with your name. In the Network tab: `GET /api/organizations/<id>/membership` answered `200` with your `permissions`, **before** the page appeared. |
| 5 | Application tab, Local storage for `http://127.0.0.1:5180`. | **One** key, `saas.lastOrganization`, holding `{"userId":"…","organizationId":"<the id>"}` and nothing else (no name, no role, no token). Session storage is empty. |
| 6 | Press **Settings**. | "Settings", a card "Name" with the field holding the name, and **Save name greyed out** with "Change the name to save it." beside it. One `GET /api/organizations/<id>/settings` (`200`). |
| 7 | Change the name (for example to `Ada's studio`) and press **Save name**. | One `PATCH /api/organizations/<id>/settings` answering `204` (its request headers include `x-csrf-token`), a green "The organization is renamed.", with focus moved to it, and the select in the shell shows the new name a moment later (the list is asked again: `GET /api/organizations`). Clear the field and save: "Enter a name for the organization.", no request. |
| 8 | Press **Create an organization** in the shell and create a second one (for example `Second team`). | Its page, with the switcher on `Second team`. |
| 9 | Open the switcher and choose the first organization; then switch back and forth quickly a few times, ending on the second. | Each choice goes to that organization's first page; the heading is always the organization the select shows, never the other one, and a brief "Loading…" may show while the membership is asked. Focus moves to the heading after each switch. |
| 10 | Go to `http://127.0.0.1:5180/` by hand. | You land straight on the **last organization you opened** (the remembered one; with two organizations and nothing remembered you would see "Choose an organization"). |
| 11 | Open the button with your name and choose **Log out**. Then look at Local storage again. | One `POST /api/auth/logout` (`204`), the login page with "You are logged out.", and **Local storage empty**: the remembered organization is removed at logout. Log in again: with two organizations and nothing remembered, "Choose an organization" lists both, each a link. |
| 12 | Type `http://127.0.0.1:5180/organizations/00000000-0000-4000-8000-000000000000` (an organization that is not yours). | `GET …/membership` answers `404`, and you are sent to "Choose an organization" with "That organization is not available. It may have been deleted, or you may no longer be a member." Nothing of that organization was shown on the way. |
| 13 | Narrow the window to **390 px** (Ctrl+Shift+M, width 390) and walk steps 3, 4, 6 and 9 again; create an organization with a very long name. | The shell stacks above the page; nothing scrolls sideways; the long name wraps inside the heading, the select and the chooser; the focus ring is visible on every field, link and button when you move with Tab. |
| 14 | Open `http://127.0.0.1:5180/design`. | The "Visual identity" section with the monogram, the wordmark, the avatars, the empty state and the wash sample, all in indigo; the colour tables show **one** ratio and one result per pair (no "today" column) and no identity switch. |

### Members and invitations (orgs-and-invites stop 6b)

Go on from the table above, signed in as the owner of `Ada's studio`, with Mailpit open at `http://127.0.0.1:8025`.

| # | Do | You should see |
|---|---|---|
| 15 | Press **Members** in the shell. | "Members", one row: your initials, your name with "(you)", your address, "Joined ...", a **Role of ...** select on Owner, and **Leave the organization** greyed out with "You are the only owner. Make another member an owner before you leave." beside it. `GET /api/organizations/<id>/members` (`200`): each row carries `roleLabel`, `assignableRoles`, `canRemove` and, on yours, `leave: "last_owner"`. |
| 16 | Open your own role select and choose **Admin**. | One `PATCH /api/organizations/<id>/members/<your id>` answering `409`, and a red alert, focused: "The role of ... was not changed. The organization must keep at least one owner. Make another member an owner first." The select is back on **Owner**. |
| 17 | Press **Invitations**. | "Invitations", an **Invite someone** button and the empty state "No invitations waiting". |
| 18 | Press **Invite someone**. Press **Send invitation** with the address empty; then type an address you have not used (for example `try-invitee-1@example.test`), open **Role** and look at the choices, pick **Member**, and send. | A dialog "Invite someone". Empty: "Enter your email address." under the field, focus on it, no request. The role choices are **Admin, Member, Viewer** (never Owner), starting on Viewer. Sent: one `POST /api/organizations/<id>/invitations` answering `201`, the dialog closes, a green "An invitation is on its way to ...", and the list shows the address, "Role: Member", **Pending** and the expiry date, with a red **Revoke the invitation to ...** button. |
| 19 | Invite the same address again. | The dialog stays open with a red alert inside it: "An invitation to this address is already waiting. Revoke it first to send a new one." (`409 invitation_pending`). Close it with Cancel. |
| 20 | In Mailpit, open "You have been invited to a workspace" for that address and **copy its link**. Open a **private window** (Ctrl+Shift+N), paste the link, and look at the address bar at once. | `http://127.0.0.1:5180/invitations/accept` with **no `#token=` part**, and "Join Ada's studio": "You are invited to join Ada's studio as Member. Create your account to accept." The page shows no address and no inviter. In the Network tab, `POST /api/invitations/preview` answered `200` with `organizationName`, `role` and `roleLabel` only. |
| 21 | Type a name and a short password, press **Create account and join**; then a long, unusual password. | Short: "Use at least 12 characters." under the field, no request. Good: one `POST /api/invitations/register` answering `201`, then the login page with "Your account is ready and you have joined the organization. Log in to open it." No `__Host-sid` cookie was set (no automatic login). |
| 22 | Log in in the private window with the invited address and the new password. | Straight into **Ada's studio** (its only organization). **Members** lists both of you; the new person sees no addresses and no controls on anyone's row, and **Invitations** is not in their navigation. |
| 23 | Back in the first window, open **Members** (reload it if it was already open). | The new member's row: their name, their address, a **Role of ...** select on Member and a red **Remove ...** button. In Invitations the invitation is gone (accepted). |
| 24 | Change the new member's role to **Admin**. Then make them **Owner**, and look at your own row. | Each change: one `PATCH` answering `204`, a green "The role of ... is changed.", and the list asked again. Once there are two owners, your **Leave the organization** is a red button (it would open a confirmation): you are no longer the only owner. Set them back to Member. |
| 25 | Press **Remove ...** on their row: first **Cancel** (or Escape), then again and confirm with the red **Remove**. Then reload the private window. | A dialog "Remove ...?" opens with **focus on Cancel**; Cancel sends nothing. Confirmed: one `DELETE /api/organizations/<id>/members/<their id>` answering `204`, a green "... is removed from the organization.", and their row is gone. The private window, reloaded, lands on "Create an organization": they are no longer a member. |
| 26 | Invite another address, then **Revoke** it (Cancel first, then confirm). Open its Mailpit link in the private window. | Revoke: a dialog starting on Cancel, then `DELETE …/invitations/<id>` answering `204` and "The invitation to ... is revoked. Its link no longer works." The link opens "This invitation cannot be used" with "This invitation link is not valid or has expired." and nothing else. |
| 27 | Narrow the window to **390 px** and walk steps 15, 18 and 20 again. | Nothing scrolls sideways; each member row and invitation row wraps; the invite dialog fits the width; the focus ring is visible on every field, select and button. |

### Projects (projects stop 4)

Go on from the table above: the first window is you, the owner of `Ada's studio`; the private window is still signed in as the person you removed in step 25. *Written on 2026-11-27 from what the automated tests show (`apps/web/test/screens/projects.test.tsx` and `project.test.tsx`, against the fake API; `packages/db/test/api-projects.test.ts` for the real routes); not yet walked by hand. If a step does not answer as written, the step is wrong: say so.*

| # | Do | You should see |
|---|---|---|
| 28 | As the owner, press **Overview**. Press **New project**, press **Create project** with the field empty, then type `Harbour plan` and create it. | `GET /api/organizations/<id>/projects` (`200`, `{"projects":[]}`) and "No projects yet". Empty: "Enter a name for the project." under the field, **no request**. Created: one `POST …/projects` answering `201`, the dialog closes, a green "The project Harbour plan is created.", and a table "Projects" with one row: the name as a link, an indigo **Created by you**, and the created and updated dates. The list is asked again (`GET …/projects`); the membership and your organizations are **not**. |
| 29 | **New project** again with `Harbour plan`; then with `harbour plan`. | The first: the dialog stays open and the field says "Another project in this organization already has this name. Names are compared exactly, capital letters included." (`409 project_name_taken`). The second is created: names are case-sensitive (ADR 0015, a stated limit). |
| 30 | Press **Harbour plan** in the table. | Its page at `/organizations/<id>/projects/<project id>`, focus on the heading "Harbour plan", an **All projects** link, the dates and the badge; a card "Name" with the field and **Save name greyed out** with "Change the name to save it."; a card "Delete" with a red **Delete this project** button. One `GET …/projects/<project id>` (`200`) carrying `canRename: true` and `canDelete: true`. |
| 31 | Rename it to `Harbour plan, phase two` and press **Save name**. | One `PATCH …/projects/<project id>` (`200`, with `x-csrf-token`), a green "The project is renamed.", and the heading changes. **All projects**: the row shows the new name and a later "Updated" date only if the day changed. |
| 32 | Invite the private window's address again as **Member** (Invitations), open the new Mailpit link in the private window and press **Accept invitation**. | The private window lands in `Ada's studio`, on its projects: both rows, **no** "Created by you" on either, and a **New project** button (a member may create). |
| 33 | In the private window, create `Member project`; then open **Harbour plan, phase two**; then open **Member project**. | `Member project` has the badge. On `Harbour plan, phase two` the name is **plain text**: no field, no Save, no Delete (`canRename: false`, `canDelete: false` in its `GET`). On `Member project`: the rename field and Save, and still **no** Delete card (deleting is for admins and owners). |
| 34 | Back as the owner, open **Harbour plan, phase two** and press **Delete this project**: first **Cancel** (or Escape), then again and confirm with the red **Delete project**. | A dialog "Delete this project?" with **focus on Cancel**; Cancel sends nothing. Confirmed: one `DELETE …/projects/<project id>` answering `204`, the projects list, and a toast at the bottom of the window: "The project Harbour plan, phase two is deleted.", which closes by itself after about five seconds (hover or focus keeps it). The row is gone; **no** `GET` of the deleted project follows. In the private window, opening its old address says "This project is not available. It may have been deleted." with **All projects**. |
| 35 | Narrow the window to **390 px** and walk steps 28, 30 and 34 again; create a project with a very long name. | Nothing scrolls the page sideways (the table scrolls inside its own box), the long name wraps in the table and in the heading, the dialogs fit the width, the toast stays inside the window, and the focus ring is visible on every link, field and button. |

### The audit log (projects stop 5)

Go on from the table above: the first window is you, the owner of `Ada's studio`, who created, renamed and deleted a project and invited the private window's person (steps 28 to 34); the private window is that person, now a **member**. *Written on 2026-11-30 from what the automated tests show (`apps/web/test/screens/audit.test.tsx` against the fake API; `packages/db/test/api-audit-events.test.ts` for the real route); not yet walked by hand. If a step does not answer as written, the step is wrong: say so.*

| # | Do | You should see |
|---|---|---|
| 36 | As the owner, look at the shell, then press **Audit log**. | **Audit log** is the last entry of the navigation. The page "Audit log", focus on its heading, the sentence "Who changed what in this organization, newest first. Newer events appear when you refresh.", the filters (Action, Actor, From, Before, **Apply filters**) with "Days and times on this page are in your browser's time zone (…)" naming your zone, and a table "Audit events, newest first" with When, Actor, Action and Target. In the Network tab: one `GET /api/organizations/<id>/audit-events` (no query string), one `GET …/projects` and one `GET …/members`, each `200`. |
| 37 | Read the rows from the top. | Newest first, among others (steps 18 to 21 add more invitation rows): **Project deleted**, **Project renamed** and **Project created** of `Harbour plan, phase two`, all three with the target "A deleted project": it was deleted in step 34 and the log keeps ids only, so its names are gone (ADR 0015 D4 = B). **Project created** of `harbour plan` (yours) and of `Member project` (by the member), each with its CURRENT name. **Invitation accepted** (step 32), **Invitation created** and **Invitation revoked** (step 26), **Member removed** (step 25), **Role changed** (step 24: the screen does not show the roles, a stated limit), **Settings changed** (step 7, target "This organization"), and at the bottom **Member added** with you as actor and target (creating the organization made you its owner). A person shows their name with the address under it; an invitation shows the invited address. No cell is empty. |
| 38 | Open **Action**, choose **Project renamed**, press **Apply filters**. | The address ends with `?action=project.renamed`, focus stays on **Apply filters**, one `GET …/audit-events?action=project.renamed`, and only "Project renamed" rows. Press the browser's **Back**: the previous list, and the Action field shows "Any action" again. Choose **Plan changed** and apply: "No matching events" and **Clear filters**, which brings every row back and empties the address. |
| 39 | Choose a **From** day after today and apply; then clear it. Open **Actor**. | Nothing matches (the request carries `occurredFrom=` your local midnight in UTC, for example `…T22:00:00.000Z` in Athens in winter). The Actor list is "Anyone" and the current members with their addresses, with the sentence that only current members are listed (the person removed in step 25 and invited again is listed once, as a member now). |
| 40 | **Load more:** this needs more than 50 events. Create projects until the log holds more than 50 (each create is one event), then reload the audit log. | Fifty rows and **Load more**. Press it: one more `GET …/audit-events?cursor=…`, the first fifty rows stay where they were and the older ones follow; at the end the button is gone and focus is on "That is the oldest event." With a filter applied, the request of Load more carries the filter AND the cursor. |
| 41 | In the private window (the member), look at the shell; then type `http://127.0.0.1:5180/organizations/<the id>/audit`. Then narrow the owner's window to **390 px** and walk steps 36 and 38 again. | The member has **no Audit log** entry. The typed address shows "Audit log" with "Your role in this organization does not include its audit log. …" and **no** `GET …/audit-events`, `…/projects` or `…/members` request. At 390 px: the filters are one column, the table scrolls inside its own box (the page never scrolls sideways), every name wraps, and the focus ring is visible on every field, select and button. |

**What the tests prove instead of a person:** an admin's view (no controls on the owner's and other admins' rows, only Member and Viewer offered), and a viewer's view (no addresses, no controls), in `apps/web/test/screens/members.test.tsx` and `invitations.test.tsx`; another account opening an invitation link (one sentence that never shows the invited address) and the log-in-and-come-back path of a verified address, in `test/screens/accept-invitation.test.tsx`.

## Run the browser tests (auth stop 8a)

The real-browser suite (Playwright with Chromium, `apps/web/e2e`) walks the whole auth journey of the table above by itself, and since orgs-and-invites stop 7 the organizations journey too (and since projects stop 6 the projects journey, `e2e/projects.spec.ts`: a member, an admin and the owner, the team set up through the API, the audit log read, filtered and paged) (`e2e/organizations.spec.ts`: an owner invites, the invitee registers from the emailed link in a second browser and joins, the owner changes their role and removes them, and their next request lands on the chooser), runs axe with colour contrast on every auth screen and every organization screen at 390 and 760 px, checks for a horizontal scroll and for a visible focus ring, and checks that focus moves to the new page's heading after a page change. It drives the **real** API, worker, database and Mailpit, and the **production build** of the web app (served by `vite preview` with the same `/api` proxy as the dev server); only the dev-only `/design` page is checked on a dev server, because it is not in the build. Nothing is faked.

**It is not part of `pnpm test`,** on purpose: it needs a browser binary, two free ports and Mailpit, it takes about two minutes, and ADR 0008 rule 4 keeps it in a job of its own in CI (the `e2e` job, auth stop 8b; see Continuous integration below), so a flaky browser cannot hide a red security suite. Its own support code (what each process receives, the link reader, the "no fixed sleeps" scan) is tested by `apps/web/test/e2e-support.test.ts`, and its database CLI by `packages/db/test/e2e-database.test.ts`, which are part of `pnpm test`.

**Once per machine, the browser** (Chromium of the pinned `@playwright/test` 1.64.1: Chrome for Testing 156.0.8078.4, revision 1248, downloaded from Microsoft's CDN into `%LOCALAPPDATA%\ms-playwright`; a revision already there is reused):

```powershell
pnpm --filter "@saas/web" exec playwright install chromium
```

**Each time, one command** (Docker Desktop running; Windows PowerShell, from the repository root):

```powershell
docker compose up -d --wait   # PostgreSQL and Mailpit
pnpm e2e                      # pnpm build (tsc -b, then vite build), then the suite
```

The suite reads `ADMIN_DATABASE_URL` and the three role URLs from your environment or from `.env`, as the database tests do. **They must be the four URLs of `.env.example`**: an older `.env` whose role URLs still name `saas_dev` stops at "the suite's database step create failed" with the bootstrap's message. Copy the four lines from `.env.example` into `.env`, or set them in the PowerShell session first (`$env:RUNTIME_DATABASE_URL = "..."`).

**What you see.** No window opens (headless). After about 20 seconds of setup, one line per test, for example:

```text
Running 46 tests using 1 worker
  ok  1 [chromium] › e2e\accessibility.spec.ts:141:9 › at 390 px › sign-up: axe with colour contrast, no horizontal scroll, a focus ring on every Tab stop (2.6s)
  ...
  ok 46 [chromium] › e2e\projects.spec.ts:26:1 › the projects journey: a member creates, the admin renames and deletes, the owner reads the audit log, filters and loads more; a member has no audit log (12.2s)

rate-limit budget of this run (from 127.0.0.1; D1 = A, N398):
  ... (the table of "The rate-limit budget" below)

  46 passed (2.9m)
```

and exit code 0. A failure prints the step and the assertion, and keeps a **trace and a screenshot of that test only**. **Every run has an evidence folder of its own**, `reports/e2e/runs/<UTC time>-<random>/` (git-ignored, like all of `reports/`): `artifacts/` (the trace, the screenshot and `error-context.md` of each failed test), `logs/` (`api.log`, `worker.log` and `web.log` of that run) and `results.json`. A run that does not pass ends with "This run did not pass ... Its evidence is kept in <the folder>"; `reports/e2e/last-run.txt` names the latest folder whatever the result. No later run writes to or deletes an earlier run's folder, so delete old ones yourself when you no longer need them. Open a trace with `pnpm --filter "@saas/web" exec playwright show-trace <the trace.zip path it prints>`. (Before this, every run emptied one shared folder, and one failure of this stop lost its trace that way: brief, note N247.)

**What it starts, and how it is stopped.** `apps/web/e2e/support/global-setup.ts`, in this order, each step waiting on a condition with a time limit:

0. **First, the database URLs leave its own environment:** the setup keeps a copy of the four for step 1 and its teardown, and deletes them from Playwright's environment, so the test workers Playwright starts afterwards hold none of them (`e2e/environment.spec.ts` checks it in a real worker; auth stop 8b, note N252).
1. **A database of its own:** `node packages/db/dist/test/support/e2e-database.js create` makes an empty database, sets the roles as `ops bootstrap` does, runs the real `ops migrate`, and clones it (`saas_test_<run>_<random>`). It is never your `saas_dev`, and the suite refuses to start on any other name. Only this step sees the admin and migration URLs. Then `e2e-database.js seed <run id>` seeds the account pool into it (see "The accounts" below), with the same copy of the URLs.
2. **The compiled API** on `127.0.0.1:3190`, with that database's runtime URL, `APP_BASE_URL=http://127.0.0.1:5190` and a rate-limit key made for this run.
3. **The compiled worker**, with the same runtime URL and Mailpit's SMTP port (it sends the suite's emails).
4. **`vite preview`** on `127.0.0.1:5190`: the production build in `apps/web/dist`, made by `pnpm build` (the command CI's Build step runs: `tsc -b`, then each workspace's `build` script, which for the web app is `vite build`), with the same `/api` proxy and `Referrer-Policy` header as the dev server. The setup refuses a build that is missing or older than the web sources.
5. **A Vite dev server** on `127.0.0.1:5191`, for the `/design` checks only.

Each process starts from an empty environment plus `PATH` and the Windows system variables, so nothing else in your shell reaches it. The ports are not the development ones, so the suite runs beside `pnpm dev`; other free ports are set with `E2E_API_PORT`, `E2E_WEB_PORT` and `E2E_DESIGN_PORT`. At the end, **also when a test fails**, the teardown stops the four processes (on Windows `kill()` ends them at once; on Linux they get SIGTERM first), prints the rate-limit budget (below), drops the database and its template, and deletes from Mailpit the messages sent to this run's addresses (`e2e-<run>-...@e2e.example.test`) and no others. If the run is killed outright (the terminal closed), a process may be left holding its port (the next run then fails at once, naming the port: end it in Task Manager), and the database is swept by the next run once it is an hour old and unused.

**The accounts: a seeded pool, one per test** (the projects step's housekeeping pull request; brief, notes N396 to N401). Every request of the suite comes from `127.0.0.1`, and the API allows 10 sign-ups an hour from one address, so the suite does not sign up an account for each test any more. Right after step 1 below, the setup seeds 20 verified accounts into the run's database with `e2e-database.js seed <run id>`: the addresses (with the run's tag) and run-time passwords go to its **standard input**, never on the command line; it hashes them with the API's own hasher (`apps/api/dist/test/support/hash-passwords.js`, run as its child, with no database URL) and stores each through the data layer's sign-up and verify functions. The test workers get only the addresses and passwords (`E2E_ACCOUNT_POOL`). A test that needs an account asks for the `account` fixture and gets one nobody else has (a claim file created exclusively in the run's folder); if all 16 are claimed, the test fails with "the account pool is empty ... Raise ACCOUNT_POOL_SIZE", never with a 429. Only the auth journey signs up through the form, and the production limits are unchanged.

**The rate-limit budget.** Every call of the suite that uses up a per-address limit (log in, sign up, verify, forgot password, resend, reset, and the invitation link's preview and register) is made by a helper in `e2e/support/fixtures.ts` that first records it in the run's ledger. The call that would go past a limit is refused before it is sent, with a message that names the limit. At the end, the teardown reads what the API itself counted (the run's `rate_limits` rows), prints this table, and fails the run if any line's `ledger` and `measured` differ:

```text
rate-limit budget of this run (from 127.0.0.1; D1 = A, N398):
bucket                   limit  window  ledger  measured  headroom
login-address            30     15 min  22      22        8
sign-up-address          10     60 min  1       1         9
...
account pool: 15 of 20 claimed
```

`headroom` is how many more calls of that kind one run may make. The table is also saved as `rate-budget.txt` in the run's folder. **When you add a test**, take the `account` fixture instead of signing up, and log in with `logInThroughScreen` or `submitLogin` (never a click on "Log in" yourself: `apps/web/test/e2e-pool-and-ledger.test.ts` finds that). If the teardown says a bucket's rows differ from the ledger, the message names the bucket: a call is being made that no helper declares.

**At CI's speed on a fast machine.** `E2E_CPU_THROTTLE=4 pnpm e2e` (PowerShell: `$env:E2E_CPU_THROTTLE = "4"` first) runs every test's page with Chromium's CPU throttled fourfold. Unset, nothing changes. It exists because a failure of CI's slower runner did not show here until the timing was measured (brief, note N395); the checks now wait for the screen to be still before axe measures.

**Mailpit's messages.** The suite never reads, waits for or deletes a message it did not cause, so your own messages in `http://127.0.0.1:8025` stay. During a run you can watch its emails arrive there.

## Run the production image (going-public stop 3)

The image the host will run is built from the [Dockerfile](../Dockerfile): one container with Caddy (the built web app, and `/api` sent to the API with the prefix removed), the API and the worker, started by a bash supervisor behind tini that stops the whole container when any of the three exits. It runs on `debian:bookworm-slim` pinned by digest, with only the `node` binary copied from the pinned Node image, so no npm, corepack or yarn is in any layer (stop 4, the owner's option A; brief, N445 (10)) ([deploy/supervisor.sh](../deploy/supervisor.sh), [deploy/Caddyfile](../deploy/Caddyfile); ADR 0016's amendment "2026-12-07: stop 3"). It also holds `ops`, for the deploy's migrations.

```powershell
pnpm image
```

builds the image (`saas-platform:image-check`) and runs it the way the host will, with the production settings: `NODE_ENV=production`, sign-up off, `TRUSTED_PROXY_HOPS=1`, a `RUNTIME_DATABASE_URL` with `sslmode=verify-full`, and the `http` mail transport (since stop 7 the only one production accepts). It does **not** use the compose database: it starts its own throwaway `postgres:18.6-trixie` with TLS and a fake of the mail provider's API over HTTPS (`tools/src/image/fake-mail-api.ts`, run by the image's own Node, so no other image is pulled) on a Docker network of its own, with certificates from a CA made for that run only, which the container trusts through `NODE_EXTRA_CA_CERTS` (a file mounted at run time, never in the image). Every password, and the fake provider's key, is generated for the run. At the end it removes its containers, its network and its certificates; the image stays.

What it checks, each case printed as `ok` or `FAIL`: what the image holds (no test, no `dev/` code, the three programs and the migrations, user `node` at uid 1000); the runtime base (since stop 4 the image runs on Debian slim with only the `node` binary copied from the pinned Node image: its Debian release and glibc must equal the Node image's, and `node --version` the pinned version); Node's own argon2 (`node:crypto`) hashing and checking a random password with the app's password module inside the image; **no secret in the image** (since stop 4, the same check the publish workflow runs before a push; see "Scan the image for secrets" below); `ops bootstrap` and `ops migrate` from the image; the container ready at `--memory 512m --cpus 0.1` (Render's free instance); the security headers and the routes through Caddy; a job taken by the worker (an email sent to the fake provider over HTTPS, after the worker's key check at start: one message, from the test sender, its `Message-ID` also its idempotency key); the login page in Chromium under the CSP (`apps/web/e2e-image`, so the browser must be installed: see "Run the browser tests" above); the memory of each process at rest and under a short load (**information only**: the real measurement is on the instance, stop 4), and since stop 4 a `memory` log line from the API and the worker (each Node process logs `rssMiB`, `heapUsedMiB` and `externalMiB` at start and every 60 s, the source of the memory numbers on Render, which has no shell); SIGTERM while a login is half sent (the login is answered, then every process exits 0); each of Caddy, the API and the worker killed in turn (the container stops with 137); and four refusals to start (a superuser URL: 78; no trusted CA, so `verify-full` fails: 69; no `CADDY_TRUSTED_PROXIES`: 78; a mail API key the provider refuses: 69).

It needs Docker Desktop running and takes about ten minutes, most of it the start at a tenth of a CPU. It is not part of `pnpm test`; CI runs it in the `image` job.

**Scan the image for secrets** (going-public stop 4, ADR 0016's amendment of 2026-12-09):

```powershell
pnpm image:scan saas-platform:image-check
```

scans any built image the way the publish workflow does before it pushes. First a **control**: it builds a throwaway image on top of the one named, with a random AWS-shaped key and a random password inside a URL in a file deleted in a later layer, a `.env` file and an extra environment variable, and the scan must catch all four without printing a planted value; if it misses one, the scanner is not trusted and the scan fails whatever the image shows (the image is still scanned, so the report shows both). Then the image: its environment variable **names** against an allow-list (values are never printed), every file name in every layer against forbidden names (`.env*`, keys, `.ssh`, `.npmrc` and other credential files, `.git`, shell histories), and Gitleaks (the same image and digest as CI's `secret-scan`, no network, read-only, `--redact`) over every layer, unpacked to plain tar files first because Docker 29 saves compressed layers that Gitleaks would skip as binary. It fails if Gitleaks read less than 10 MB. It **fails closed** on anything it could not read (the owner's option A, stop 4): every blob of the saved image must match its sha256 digest, a tar cut short or not a tar is refused, a file whose name says compressed but whose bytes are plain text (Debian keeps one, `builtins.7.gz`) is also copied as text with no dot left in its name (Gitleaks opens any path that contains `.gz` as gzip), and any `ERR`, `WRN` or `FTL` line from Gitleaks fails the scan, except an `ERR` on an entry whose tar header says it has no data (a symlink, or a hardlink to a file of the same layer) or on a file that was copied as text. The summary line counts what was excused. From the same layer listing it also fails on any package manager in any layer (npm, npx, corepack, yarn, pnpm; the owner's option A for the minimatch finding, stop 4), and on an empty listing. The image's Gitleaks configuration is [deploy/gitleaks-image.toml](../deploy/gitleaks-image.toml): the repository's rules, with no entry of its own (its one entry, for a constant in Node's C++ headers, was removed with the headers in stop 4; brief, N445 (10)); a new entry needs a finding on the whole image and stays as narrow as that finding. Needs Docker; under a minute. **Never** run Gitleaks at `--log-level debug` or `trace` on a real secret: at those levels it prints the decoded match even with `--redact`.

**Run the container by hand.** The image refuses to start without its settings. `CADDY_TRUSTED_PROXIES` names the addresses whose `X-Forwarded-For` Caddy keeps (on Render `private_ranges`, with `TRUSTED_PROXY_HOPS=1`: chosen in stop 4 because no forged header moved the key; it is not the visitor's: every visitor gets the same key, brief N446 (18), and finding the real client address comes before stop 6), and `RUNTIME_DATABASE_URL` must carry `sslmode=verify-full`, so a database without TLS (the compose one) is refused: that is the production rule, and `pnpm image` is the way to see the image run locally.

## Production email: Resend's HTTP API (going-public stop 7)

Everyday analogy: in the workshop, letters go into a practice letterbox (Mailpit). On the street, the shop hands them to a courier (Resend) by filling in a form at the courier's counter (an HTTPS request), because the street has no post box for our own van (Render's free services cannot open SMTP connections). Until the shop has its own address (a domain), the courier lends its own return address, and will only deliver letters to the shop's owner.

Production runs the worker with `MAIL_TRANSPORT=http`, `MAIL_API_KEY` (a Resend key with **sending access only**, set as an environment secret on the host, never in a file of this repository) and `MAIL_FROM=onboarding@resend.dev` (Resend's test sender: there is no domain of the project yet, ADR 0016's amendment "2026-12-08: stop 7"). Before it takes a job the worker checks the key with `GET /domains`, which sends nothing: a key limited to sending is answered 401 `restricted_api_key` and the worker starts; a wrong key exits 69 at once ("worker failed to start" with `cause` `http`, which stops the container: an answer is never tried again); a provider that cannot be reached (a time-out of 10 s at start, a refused or reset connection, a name that does not resolve) is tried again, up to 4 attempts within 60 s, then exits 69 the same way; a full-access key exits 78. **Until the project has its own domain, mail reaches only the address of the Resend account**: any other recipient is refused (403) and the job goes to the dead-letter queue.

Development keeps SMTP to Mailpit; you do not need a Resend account to work on this repository.

## Try the auth flow without the web app

This drives sign-up, verification, login, logout, forgot password and reset by hand from **Windows PowerShell 5.1**, with no browser. Steps 1 to 7 were run exactly as written on 2026-11-09; steps 8 to 10 on 2026-11-10. Since stop 7a the browser walk-through above covers steps 1 to 7; since stop 7b it also covers forgot password and reset (steps 11 to 14 there), so steps 8 to 10 here are for checking the API alone.

**Before you start.** Your `.env` must have `APP_BASE_URL`, `RATE_LIMIT_KEY_SECRET`, `MAIL_FROM` and the mail settings of `.env.example`, and the role URLs of `.env.example`. Then, in three terminals:

```powershell
docker compose up -d --wait        # PostgreSQL and Mailpit
pnpm build                         # the apps' dev scripts run the compiled code
pnpm --filter "@saas/ops" migrate  # once: the tables and the job queues
pnpm --filter "@saas/api" dev      # the API on http://127.0.0.1:3100
pnpm --filter "@saas/worker" dev   # the worker, which sends the email
```

In a fourth terminal, set the values the other steps use. The `Origin` header is what the CSRF check needs: it must equal the origin of `APP_BASE_URL`.

```powershell
$api = 'http://127.0.0.1:3100'
$origin = @{ Origin = 'http://127.0.0.1:5180' }
$json = 'application/json'
$email = 'try-' + (Get-Random) + '@example.test'
$password = 'correct horse battery ' + (Get-Random)
```

**1. Sign up.** Should print `status: check_email`. It is the same answer whether or not the address has an account.

```powershell
Invoke-RestMethod -Method Post -Uri "$api/auth/sign-up" -Headers $origin -ContentType $json -Body (@{ name = 'Try Me'; email = $email } | ConvertTo-Json)
```

**2. Copy the token from the email.** Open http://127.0.0.1:8025 and open "Confirm your email address". The link looks like `http://127.0.0.1:5180/verify#token=...`. Do not follow it here (the browser walk-through above does that): copy the text after `#token=`.

```powershell
$token = 'paste the token here'
```

**3. Set the password.** Should print `status: verified`. No session is created, so log in next. Sending the same token again is a `400` with `invalid_or_expired_token`. A password under 12 characters is a `400` with `password_too_short`, and the token still works.

```powershell
Invoke-RestMethod -Method Post -Uri "$api/auth/verify" -Headers $origin -ContentType $json -Body (@{ token = $token; password = $password } | ConvertTo-Json)
```

**4. Log in and keep the cookie.** Should print `200`. A wrong password or an unknown address is a `401` with `invalid_credentials`.

`-SessionVariable` does **not** work here. The cookie is `Secure` and this API is plain `http`, so a web session stores it and then refuses to send it (`GET /auth/me` answers `401`). A `Cookie` entry in `-Headers` is not sent either. So this copies the value into a web session as a plain cookie. A browser's handling of the real cookie is proven in the real-browser stop.

```powershell
$login = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$api/auth/login" -Headers $origin -ContentType $json -Body (@{ email = $email; password = $password } | ConvertTo-Json)
$login.StatusCode
$csrfToken = ($login.Content | ConvertFrom-Json).csrfToken
$pair = ($login.Headers['Set-Cookie'] -split ';')[0] -split '=', 2
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$session.Cookies.Add((New-Object System.Net.Cookie($pair[0], $pair[1], '/', '127.0.0.1')))
```

**5. Ask who you are.** Should print `user` (your id, name, email and `emailVerifiedAt`) and the same `csrfToken` as the login.

```powershell
Invoke-RestMethod -Uri "$api/auth/me" -WebSession $session | ConvertTo-Json
```

**6. Log out.** Should print `204`. A state-changing request with a session also needs the CSRF token. The body is `{}` because Windows PowerShell gives a `POST` with no body a form content type, which the CSRF check refuses.

```powershell
(Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$api/auth/logout" -WebSession $session -ContentType $json -Body '{}' -Headers ($origin + @{ 'X-CSRF-Token' = $csrfToken })).StatusCode
```

**7. Check the session is gone.** Should fail with `401` and `unauthorized`. Logging out again gets the same `401`, and the session stays gone.

```powershell
Invoke-RestMethod -Uri "$api/auth/me" -WebSession $session
```

**8. Forgot the password.** Should print `status: check_email`. It is the same answer for an unknown address, which gets no email; an address that was never verified gets a new "Confirm your email address" instead. Log in first (step 4) if you want to see the reset end that session too.

```powershell
Invoke-RestMethod -Method Post -Uri "$api/auth/forgot-password" -Headers $origin -ContentType $json -Body (@{ email = $email } | ConvertTo-Json)
```

**9. Copy the reset token and choose a new password.** In Mailpit, open "Reset your password". The link looks like `http://127.0.0.1:5180/reset#token=...` and works for 1 hour; copy the text after `#token=`. The reset should print `status: password_reset`. It signs you out everywhere and does not log you in. A second email, "Your password was changed", arrives with a login link and a reset link and no token. The same token again is a `400` with `invalid_or_expired_token`, and so is the verification token of step 2.

```powershell
$resetToken = 'paste the reset token here'
$newPassword = 'another horse battery ' + (Get-Random)
Invoke-RestMethod -Method Post -Uri "$api/auth/reset-password" -Headers $origin -ContentType $json -Body (@{ token = $resetToken; password = $newPassword } | ConvertTo-Json)
```

**10. The old session and the old password are dead, and the new password works.** The first line fails with `401` (the cookie of step 4, if you logged in again before step 8). The second fails with `401` and `invalid_credentials`. The third prints `200`.

```powershell
Invoke-RestMethod -Uri "$api/auth/me" -WebSession $session
Invoke-RestMethod -Method Post -Uri "$api/auth/login" -Headers $origin -ContentType $json -Body (@{ email = $email; password = $password } | ConvertTo-Json)
(Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$api/auth/login" -Headers $origin -ContentType $json -Body (@{ email = $email; password = $newPassword } | ConvertTo-Json)).StatusCode
```

Changing the password while logged in is `POST /auth/change-password` with `{ currentPassword, newPassword }`, the session and the `X-CSRF-Token`, like step 6. It answers a new `csrfToken` and a new cookie, and the old cookie stops working. `POST /auth/logout-all` ends every session of the account.

| What you see | What it means |
|---|---|
| `403` with `csrf_rejected` | The `Origin` is not the origin of `APP_BASE_URL`, or the `X-CSRF-Token` is missing or wrong. The API log has the reason as a code. |
| `429` with `rate_limited` | A limit: for example 3 sign-ups per email per hour, 3 forgot-password requests per email per hour, or 5 password changes per account per hour. Wait for the `Retry-After` seconds, or use another address. |
| `400` with `invalid_current_password` | Change password: the current password is wrong, or it was changed (by a reset, say) since you typed it. The session is kept. |
| No email in Mailpit | The worker is not running, or `SMTP_HOST` and `SMTP_PORT` differ from `.env.example`. |

## Try the organization routes

The organization routes live under `/organizations/:organizationId`. Today there is one, the audit log read: `GET /organizations/:organizationId/audit-events`, for owners and admins (`audit:read`). This section calls it as each of the four roles from **Windows PowerShell 5.1**, and shows the `404` that a stranger, an unknown organization and a malformed id all get. *Written on 2026-11-19 from what the automated tests show (`packages/db/test/api-audit-events.test.ts`); not yet run by hand from start to end. If a step does not answer as written, the step is wrong: say so.*

**How the four roles are made.** The API has no route that creates an organization or adds a member yet (that is the orgs-and-invites step). So the organization and the membership are written with SQL, as the container's superuser (a local shortcut, never a production path). You use **one** account and change its role between calls. That also shows that a role change takes effect on the very next request with the same session. The cookie is a real session from the real login.

**Before you start.** Do steps 1 to 4 of "Try the auth flow without the web app" above, in the same PowerShell window, so that `$api`, `$origin`, `$email` and `$session` are set and you are logged in. The API and PostgreSQL are as in that section. **If your local database was migrated before the audit foundation** (no `audit` schema: `docker compose exec postgres psql -U saas_dev -d saas_dev -c "\dn"`), run `pnpm --filter "@saas/ops" migrate` again; it is safe to repeat, and migration 0005 adds the audit tables.

**1. Make organization A, make yourself its owner, and add one event to read.** `-T` gives `psql` no terminal, and `-qtA` prints only the value. The event is written the way the API's writer writes it: the event, then your snapshot (your address and name) as its actor.

```powershell
function Sql($text) { (docker compose exec -T postgres psql -U saas_dev -d saas_dev -v ON_ERROR_STOP=1 -qtAc $text | Out-String).Trim() }
$me   = Sql "SELECT id FROM users WHERE email = '$email'"
$orgA = Sql "INSERT INTO organizations (name) VALUES ('Try org A') RETURNING id"
$orgB = Sql "INSERT INTO organizations (name) VALUES ('Try org B') RETURNING id"
Sql "INSERT INTO memberships (organization_id, user_id, role) VALUES ('$orgA', '$me', 'owner')"
Sql "WITH e AS (INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_user_id, actor_role, target_type, target_id) VALUES ('$orgA', 'project.created', 'user', '$me', 'owner', 'project', gen_random_uuid()) RETURNING id, occurred_at, organization_id) INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, subject_user_id, email, display_name) SELECT e.id, e.occurred_at, e.organization_id, 'actor', u.id, u.email, u.name FROM e JOIN users u ON u.id = '$me'"
"me=$me orgA=$orgA orgB=$orgB"
```

**2. A helper that prints the status and the body**, for the answers that `Invoke-WebRequest` treats as errors (`4xx`). The session cookie goes with `-WebSession $session`. A `GET` needs no CSRF token: the CSRF check does not apply to `GET` and `HEAD` (ADR 0013 D3). The `Origin` header is sent anyway, as a browser would; leaving it out changes nothing on a `GET`.

```powershell
function Try-Org($org, $query = '', $web = $session) {
  $uri = "$api/organizations/$org/audit-events$query"
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $uri -WebSession $web -Headers $origin
    "$($r.StatusCode) cache-control=$($r.Headers['Cache-Control']) $($r.Content)"
  } catch {
    "$($_.Exception.Response.StatusCode.value__) $($_.ErrorDetails.Message)"
  }
}
function Set-Role($role) { Sql "UPDATE memberships SET role = '$role' WHERE organization_id = '$orgA' AND user_id = '$me'" }
```

**3. As each role.** The answers should be:

```powershell
Try-Org $orgA                 # owner:  200 cache-control=no-store {"events":[{... "action":"project.created" ... your email and name ...}],"nextCursor":null}
Set-Role 'admin';  Try-Org $orgA   # admin:  200, the same page
Set-Role 'member'; Try-Org $orgA   # member: 403 {"error":{"code":"forbidden","message":"Forbidden"},"requestId":"..."}
Set-Role 'viewer'; Try-Org $orgA   # viewer: 403, the same body
Set-Role 'owner'                   # back to owner for the next steps
```

**4. The one 404.** A stranger, an unknown organization and a malformed id get the same answer as a path that matches no route, so a caller cannot tell which organizations exist:

```powershell
Try-Org $orgB                                   # not a member of B:     404 {"error":{"code":"not_found","message":"Not found"},...}
Try-Org ([guid]::NewGuid().ToString())          # unknown organization:  404, the same body
Try-Org 'not-a-uuid'                            # malformed id:          404, the same body
```

**5. The query string.** The six parameters are `limit` (1 to 100), `cursor` (the `nextCursor` of the previous page), `action` (an event name such as `project.created`), `actorUserId`, `occurredFrom` and `occurredBefore` (`2026-11-19T10:00:00Z`). Anything else is one `400` that names nothing, `organizationId` included: the organization comes from the path and your membership, never from the query.

```powershell
Try-Org $orgA '?limit=1&action=project.created'   # 200, one event
Try-Org $orgA '?limit=0'                          # 400 {"error":{"code":"bad_request","message":"Bad request"},...}
Try-Org $orgA "?organizationId=$orgB"             # 400, the same body
```

**6. Removal and no session.** Removed, you get the `404` on the very next request with the same cookie; with no cookie at all, the `401` comes first, before any membership check.

```powershell
Sql "DELETE FROM memberships WHERE organization_id = '$orgA' AND user_id = '$me'"
Try-Org $orgA                                                        # 404
Try-Org $orgA '' (New-Object Microsoft.PowerShell.Commands.WebRequestSession)   # 401 {"error":{"code":"unauthorized",...}}
```

To clean up, delete organization B: `Sql "DELETE FROM organizations WHERE id = '$orgB'"`. Organization A cannot be deleted: its audit event refers to it (`ON DELETE RESTRICT`), and the log is append-only, so the event stays until retention drops its month (`ops audit-partitions`). Leave A in your local database, or start from an empty one.

| What you see | What it means |
|---|---|
| `401` on every call | The cookie is not sent or the session ended: repeat step 4 of the auth section. |
| `404` as the owner | The membership is missing (step 1), or the id in the path is not `$orgA`. |
| `403` as owner or admin | The role is not what you think: `Sql "SELECT role FROM memberships WHERE user_id = '$me'"`. |
| `ERROR: permission denied` from `Sql` | The command did not run as `saas_dev`, the container's superuser. |

## Try organizations and invitations

This walks the whole step from **Windows PowerShell 5.1**, with no browser: create an organization, invite an address, find the email in Mailpit, register from the link, change the new member's role, and remove them. *Written on 2026-11-24 from what the automated tests show (`packages/db/test/api-organization-routes.test.ts`, `api-invitation-routes.test.ts`, `invitation-email.test.ts`); not yet run by hand from start to end. If a step does not answer as written, the step is wrong: say so.*

**Before you start.** Do steps 1 to 4 of "Try the auth flow without the web app" above, in the same PowerShell window, so that `$api`, `$origin`, `$json`, `$session` and `$csrfToken` are set and you are logged in. The worker must run (`pnpm --filter "@saas/worker" dev`), because it sends the invitation email. If your local database was migrated before this step, run `pnpm --filter "@saas/ops" migrate` again; it is safe to repeat, and it adds migrations 0006 to 0009 and the `invitation.send` queue.

**1. A helper** that sends JSON with the CSRF token and prints the status and the body, including the answers `Invoke-WebRequest` treats as errors (`4xx`):

```powershell
function Call($method, $path, $body = $null, $web = $session, $csrf = $csrfToken) {
  $headers = $origin + @{ 'X-CSRF-Token' = $csrf }
  $request = @{ UseBasicParsing = $true; Method = $method; Uri = "$api$path"; WebSession = $web; Headers = $headers }
  if ($body -ne $null) { $request.ContentType = $json; $request.Body = ($body | ConvertTo-Json) }
  try { $r = Invoke-WebRequest @request; "$($r.StatusCode) $($r.Content)" }
  catch { "$($_.Exception.Response.StatusCode.value__) $($_.ErrorDetails.Message)" }
}
```

**2. Create an organization, and see it in your list.** Should print `201 {"id":"...","name":"Try workspace",...}`, then your organizations with `"role":"owner"`, then your membership: `"role":"owner"` and the permissions your role holds.

```powershell
$created = Call Post '/organizations' @{ name = 'Try workspace' }; $created
$org = ($created.Substring(4) | ConvertFrom-Json).id
Call Get '/organizations'
Call Get "/organizations/$org/membership"
```

**3. Invite an address.** Should print `201` with `"role":"member"` and `"sent":false`. A second invitation to the same address is `409 invitation_pending`; `"role":"owner"` is a `400` (an invitation never grants owner).

```powershell
$invitee = 'invitee-' + (Get-Random) + '@example.test'
Call Post "/organizations/$org/invitations" @{ email = $invitee; role = 'member' }
Call Post "/organizations/$org/invitations" @{ email = $invitee; role = 'member' }   # 409 invitation_pending
```

A few seconds later the worker has sent it: `Call Get "/organizations/$org/invitations"` shows `"sent":true`.

**4. Find the email in Mailpit.** Open http://127.0.0.1:8025 and open "You have been invited to a workspace", sent to the invited address. The link looks like `http://127.0.0.1:5180/invitations/accept#token=...`: copy the text after `#token=`. The email names your organization and the expiry date, and neither the role nor you.

```powershell
$inviteToken = 'paste the token here'
```

**5. Preview it, with no session.** Should print `200 {"organizationName":"Try workspace","role":"member"}`: the name and the role, never the invited address. A wrong token is `400 invalid_or_expired_invitation`, the same body for an unknown, expired, revoked or used one.

```powershell
$nobody = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Call Post '/invitations/preview' @{ token = $inviteToken } $nobody ''
```

**6. Register from the link, in a second session.** Should print `201 {"status":"registered"}` and **no** cookie: register creates the account and the membership, and the person logs in next. The same token again is the one `400`.

```powershell
$inviteePassword = 'invited horse battery ' + (Get-Random)
Call Post '/invitations/register' @{ token = $inviteToken; name = 'Invited Person'; password = $inviteePassword } $nobody ''
Call Post '/invitations/register' @{ token = $inviteToken; name = 'Again'; password = $inviteePassword } $nobody ''   # 400
```

Log in as the new member, as in step 4 of the auth section, into `$session2` and `$csrf2`:

```powershell
$login2 = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$api/auth/login" -Headers $origin -ContentType $json -Body (@{ email = $invitee; password = $inviteePassword } | ConvertTo-Json)
$csrf2 = ($login2.Content | ConvertFrom-Json).csrfToken
$pair2 = ($login2.Headers['Set-Cookie'] -split ';')[0] -split '=', 2
$session2 = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$session2.Cookies.Add((New-Object System.Net.Cookie($pair2[0], $pair2[1], '/', '127.0.0.1')))
Call Get '/organizations' $null $session2 $csrf2                       # your new organization, "role":"member"
Call Get "/organizations/$org/members" $null $session2 $csrf2          # names, roles and joined dates; NO "email" key for a member
```

**7. As the owner, change the new member's role.** First find their user id in the member list (as the owner you see the addresses). Should print `204`, and the list then shows `"role":"admin"`. Demoting yourself while you are the only owner is `409 last_owner`.

```powershell
$members = (Call Get "/organizations/$org/members").Substring(4) | ConvertFrom-Json
$newId = ($members.members | Where-Object { $_.email -eq $invitee }).userId
Call Patch "/organizations/$org/members/$newId" @{ role = 'admin' }      # 204
Call Get "/organizations/$org/members"                                   # the new member is "admin"
$meId = ($members.members | Where-Object { $_.email -ne $invitee }).userId
Call Patch "/organizations/$org/members/$meId" @{ role = 'member' }      # 409 last_owner
```

**8. Remove them.** Should print `204`. The removed person's very next request with the same session is the `404` every stranger gets.

```powershell
Call Delete "/organizations/$org/members/$newId"                         # 204
Call Get "/organizations/$org/membership" $null $session2 $csrf2          # 404 {"error":{"code":"not_found",...}}
```

| What you see | What it means |
|---|---|
| `403 csrf_rejected` | The `X-CSRF-Token` is missing or not this session's (step 1 of this section passes `$csrfToken`), or the `Origin` is not `APP_BASE_URL`'s origin. |
| No email in Mailpit | The worker is not running, or ran before `ops migrate` created the `invitation.send` queue (its log says so). |
| `400 invalid_or_expired_invitation` on the first preview | The token was not copied whole, or the invitation was revoked or has expired (7 days). |
| `429 rate_limited` | A limit of ADR 0014: 20 invitations an hour per person, 50 a day per organization, 10 organizations a day per person, 30 link requests per 15 minutes per address. |

## Try projects

This walks the project routes ([ADR 0015](adr/0015-projects-and-audit-screen.md)) from **Windows PowerShell 5.1**: create, list, rename as the creator and as another member, and delete as an admin. *Written on 2026-11-27 from what the automated tests show (`packages/db/test/api-projects.test.ts`); not yet run by hand from start to end. If a step does not answer as written, the step is wrong: say so.*

**Before you start.** Do "Try organizations and invitations" above up to and including step 7, and **stop before its step 8**, in the same PowerShell window: you need `Call`, `$org`, `$session` (you, the owner), and `$session2`, `$csrf2` and `$newId` (the invited person). The worker is not needed here.

**1. Make the invited person a member again** (step 7 made them an admin). Should print `204`.

```powershell
Call Patch "/organizations/$org/members/$newId" @{ role = 'member' }
```

**2. As the owner, create a project, and see the list.** Should print `201` with `"createdByYou":true,"canRename":true,"canDelete":true`, then `200 {"projects":[...]}`. The same name again is `409 project_name_taken`; names are case-sensitive, so `'try project'` would be a different name.

```powershell
$created = Call Post "/organizations/$org/projects" @{ name = 'Try project' }; $created
$projectId = ($created.Substring(4) | ConvertFrom-Json).id
Call Get "/organizations/$org/projects"
Call Post "/organizations/$org/projects" @{ name = 'Try project' }        # 409 project_name_taken
```

**3. As the member, list it.** Should print your project with `"createdByYou":false,"canRename":false,"canDelete":false`: a member sees every project, and the server says what they may do with each one.

```powershell
Call Get "/organizations/$org/projects" $null $session2 $csrf2
```

**4. As the member, rename the owner's project: refused.** Should print `403 {"error":{"code":"forbidden",...}}`, and the list still shows `Try project`. The member may rename only the projects they created.

```powershell
Call Patch "/organizations/$org/projects/$projectId" @{ name = 'Taken over' } $session2 $csrf2   # 403
Call Get "/organizations/$org/projects/$projectId"                                           # still "Try project"
```

**5. As the member, create and rename their own project.** Should print `201`, then `200` with the new name and `"createdByYou":true`. The member cannot delete it (`403`): deleting is for admins and owners.

```powershell
$mine = Call Post "/organizations/$org/projects" @{ name = 'Member project' } $session2 $csrf2; $mine
$mineId = ($mine.Substring(4) | ConvertFrom-Json).id
Call Patch "/organizations/$org/projects/$mineId" @{ name = 'Member project, renamed' } $session2 $csrf2   # 200
Call Delete "/organizations/$org/projects/$mineId" $null $session2 $csrf2                                 # 403
```

**6. As the owner, rename the member's project** (an owner or an admin renames any). Should print `200` with `"createdByYou":false`.

```powershell
Call Patch "/organizations/$org/projects/$mineId" @{ name = 'Renamed by the owner' }
```

**7. Make the member an admin, and delete as the admin.** Should print `204`, `204`, then `404` for the deleted project: the same `404` as an id that never existed or a project of another organization.

```powershell
Call Patch "/organizations/$org/members/$newId" @{ role = 'admin' }                          # 204
Call Delete "/organizations/$org/projects/$projectId" $null $session2 $csrf2                 # 204
Call Get "/organizations/$org/projects/$projectId"                                           # 404
```

**8. See the events.** As the owner, the audit log shows `project.created`, `project.renamed` and `project.deleted`, each with the project's id and never its name (ADR 0010 rule 14). The refused rename of step 4 and the 409 of step 2 recorded nothing.

```powershell
Call Get "/organizations/$org/audit-events"
```

You can now go back to step 8 of the section above (removing the invited person).

| What you see | What it means |
|---|---|
| `403 forbidden` on a rename | A member renaming a project someone else created; a viewer gets it on every write. |
| `404 not_found` | The id is not a project of this organization: it never existed, it was deleted, or it belongs to another organization. All three look the same. |
| `409 project_name_taken` | Another project of this organization has exactly that name. |
| `429 rate_limited` | ADR 0015 D3: 120 project writes (create, rename and delete together) an hour per person. |

## Checks

Run from the repository root. `pnpm test` includes the `packages/db` tests, which use a real PostgreSQL: start it first with `docker compose up -d --wait`. They create and drop their own throwaway `spike_*` databases with the `ADMIN_DATABASE_URL` of your `.env` (the server's superuser), and some of them run the real `ops` command line against those databases with the three role URLs, so `apps/ops` has to be built: `pnpm test` builds first, and a test run by hand refuses to go on, with the command that fixes it, when TypeScript says the build is out of date. When the database is down they fail with a message that says so. They never skip.

| Command | What it does |
|---|---|
| `pnpm lint` | ESLint with `--max-warnings 0` (boundary rules, skipped-test rule), then the Prettier check. |
| `pnpm format` / `pnpm format:check` | Rewrite or only check formatting. Docs and Markdown are not formatted. |
| `pnpm typecheck` | `tsc -b` over every workspace. |
| `pnpm test` | Builds, deletes old reports, then runs Vitest in every workspace. Writes `reports/vitest/<workspace>.json`. |
| `pnpm guard` | The skipped-test guard. **Run it after `pnpm test`:** it reads those reports and fails closed if they are missing. |
| `pnpm build` | `tsc -b`, then any workspace build script (the web production build). |
| `pnpm signals` | Starts the compiled api and worker, sends a real SIGTERM and SIGINT, and expects a clean exit. Since going-public stop 2 **both** connect to the database at start (the startup identity check), so **`RUNTIME_DATABASE_URL` must name a database bootstrapped by this version of `ops bootstrap` and migrated** (`ops bootstrap`, then `ops migrate`); without it the api and the worker cases fail. The startup-failure cases (no database: exit 69) run for both services. **Needs Linux:** on Windows it exits 2 with a message, on purpose. See "Continuous integration" below. |
| `pnpm e2e` | The real-browser suite (auth stop 8a): runs `pnpm build`, then starts a database of its own, the API, the worker, `vite preview` of the production build and a dev server for `/design`, and runs Playwright with Chromium. **Not part of `pnpm test`**; it needs `docker compose up -d --wait` and the browser installed once. See "Run the browser tests" above. |
| `pnpm image` | Builds the production image and runs it locally with the production settings, its own TLS database and STARTTLS mail server (going-public stop 3; see "Run the production image" above). Needs Docker and the Playwright Chromium; about ten minutes. **Not part of `pnpm test`**; CI runs it in the `image` job. |
| `pnpm image:scan <image>` | The image's secret scan alone, with its planted control (going-public stop 4; see "Scan the image for secrets" above): the step the publish workflow runs before it pushes, and a case of `pnpm image`. Needs Docker. **Not part of `pnpm test`**. |
| `pnpm --filter @saas/core test:mailpit` | The Mailpit contract test (sub-step 6): sends through the real SMTP transport to Mailpit and reads the message back over its HTTP API. **Not part of `pnpm test`** (the skipped-test guard bans a test that skips itself when a service is absent), so start Mailpit first with `docker compose up -d --wait mailpit`; when it is not running the test FAILS and says so. It reads `MAILPIT_SMTP_PORT`, `MAILPIT_UI_PORT` and `MAILPIT_HOST` (default 127.0.0.1). Running it in CI is a landing row of the hardening step. |

Packages are compiled (`tsc -b`), so an app sees `packages/shared` only after it is built. `pnpm dev` and `pnpm test` both build first.

### Test databases (step c2)

A `packages/db` test run builds **one template database** (`saas_tpl_<run id>`) with the real `ops migrate`, and every test file makes **its own clone** of it (`saas_test_<run id>_<random>`). Tests connect as `saas_runtime`, and setup that changes the schema connects as `saas_migration`. Everything is dropped at the end of the run. Nothing of this touches `saas_dev`.

- **How many files run at once** is computed from the server, not fixed: `K = floor((max_connections - superuser_reserved - reserved - 10) / 20)`, which is 4 on the compose server (`max_connections` 100). A server too small for even one file stops the run with a message that names `max_connections`. A test file may hold at most 20 connections; `trackClones(...).pool` refuses a bigger pool.
- **Run one test run at a time per server.** The cap is per run, so two runs together (for example `pnpm test` in two terminals) can exceed `max_connections` and fail with "too many clients". A server-wide semaphore is planned for the data foundation (landing table of the brief).
- **A killed run** leaves its template and clones behind. The next run drops harness databases that are older than an hour and have no session, without `FORCE`: one that somebody connected to after the listing is skipped (note N292). To remove them by hand: `docker compose exec postgres psql -U saas_dev -d postgres -c "\l saas_*"` lists them, and `DROP DATABASE <name> WITH (FORCE)` removes one.
- **The grants manifest:** `packages/db/grants-manifest.txt` lists every schema, table, sequence and function of the migrated database with its owner and the privileges of everyone but the owner. `grants-manifest.test.ts` compares it with a clone, in both directions, so **a migration that adds a table (or changes a grant) fails that test until the manifest is updated in the same commit.** To regenerate it: `GRANTS_MANIFEST_WRITE=1 pnpm --filter @saas/db exec vitest run test/grants-manifest.test.ts`. The test rewrites the file and then **fails on purpose**; read `git diff` (the lines are the access review), commit the file with the migration, and run the tests again without the variable.
- **The leak check:** at the end of a test file the harness checks that no connection to its databases is still open. A closed client is not gone from the server at the same instant, so the check looks again, at most 100 times, before it calls a session a leak (note N94). A real leak fails with what the server knows about the session (pid, state, `application_name`, last query, ages, client port). A run that prints "a session was still listed on look N and was gone on look N+1" met the race and passed.
- **The throwaway sweep** (`spike_*` databases older than an hour, once per test process) drops **without** `FORCE`: a database that somebody connected to after the sweep listed it is refused by PostgreSQL (55006) and skipped, so a sweep never ends another test's session (note N288). A `spike_*` database kept alive by a leaked session is therefore not swept; end that session (or drop it by hand as above).
- **The cron test keeps a report of every scenario** in `reports/db/cron/<UTC time>-<random>/` (git-ignored, one folder per run, never emptied): the jobs, the scheduler's forwards, the virtual window, the last claim and pg-boss's errors and warnings. A failing count check prints the same report and names the file (note N287).
- **The build guard:** the harness spawns the compiled `ops`, so it stops, with the command that fixes it, when TypeScript says the build is out of date. After editing a test file in `packages/db`, run `pnpm build` (or use `pnpm test`, which does) before running Vitest by hand.

The lint rules and the guard are proven by fixtures in `tools/` (see `docs/project-brief.md`, decision notes N16 to N27 (b3), N28 to N38 (b4) and N39 to N46 (b5)). Do not add an `eslint-disable` comment: it has no effect and fails the lint run. A real exception is a scoped override in `eslint.config.js` with its exceptions-register row (decision note N26).

## Continuous integration

The workflow is [.github/workflows/ci.yml](../.github/workflows/ci.yml); the decisions are in the brief (notes N39 to N46, N248 to N250 for `e2e`, N437 and N438 for `image`, and N442 and N443 for `secret-scan`, with [ADR 0017](adr/0017-secret-scanning.md)) and the diagram is [docs/diagrams/ci-pipeline.mmd](diagrams/ci-pipeline.mmd). It runs on a push to `main` and on pull requests, with six jobs:

| Job | What it runs |
|---|---|
| `check` | A `postgres:18.6-trixie` service (the tag of `compose.yaml`; the log must show 18.x), then frozen install, `pnpm audit --prod` (since going-public stop 2: any advisory on a production dependency fails the job, and so does a registry error; the one exception route is a GHSA id in `auditConfig.ignoreGhsas` of `pnpm-workspace.yaml` named by a decision note of the brief with its revisit condition, brief note N435), `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`. The service is published on port 5432, and the four database URLs (fake credentials: the service's own user as the admin, and the three roles) reach only the `pnpm test` step. |
| `guard` | The same PostgreSQL service as `check` (it runs the same tests), frozen install, `pnpm test` (writes the JSON reports), then `pnpm guard`. Its own job, so a skipped protected test is a red job. |
| `signals` | The same PostgreSQL service as `check`, frozen install, `pnpm exec tsc -b`, `ops bootstrap` (the four URLs, this step only), `ops migrate` (the migration URL only), then `pnpm signals` (the runtime URL only): a real SIGTERM and SIGINT to the compiled api and worker (the worker starts on the database and exits 0), an unreachable database that must exit 69, and a bad configuration that must exit 78. |
| `e2e` | The same PostgreSQL service as `check` and a Mailpit service (`axllent/mailpit:v1.31.6`, the tag of `compose.yaml`, on 1025 and 8025), frozen install, the Chromium of the lockfile's `playwright-core` version from the cache (key: that exact version, no fallback key) or downloaded, `playwright install --with-deps chromium` (the system libraries, every run), `pnpm build` (no credential), then `pnpm --filter @saas/web run e2e` (the four URLs, this step only): the two halves of `pnpm e2e`. **Only when the job failed**, the evidence folder `reports/e2e/` is uploaded as the artifact `e2e-evidence-attempt-<n>`, kept 7 days: open the run's Summary page on GitHub, download it, and read `last-run.txt`, then the run folder's `artifacts/` (open a `trace.zip` with `pnpm --filter @saas/web exec playwright show-trace <file>`), `logs/` and `results.json`. |
| `image` | No service and no variable: frozen install, `playwright install --with-deps chromium`, then `pnpm image` (going-public stop 3; since stop 4 it also runs the image's secret scan): it builds the production image and runs it with the production settings against a throwaway PostgreSQL with TLS and a Mailpit that requires STARTTLS, both on a Docker network of its own, trusted through a CA made for the run and mounted, never in the image. See "Run the production image" above for every case it checks. |
| `secret-scan` | No service, no install: a checkout with the whole history, then Gitleaks v8.30.1 from its image pinned by digest (going-public stop 9, [ADR 0017](adr/0017-secret-scanning.md)) over every commit the pull request adds (`base..head`), or the push adds on `main` (`before..after`, the whole history on a first push). Configuration: [.gitleaks.toml](../.gitleaks.toml) (the default rules, a rule for a password inside a URL, and the allow-list built from the history scan). The scanner gets only `.git` and the configuration, read-only, with no network; it prints each finding redacted (with the verbose and redact flags since going-public stop 4: the rule, the file, the commit, the line, and the commit's author and email; the secret replaced) and writes no report. A tracked `.gitleaksignore` fails the job, inline `gitleaks:allow` comments are ignored, and the job fails when Gitleaks scanned a different number of commits than the range adds. Its own `permissions: contents: read`, repeating the workflow's. |

**Run the secret scan locally** (any shell with Docker; the same image and flags as the job, over every branch of your clone). From the repository root in Git Bash:

```bash
MSYS_NO_PATHCONV=1 docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
  -v "$(pwd -W)/.git:/repo.git:ro" -v "$(pwd -W)/.gitleaks.toml:/config/gitleaks.toml:ro" \
  ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f \
  git /repo.git --log-opts="--all" --config /config/gitleaks.toml --redact --verbose --ignore-gitleaks-allow --no-banner
```

Exit 0 means no finding; exit 1 lists each finding redacted (rule, file, commit, line). Without `--verbose`, Gitleaks prints only a count ("leaks found"). A test value that is flagged gets a narrow entry in `.gitleaks.toml` (a file and a pattern that names the user and host, or a file and the commits that added it), with a description saying why it is safe; never a `.gitleaksignore`, a stopword or a global entry. Before the repository went public, the whole history was scanned this way from a mirror clone that also held the pull request refs (`git clone --mirror`), which keep the commits of squash-merged branches (note N443).

**Run the signals check on Windows, in a Linux container.** The worker needs a migrated PostgreSQL, so the command below is not enough on its own any more: start a throwaway `postgres:18.6-trixie`, start this container in its network (`--network container:<its name>`, so that the database is at 127.0.0.1: since going-public stop 5 `ops` refuses any other host without `sslmode=verify-full`), run `pnpm --filter @saas/ops bootstrap` and `pnpm --filter @saas/ops migrate` in the container with the four URLs pointing at it (the sequence of the `signals` job, note N178), and pass `RUNTIME_DATABASE_URL` to `pnpm signals`. The command below shows the container and the copy only. It mounts the repository read-only and works on a **copy** inside the container, so nothing can write to your `node_modules` (a Linux container must never share it: the native binaries are platform-specific). Docker Desktop must be running.

```powershell
docker run --rm -e CI=true -v "${PWD}:/src:ro" node:24.22.0-trixie-slim sh -c 'mkdir /work && cd /src && tar --exclude=node_modules --exclude=dist --exclude=build --exclude=reports --exclude=.git --exclude=.env -cf - . | tar -C /work -xf - && cd /work && npm install -g pnpm@12.14.0 > /dev/null 2>&1 && pnpm install --frozen-lockfile > /dev/null && pnpm signals'
```

Replace `pnpm signals` with `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm guard && pnpm signals` to run everything `check`, `guard` and `signals` run (the `e2e` job needs Mailpit and a browser as well: see the browser suite section above). PowerShell prints the container's output in red; that is only how it shows standard error. Run the command from the repository root in PowerShell: in Git Bash the `${PWD}` would be read by the shell.

**Repository settings are not changed by this repository; the owner sets them in GitHub.** Since 2026-12-16 two rulesets cover `main`. `require-ci` asks a pull request for six green checks (`check`, `guard`, `signals`, `e2e`, `image`, `secret-scan`); the repository admin can bypass it, which is how a docs-only push goes straight to `main` (git then prints that a rule was bypassed, as expected). `protect-main` forbids deleting `main` and force-pushing to it, with no bypass. Keep them apart: a bypass covers every rule of its ruleset (note N446 (15)). A new CI job blocks nothing until it is added to `require-ci`, and a renamed one leaves every pull request waiting for the old name. There is no Dependabot, so the action pins in the workflow are updated by hand (the procedure is in the brief, under the table of pinned actions in the b5 section).

## Deploying (going-public stop 5)

**Running since 2026-12-18** (deploy 1, note N446 (18)); the automatic rollback was shown live the same day (note N446 (19)). The environments, their secrets and the Render key exist since 2026-12-16 (note N446 (15)). The decisions are in [ADR 0016](adr/0016-deployment-and-going-public.md), amendment "2026-12-15: stop 5"; the diagrams are [0016-deploy-decision-flowchart.mmd](diagrams/0016-deploy-decision-flowchart.mmd) and [0016-deploy-sequence.mmd](diagrams/0016-deploy-sequence.mmd).

**Normally you do nothing.** When CI is green on `main`, [deploy.yml](../.github/workflows/deploy.yml) compares the new commit with the one that is live and deploys it. It skips a push that changed only `.md` and `.mmd` files. If the release changes something `ops migrate` applies, the run waits for you: open it in Actions, read which files it names, then **Review deployments**. If the live service fails its smoke test twice, the previous image goes back by itself and the run is red.

**Roll back by hand:** Actions, **Deploy**, **Run workflow**, on `main`, with the digest of the older image (`sha256:...`, printed in the summary of the run that published it). It builds nothing and migrates nothing, and it refuses a version that cannot work on today's schema. Two things to know:

- A run that is waiting for an approval holds the queue. Reject it first.
- The next push to `main` deploys `main` again. Revert or fix the bad change before it.

**Write a migration** so that the version before it still works: add first, take away in a later release. `tools/test/migration-safety.test.ts` refuses anything else (a `DROP`, a `RENAME`, a new `NOT NULL`, a change of data). When no running version uses the thing any more, the migration that removes it starts with the oldest commit that works without it:

```sql
-- contract-after: <the 40 characters of that commit>
```

**A new pg-boss version** stops the run before anything is touched: pg-boss starts only on its own schema version, so there is no way back from it. Plan it: migrate by hand, then start the workflow by hand with `forward_only`. **Do not use `forward_only` until the brief's landing row on it is closed** (note N446 (20)): today it deploys a digest even when this repository's registry does not hold it, with no rollback, and Render keeps that image for its next start.

**The smoke test alone:** `pnpm smoke:live full` (add `pnpm --filter @saas/web exec playwright install chromium` once). It accepts no other address than the live one, logs nobody in, and wakes the service if it sleeps.

## Merging a pull request

Code, config and CI go through a pull request, and CI must pass before the merge (CLAUDE.md rule 13). Pull requests are squash-merged, so the merge makes **one** commit on `main`, and its title is the line most readers of `git log` see (note N290: `2e48204` is the whole audit foundation, but its title names only the first of its eight commits).

1. **Right after opening a pull request, rename it** so that its title names the whole change, not its first commit: GitHub proposes the first commit's title for a branch with one commit, and keeps it when more commits come.
2. **Before confirming a squash merge, read the title in the merge box.** It becomes the commit on `main`; correct it there if it names less than the change.
3. CI is green on the last commit of the pull request.
4. After the merge, **compare trees before deleting the branch**: the tree of the branch's tip must equal the tree of the squash commit on `main` (`git diff <branch> <squash commit>` prints nothing). After a squash, git cannot tell on its own: a warning like "not yet merged to HEAD" means stop and compare (notes N95 and N118).
5. Delete the branch, remote and local (`git branch -D` only after that comparison), and start any further work on a **new branch from the updated `main`**. Never push more commits to a merged branch (note N95).

## Adding a dependency: the 14-day rule

`pnpm-workspace.yaml` sets `minimumReleaseAge: 20160` (14 days, in minutes) and `minimumReleaseAgeStrict: true`. No version, direct or transitive, may be installed or sit in `pnpm-lock.yaml` until it is 14 days old (note N204; [ADR 0013](adr/0013-auth-mechanics.md), amendment of 2026-11-08). The flow is drawn in [docs/diagrams/0013-release-age.mmd](diagrams/0013-release-age.mmd).

**What you see.**

- `pnpm add some-package@1.2.3` where 1.2.3 is younger than 14 days stops with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`, names the version and its publish time, and changes nothing.
- `pnpm add some-package` (no version) picks the newest version that is old enough, not the newest. A package that depends on a range gets the newest old-enough version inside it.
- `pnpm install --frozen-lockfile` (what CI runs) stops with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` if the lockfile holds any entry younger than 14 days, for example after a merge that brought one in.

**What to do.** Use the newest version that is 14 days old (`npm view <package> time` shows the dates) and pin it exactly. If you need an urgent security fix that is younger, add an entry to `minimumReleaseAgeExclude` in a pull request, with the comment block the test requires directly above it:

```yaml
minimumReleaseAgeExclude:
  # reason: GHSA-xxxx fixed in 1.2.4, which is 3 days old
  # added: 2026-12-01
  # remove when: 1.2.4 is 14 days old, or a newer release replaces it
  - some-package@1.2.4
```

The test `tools/test/pnpm-policy.test.ts` (part of `pnpm test`) fails when the value or the strictness changes, and when an entry lacks any of the three parts. The list is read by a person at every milestone. Never bypass the rule with an environment variable or a flag.

## Ports

All ports are bound to `127.0.0.1`, so nothing is reachable from your network. The API and web defaults avoid 3000 and 8080, which other tools commonly take, and both are defined once in `packages/shared`. The Vite dev server uses `strictPort`: if 5180 is taken it fails instead of quietly moving to another port. If you change `API_HOST` or `API_PORT`, the dev proxy follows.

| Service | Host port | Setting in `.env` |
|---|---|---|
| PostgreSQL | **54320** (not 5432, so it does not clash with a local PostgreSQL install) | `POSTGRES_PORT` |
| Mailpit SMTP | 1025 | `MAILPIT_SMTP_PORT` |
| Mailpit web UI | 8025 | `MAILPIT_UI_PORT` |
| API | **3100** | `API_PORT` (and `API_HOST`, default `127.0.0.1`) |
| Web dev server | **5180** | `WEB_PORT` |

If you change `POSTGRES_PORT`, also change the port inside the four `*_DATABASE_URL` values. A test in `apps/ops` fails if the URLs in `.env.example` disagree with the compose settings.

## Environment variables

- `.env` is ignored by git. `.env.example` is committed and contains only obviously fake development values.
- **Each app validates only the variables it needs**, in its own `src/env.ts`, and fails fast at startup with a message that names the variable and the rule, never the value.
- `packages/shared` holds only pure Zod fragments (database URL, port, host, shutdown timeout, log level), the port defaults, and the health-response schema. It never reads `process.env` and has no Node typings, so `apps/web` can import it safely, and a `process.env` access there does not compile.
- A `.env` made before the port variables existed still works: they all have defaults.
- No code reads a generic `DATABASE_URL`.

| App or command | Variables it reads |
|---|---|
| `apps/api` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL`, `API_HOST`, `API_PORT`, `SHUTDOWN_TIMEOUT_MS`, `NODE_ENV`, and (stop 3a, all optional, defaults from ADR 0013) `SESSION_COOKIE_NAME`, `SESSION_IDLE_SECONDS`, `SESSION_ABSOLUTE_SECONDS`, `SESSION_TOUCH_SECONDS`, `TRUSTED_PROXY_HOPS`, the required `APP_BASE_URL` (the one origin a browser may send on a state-changing request, https in production), and the required `RATE_LIMIT_KEY_SECRET` (at least 32 random bytes as base64url; `.env.example` has a development value, which production refuses, and the command for a real one), and (going-public stop 2) `SIGNUP_ENABLED` (`true` or `false`; outside production it defaults to `true`). Production refuses a cookie name without `__Host-`, longer lifetimes than the ADR and a touch interval under 60 s, and since going-public stop 2 it requires `TRUSTED_PROXY_HOPS` (at least 1: Caddy stands in front of the API) and `SIGNUP_ENABLED`, and a `RUNTIME_DATABASE_URL` with exactly one `sslmode=verify-full`; no message prints a value |
| `apps/worker` demo:email (development only) | `RUNTIME_DATABASE_URL`, `NODE_ENV`. No mail setting. |
| `apps/worker` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL`, `SHUTDOWN_TIMEOUT_MS`, `NODE_ENV`, `MAIL_TRANSPORT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER` and `SMTP_PASSWORD` (together or not at all), `MAIL_FROM`, `APP_BASE_URL` (sub-step 6; production refuses the in-memory transport, plain-text SMTP and an http base URL, and since going-public stop 2 a `RUNTIME_DATABASE_URL` without exactly one `sslmode=verify-full`) |
| `apps/web` (the Vite dev server, in `vite.config.ts`) | `WEB_PORT`, `API_HOST`, `API_PORT`. Never a database URL. |
| `apps/ops` bootstrap | `ADMIN_DATABASE_URL`, `RUNTIME_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `ERASURE_DATABASE_URL`, `LOG_LEVEL`. The only command that reads the admin credential, because it creates the three roles |
| `apps/ops` migrate | `MIGRATION_DATABASE_URL`, `LOG_LEVEL`. The user in the URL must be `saas_migration` |
| `apps/ops` partition maintenance | `MIGRATION_DATABASE_URL`, `LOG_LEVEL` (not read yet: the command is not implemented) |
| `apps/ops` erasure | `ERASURE_DATABASE_URL`, `LOG_LEVEL` (built in the audit foundation's stop 7; see "Erasing a person's audit details") |

### The database roles (step c2)

There are four database credentials, and they are four different users of the one server:

| Variable | User | What it may do | Who reads it |
|---|---|---|---|
| `ADMIN_DATABASE_URL` | `saas_dev` (the compose superuser) | create roles and databases | `ops bootstrap` and the test harness, nobody else |
| `RUNTIME_DATABASE_URL` | `saas_runtime` | data access only, no DDL | the API and the worker |
| `MIGRATION_DATABASE_URL` | `saas_migration` | owns every table, changes the schema, may create temporary tables | `ops migrate` and `ops audit-partitions` |
| `ERASURE_DATABASE_URL` | `saas_erasure` | connect, and read and delete the personal details of audit events (`audit.audit_subjects`, migration 0005), nothing else | `ops erasure` (audit foundation stop 7) |

- **`ops bootstrap`** creates the three roles once per server and database, with the passwords in the three role URLs, and sets who may connect and use the `public` schema. Running it again is safe: it puts a changed role back and reports nothing created. Since going-public stop 2 it also sets two timeouts on the runtime role, `statement_timeout = 15s` and `idle_in_transaction_session_timeout = 30s` (`ALTER ROLE ... SET`, role-wide; the migration and erasure roles get neither), and the API and the worker refuse to start (exit 78) when their session has either at 0. **On a database bootstrapped before that stop, run `pnpm --filter @saas/ops bootstrap` once more**, or `pnpm dev` stops at start with "connects with no statement_timeout (run ops bootstrap: it sets it on the runtime role)".
- **`ops migrate`** applies the reviewed SQL migrations, installs or upgrades the pg-boss schema, and gives `saas_runtime` data access on the pg-boss tables. It refuses a URL whose user is not `saas_migration`, and it stops before changing anything if the roles do not exist yet.
- The user names are fixed, because the migrations name them. No command prints a URL or a password.
- **Limits, stated so they are not assumed away:** the passwords are fake values and are sent in `CREATE ROLE` statements, which a server that logs DDL would log, so a real host needs another way (the hosting step); the admin on a managed host usually is not a superuser (a `CREATEROLE` admin that owns the database works on PostgreSQL 18.6, shown in `packages/db/test/roles.test.ts`, and the hosting step has the final word); nothing here is tested on PostgreSQL 17.

## Audit partition maintenance (`ops audit-partitions`)

The two audit tables are split into one partition per month (ADR 0010). Each month needs its partition before the
first event of that month is written. `ops migrate` already creates the current month and the six after it on every
run, so a fresh database always has six months of room. Between deploys, `ops audit-partitions` keeps that room and
removes what has expired. Nothing schedules it yet: that is the hosting step's job (a landing row of the brief).

Run it with the migration role's URL only, from the repository root after `pnpm exec tsc -b`:

```sh
pnpm --filter @saas/ops audit-partitions            # run
pnpm --filter @saas/ops audit-partitions status     # or: repair-default
```

The script reads `MIGRATION_DATABASE_URL` from `.env`; a value already in the environment wins (Node does not
override it), which is how to point it at another database. The URL must name the user `saas_migration`: the command
refuses any other.

- **`ops audit-partitions`** (or `... audit-partitions run`): creates the missing months up to six ahead, drops the
  personal-details partitions (`audit_subjects`) older than 12 months, then removes the event partitions
  (`audit_logs`) older than 24 months by detaching and dropping them, and prints a report. It never deletes a row.
- **`ops audit-partitions status`**: the report alone; changes nothing.
- **`ops audit-partitions repair-default`**: moves rows out of the catch-all partitions into their months (see below).
  It refuses to run when there is nothing to move.

Running it twice changes nothing the second time. Two runs at once queue: the second waits for the first (at most the
lock timeout, 5 seconds) and then has nothing left to do. A run that has to wait longer for a lock, for example behind a
long open transaction, stops with `failed (55P03) and changed nothing`: run it again.

What it prints is counts and months only, never a row. The exit code is 0 when all is well and **1** on any of these:

| Line | What it means | What to do |
|---|---|---|
| `ALARM headroom: fewer than 3 months of partitions ahead` | The command has not run for months, or could not create partitions | Run it; if the alarm stays, read the other lines for the reason |
| `ALARM DEFAULT: a DEFAULT partition holds rows` | An event was written in a month that had no partition: it went into the catch-all partition (nothing was lost) | `ops audit-partitions repair-default` |
| `not created, because a DEFAULT partition holds rows of the month: ...` | That month cannot be created while the catch-all holds its rows (PostgreSQL refuses it) | `repair-default`, then run again |
| `the logs retention stage failed (23503) and changed nothing` | An expired month of events still has personal details pointing at it, so it was kept | Normally impossible with the default periods; read note N267 |

The repair needs the migration role to create temporary tables (`ops bootstrap` grants it since the audit foundation's
stop 3; run `ops bootstrap` again on a database bootstrapped before).

## Erasing a person's audit details (`ops erasure`)

The audit log keeps people's emails and display names apart from the events, in `audit.audit_subjects` (ADR 0010).
`ops erasure` deletes one person's rows there, in every organization that holds them. Run it when a person asks for
their details to be removed from the audit history. It is an operator's command: never an API route, never a job.

**What it does:** it finds, read-only, the organizations that hold the person's details, then deletes them one
organization at a time (each delete names the organization and the person). It prints counts only:

```text
ops erasure: deleted 4 audit_subjects row(s) of this person in 2 organization(s) (3, 1).
ops erasure: audit_logs is unchanged; ...
```

Running it again prints `deleted 0 ... in 0 organization(s)`. Where a person's details were, the audit reader shows
"expired", the same word as for details removed by retention after 12 months.

**What it does not do** (say so to whoever asked):

- It does not change any event. Every `audit_logs` row stays, with the person's user id: the history says *that* user
  `<id>` did something, no longer their email or name.
- It does not delete the account. The `users` row, sessions and memberships stay; account deletion is not built.
- While the person still has an account, their next audited action records a new snapshot of their email and name.
  Run the command again after that if needed.
- It cannot find details recorded for an invitee who never had an account (none exist yet: invitations are not built).

**How to run it:** with the erasure role's URL as the ONLY database variable in the environment, from the repository
root after `pnpm exec tsc -b`. There is no `pnpm` script for it on purpose: those load the whole `.env`, which holds the
other three URLs too.

```powershell
$env:ERASURE_DATABASE_URL = "<the ERASURE_DATABASE_URL line of your .env>"
node apps/ops/dist/src/main.js erasure --user <the person's user id>
Remove-Item Env:ERASURE_DATABASE_URL
```

The URL must name the user `saas_erasure` (exit 78 otherwise). The id must be a uuid (exit 64 otherwise). Exit 1 means a
statement failed: the line says how many organizations were already done, and running it again finishes the rest. A
lock it waits for more than 5 seconds (for example behind `ops audit-partitions` creating months) is such a failure.

## PostgreSQL version and image tags

- PostgreSQL **18** is a placeholder pinned in `compose.yaml` as the exact tag `postgres:18.6-trixie` (checked on Docker Hub on 2026-10-21). Mailpit is pinned as `axllent/mailpit:v1.31.6`. There is no `latest` and no bare major.
- **Use no features that exist only in PostgreSQL 18** (for example the built-in `uuidv7()`), so the project can drop to 17 if the hosting provider does not offer 18. The hosting step confirms availability.
- **The CI PostgreSQL service (added in b5) must use the same tag.** When you change the tag here, change it there in the same commit.
- **To update a tag:** look up the new tag on the image's Docker Hub tags page, change it in `compose.yaml`, run `docker compose pull && docker compose up -d --wait`, run `pnpm test`, and update the CI tag. A new minor version of the same major reuses the existing volume. A new **major** version does not: run `docker compose down -v` (dev data is disposable) or dump and restore.
- PostgreSQL 18 images keep their data under `/var/lib/postgresql/18/docker` and declare the volume at `/var/lib/postgresql`. `compose.yaml` mounts the volume there. Mounting it at the old `.../data` path would silently stop persisting data.

## Commit attribution

**The rule:** never add AI attribution to a commit message or a pull request description: no `Co-Authored-By` line, no "Generated with" footer, no `Claude-Session` trailer. A commit message is exactly the text the owner gives (CLAUDE.md rule 14). Claude Code's own `attribution` setting can stop the tool from writing these lines at the source; see `attribution` in the [settings reference](https://code.claude.com/docs/en/settings-reference#attribution).

**An optional guard, not installed by default:** a `commit-msg` hook in plain `sh` that deletes any line starting with `Co-Authored-By: Claude` (followed by a space, `<` or the end of the line) or `Claude-Session:`, ignoring case. It keeps human co-authors and sentences that only mention those words, and git refuses a message that was nothing but attribution. It cleans the message after a tool wrote it; it does not stop the tool. To use it, save the script below as `.git/hooks/commit-msg` (that folder is not versioned, so each clone needs its own copy). It was tested on ten cases in a scratch repository and passes shellcheck.

```sh
#!/bin/sh
# commit-msg hook: removes AI attribution lines from the commit message.
#
# A line is removed when it starts with "Co-Authored-By: Claude" followed by a space, "<" or the end of
# the line, or with "Claude-Session:". The match ignores case. A line that names a human co-author is
# kept, and so is a line that only mentions these words in the middle of a sentence.
#
# Git calls it as: commit-msg <path to the message file>. A non-zero exit aborts the commit.

msg_file="$1"
tmp_file="$(mktemp)" || exit 1

grep -v -i -E '^(Co-Authored-By: Claude([ <]|$)|Claude-Session:)' "$msg_file" > "$tmp_file"
status=$?

# grep exits 1 when it prints nothing, which is the case when the message was only attribution lines.
# Git then stops the commit because the message is empty, which is the right result. Exit 2 is a real error.
if [ "$status" -gt 1 ]; then
  rm -f "$tmp_file"
  exit 1
fi

cat "$tmp_file" > "$msg_file"
rm -f "$tmp_file"
exit 0
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine` | Docker Desktop is not running. Start it and wait for the engine. |
| `required variable POSTGRES_PASSWORD is missing a value: copy .env.example to .env` | There is no `.env`. Copy `.env.example`. |
| `port is already allocated` or `address already in use` | Another program uses the host port. Change it in `.env` (and in the URLs, for PostgreSQL). |
| `Port 5180 is already in use` (Vite) | Another program uses `WEB_PORT`. Change it in `.env`. |
| The API exits with code 78 and `Invalid environment configuration` | A variable in `.env` is missing or invalid. The message names it. Fix it there. |
| The API logs `could not start listening` | `API_PORT` is taken. Change it in `.env`. |
| `Cannot find module '@saas/shared'` | `packages/shared` is not built. Run `pnpm exec tsc -b` (`pnpm dev` and `pnpm test` do it for you). |
| The app says "Cannot check your session" or "The server cannot be reached" | The API is not running or crashed. Look at the `apps/api dev:` lines. |
| Every form says "The request was refused. Reload the page and try again." | A `403 csrf_rejected`: the page is open at an origin other than `APP_BASE_URL` (for example `http://localhost:5180`). Use exactly `http://127.0.0.1:5180`. |
| The app cannot connect with `localhost` | Use `127.0.0.1`. The container port is bound to IPv4 only, and `localhost` can resolve to `::1` on Windows. |
| `pnpm install` fails with `ERR_PNPM_UNSUPPORTED_ENGINE` | Your Node is older than 24.22.0. Install the pinned version. |
