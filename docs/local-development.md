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
        worker["apps/worker, waits for jobs<br/>RUNTIME_DATABASE_URL, LOG_LEVEL,<br/>SHUTDOWN_TIMEOUT_MS, NODE_ENV,<br/>MAIL_TRANSPORT, SMTP_*, MAIL_FROM,<br/>APP_BASE_URL"]
        ops["apps/ops, command line<br/>bootstrap: ADMIN_DATABASE_URL and the 3 role URLs<br/>migrate: MIGRATION_DATABASE_URL<br/>erasure: ERASURE_DATABASE_URL (not built)"]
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
    worker -.->|"later"| pg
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
# Mailpit's web UI (captured emails): http://localhost:8025
```

Stop the services:

```powershell
docker compose down        # stops and removes the containers; the database volume (your data) stays
docker compose down -v     # also deletes the database volume: a fresh, empty database next time
```

## Running the apps

```powershell
docker compose up -d --wait   # needed by the database tests, not by pnpm dev itself
pnpm dev
```

`pnpm dev` builds everything once (`tsc -b`), then runs these in parallel:

- one `tsc -b --watch` for the whole repository (it lives in `tools/`: with one watcher, several do not write the same `dist/` folders at once);
- the API and the worker, each as `node --watch` on its compiled output, reading `.env` if it exists (`--env-file-if-exists=../../.env`);
- the Vite dev server for the web app.

Open **http://127.0.0.1:5180**. The page says `API status: ok` when the API answers. The same check from a terminal, through the dev server and not directly:

```powershell
curl http://127.0.0.1:5180/api/health      # {"status":"ok"}
```

The browser only ever talks to one origin (ADR 0003). Vite forwards `/api/...` to the API **with the `/api` prefix removed**, because the API's own paths have no prefix. Source: [docs/diagrams/dev-request-path.mmd](diagrams/dev-request-path.mmd). Keep the two in sync.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant V as Vite dev server<br/>127.0.0.1:5180
    participant A as API<br/>127.0.0.1:3100
    participant S as @saas/shared<br/>healthResponseSchema

    B->>V: GET / (the placeholder page, one origin)
    B->>V: GET /api/health (relative URL, same origin, so cookies stay same-site)
    V->>V: proxy rule for /api: remove the prefix, changeOrigin off
    V->>A: GET /health (Host 127.0.0.1:5180 is kept)
    A->>A: log the request without its query string
    A->>S: build the body with the schema
    A-->>V: 200 {"status":"ok"}, cache-control no-store
    V-->>B: 200 {"status":"ok"}
    B->>S: fetchHealth parses the body with the same schema
    B->>B: the page shows "API status: ok"

    alt the API is down or answers non-2xx
        V-->>B: an error status
        B->>B: fetchHealth rejects, the page shows "API status: unreachable"
    end

    Note over V,A: Production must do the same: a reverse proxy removes /api, because the API has no /api prefix (ADR 0011 paths start at /organizations/...).
```

**While you edit:** save a file, the watcher recompiles it, and `node --watch` restarts the API or the worker. If the edit has a type error, **nothing is emitted** (`noEmitOnError`) and the old process keeps running the old code. The error appears in the `tools dev:` lines. Stop everything with Ctrl+C.

**Shutdown and exit codes.** On SIGTERM or SIGINT the API and the worker stop accepting work, close, and exit, waiting at most `SHUTDOWN_TIMEOUT_MS` (default 10000). A second signal while shutting down is ignored.

| Process | 0 | 1 | other |
|---|---|---|---|
| `apps/api`, `apps/worker` | clean shutdown | runtime failure, failed or timed-out shutdown | **78**: invalid configuration, the message names the variables and never their values |
| `apps/ops` | done (and `help`) | the command failed, **or is not implemented yet** (a pipeline must stop) | **64**: no command or an unknown command |

Windows: Ctrl+C reaches the handlers, but `taskkill` and `process.kill("SIGTERM")` end a Node process at once without running them, so the real-signal path cannot be shown on this machine. The shutdown function is tested directly instead, with a fake clock (`apps/api/src/shutdown.test.ts`).

**A clean build:** delete the `dist/` folders (and `apps/web/build/`). Each project keeps its incremental build state inside its own output folder, so that is a complete reset. (When the state sat beside the output, deleting only `dist/` made `tsc -b` think the project was up to date and skip the rebuild.)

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
| `pnpm signals` | Starts the compiled api and worker, sends a real SIGTERM and SIGINT, and expects a clean exit. The worker connects to its database, so **`RUNTIME_DATABASE_URL` must name a migrated database** (`ops bootstrap`, then `ops migrate`); without it the worker cases fail. **Needs Linux:** on Windows it exits 2 with a message, on purpose. See "Continuous integration" below. |
| `pnpm --filter @saas/core test:mailpit` | The Mailpit contract test (sub-step 6): sends through the real SMTP transport to Mailpit and reads the message back over its HTTP API. **Not part of `pnpm test`** (the skipped-test guard bans a test that skips itself when a service is absent), so start Mailpit first with `docker compose up -d --wait mailpit`; when it is not running the test FAILS and says so. It reads `MAILPIT_SMTP_PORT`, `MAILPIT_UI_PORT` and `MAILPIT_HOST` (default 127.0.0.1). Running it in CI is a landing row of the hardening step. |

Packages are compiled (`tsc -b`), so an app sees `packages/shared` only after it is built. `pnpm dev` and `pnpm test` both build first.

### Test databases (step c2)

A `packages/db` test run builds **one template database** (`saas_tpl_<run id>`) with the real `ops migrate`, and every test file makes **its own clone** of it (`saas_test_<run id>_<random>`). Tests connect as `saas_runtime`, and setup that changes the schema connects as `saas_migration`. Everything is dropped at the end of the run. Nothing of this touches `saas_dev`.

- **How many files run at once** is computed from the server, not fixed: `K = floor((max_connections - superuser_reserved - reserved - 10) / 20)`, which is 4 on the compose server (`max_connections` 100). A server too small for even one file stops the run with a message that names `max_connections`. A test file may hold at most 20 connections; `trackClones(...).pool` refuses a bigger pool.
- **Run one test run at a time per server.** The cap is per run, so two runs together (for example `pnpm test` in two terminals) can exceed `max_connections` and fail with "too many clients". A server-wide semaphore is planned for the data foundation (landing table of the brief).
- **A killed run** leaves its template and clones behind. The next run drops harness databases that are older than an hour and have no session. To remove them by hand: `docker compose exec postgres psql -U saas_dev -d postgres -c "\l saas_*"` lists them, and `DROP DATABASE <name> WITH (FORCE)` removes one.
- **The grants manifest:** `packages/db/grants-manifest.txt` lists every schema, table, sequence and function of the migrated database with its owner and the privileges of everyone but the owner. `grants-manifest.test.ts` compares it with a clone, in both directions, so **a migration that adds a table (or changes a grant) fails that test until the manifest is updated in the same commit.** To regenerate it: `GRANTS_MANIFEST_WRITE=1 pnpm --filter @saas/db exec vitest run test/grants-manifest.test.ts`. The test rewrites the file and then **fails on purpose**; read `git diff` (the lines are the access review), commit the file with the migration, and run the tests again without the variable.
- **The leak check:** at the end of a test file the harness checks that no connection to its databases is still open. A closed client is not gone from the server at the same instant, so the check looks again, at most 100 times, before it calls a session a leak (note N94). A real leak fails with what the server knows about the session (pid, state, `application_name`, last query, ages, client port). A run that prints "a session was still listed on look N and was gone on look N+1" met the race and passed.
- **The build guard:** the harness spawns the compiled `ops`, so it stops, with the command that fixes it, when TypeScript says the build is out of date. After editing a test file in `packages/db`, run `pnpm build` (or use `pnpm test`, which does) before running Vitest by hand.

The lint rules and the guard are proven by fixtures in `tools/` (see `docs/project-brief.md`, decision notes N16 to N27 (b3), N28 to N38 (b4) and N39 to N46 (b5)). Do not add an `eslint-disable` comment: it has no effect and fails the lint run. A real exception is a scoped override in `eslint.config.js` with its exceptions-register row (decision note N26).

## Continuous integration

The workflow is [.github/workflows/ci.yml](../.github/workflows/ci.yml); the decisions are in the brief (notes N39 to N46) and the diagram is [docs/diagrams/ci-pipeline.mmd](diagrams/ci-pipeline.mmd). It runs on a push to `main` and on pull requests, with three jobs:

| Job | What it runs |
|---|---|
| `check` | A `postgres:18.6-trixie` service (the tag of `compose.yaml`; the log must show 18.x), then frozen install, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`. The service is published on port 5432, and the four database URLs (fake credentials: the service's own user as the admin, and the three roles) reach only the `pnpm test` step. |
| `guard` | The same PostgreSQL service as `check` (it runs the same tests), frozen install, `pnpm test` (writes the JSON reports), then `pnpm guard`. Its own job, so a skipped protected test is a red job. |
| `signals` | The same PostgreSQL service as `check`, frozen install, `pnpm exec tsc -b`, `ops bootstrap` (the four URLs, this step only), `ops migrate` (the migration URL only), then `pnpm signals` (the runtime URL only): a real SIGTERM and SIGINT to the compiled api and worker (the worker starts on the database and exits 0), an unreachable database that must exit 69, and a bad configuration that must exit 78. |

Playwright has no job yet, deliberately: a placeholder job would look like a pass (note N43).

**Run the signals check on Windows, in a Linux container.** The worker needs a migrated PostgreSQL, so the command below is not enough on its own any more: start a throwaway `postgres:18.6-trixie` on a private Docker network, run `pnpm --filter @saas/ops bootstrap` and `pnpm --filter @saas/ops migrate` in the container with the four URLs pointing at it (the sequence of the `signals` job, note N178), and pass `RUNTIME_DATABASE_URL` to `pnpm signals`. The command below shows the container and the copy only. It mounts the repository read-only and works on a **copy** inside the container, so nothing can write to your `node_modules` (a Linux container must never share it: the native binaries are platform-specific). Docker Desktop must be running.

```powershell
docker run --rm -e CI=true -v "${PWD}:/src:ro" node:24.22.0-trixie-slim sh -c 'mkdir /work && cd /src && tar --exclude=node_modules --exclude=dist --exclude=build --exclude=reports --exclude=.git --exclude=.env -cf - . | tar -C /work -xf - && cd /work && npm install -g pnpm@12.14.0 > /dev/null 2>&1 && pnpm install --frozen-lockfile > /dev/null && pnpm signals'
```

Replace `pnpm signals` with `pnpm lint && pnpm typecheck && pnpm build && pnpm test && pnpm guard && pnpm signals` to run everything the three jobs run. PowerShell prints the container's output in red; that is only how it shows standard error. Run the command from the repository root in PowerShell: in Git Bash the `${PWD}` would be read by the shell.

**Repository settings are not changed by this repository.** For a red job to block a merge, the three checks (`check`, `guard`, `signals`) must be made required in the GitHub settings, which is the owner's to do. There is no Dependabot, so the action pins in the workflow are updated by hand (the procedure is in the brief, under the table of pinned actions in the b5 section).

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
| `apps/api` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL`, `API_HOST`, `API_PORT`, `SHUTDOWN_TIMEOUT_MS` |
| `apps/worker` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL`, `SHUTDOWN_TIMEOUT_MS`, `NODE_ENV`, `MAIL_TRANSPORT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER` and `SMTP_PASSWORD` (together or not at all), `MAIL_FROM`, `APP_BASE_URL` (sub-step 6; production refuses the in-memory transport, plain-text SMTP and an http base URL) |
| `apps/web` (the Vite dev server, in `vite.config.ts`) | `WEB_PORT`, `API_HOST`, `API_PORT`. Never a database URL. |
| `apps/ops` bootstrap | `ADMIN_DATABASE_URL`, `RUNTIME_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `ERASURE_DATABASE_URL`, `LOG_LEVEL`. The only command that reads the admin credential, because it creates the three roles |
| `apps/ops` migrate | `MIGRATION_DATABASE_URL`, `LOG_LEVEL`. The user in the URL must be `saas_migration` |
| `apps/ops` partition maintenance | `MIGRATION_DATABASE_URL`, `LOG_LEVEL` (not read yet: the command is not implemented) |
| `apps/ops` erasure | `ERASURE_DATABASE_URL`, `LOG_LEVEL` (not read yet: the command is not implemented) |

### The database roles (step c2)

There are four database credentials, and they are four different users of the one server:

| Variable | User | What it may do | Who reads it |
|---|---|---|---|
| `ADMIN_DATABASE_URL` | `saas_dev` (the compose superuser) | create roles and databases | `ops bootstrap` and the test harness, nobody else |
| `RUNTIME_DATABASE_URL` | `saas_runtime` | data access only, no DDL | the API and the worker |
| `MIGRATION_DATABASE_URL` | `saas_migration` | owns every table, changes the schema | `ops migrate` (and the partition command later) |
| `ERASURE_DATABASE_URL` | `saas_erasure` | connect, and nothing else yet | the erasure command, later |

- **`ops bootstrap`** creates the three roles once per server and database, with the passwords in the three role URLs, and sets who may connect and use the `public` schema. Running it again is safe: it puts a changed role back and reports nothing created.
- **`ops migrate`** applies the reviewed SQL migrations, installs or upgrades the pg-boss schema, and gives `saas_runtime` data access on the pg-boss tables. It refuses a URL whose user is not `saas_migration`, and it stops before changing anything if the roles do not exist yet.
- The user names are fixed, because the migrations name them. No command prints a URL or a password.
- **Limits, stated so they are not assumed away:** the passwords are fake values and are sent in `CREATE ROLE` statements, which a server that logs DDL would log, so a real host needs another way (the hosting step); the admin on a managed host usually is not a superuser (a `CREATEROLE` admin that owns the database works on PostgreSQL 18.6, shown in `packages/db/test/roles.test.ts`, and the hosting step has the final word); nothing here is tested on PostgreSQL 17.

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
| The page says `API status: unreachable` | The API is not running or crashed. Look at the `apps/api dev:` lines. |
| The app cannot connect with `localhost` | Use `127.0.0.1`. The container port is bound to IPv4 only, and `localhost` can resolve to `::1` on Windows. |
| `pnpm install` fails with `ERR_PNPM_UNSUPPORTED_ENGINE` | Your Node is older than 24.22.0. Install the pinned version. |
