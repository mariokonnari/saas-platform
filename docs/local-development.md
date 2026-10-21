# Local development

How to run the local services (PostgreSQL and a mail catcher) and how the apps read their configuration. Written for Windows 11 with Docker Desktop; the commands work the same elsewhere unless noted.

Everyday analogy: the repository is a workshop, and `compose.yaml` is the delivery of two machines to the bench: a database (PostgreSQL) and a mailbox that catches every email the app sends (Mailpit), so nothing leaves your computer. `.env` is the sticky note on the bench with the machines' addresses and passwords.

## What runs where

Source: [docs/diagrams/local-services.mmd](diagrams/local-services.mmd). Keep the two in sync.

```mermaid
flowchart LR
    %% Solid arrows: wired in b2. Dotted arrows: planned, not wired yet.
    envfile[(".env<br/>copied from .env.example,<br/>git-ignored")]

    subgraph apps["Apps: each src/env.ts validates only its own variables"]
        api["apps/api<br/>RUNTIME_DATABASE_URL, LOG_LEVEL"]
        worker["apps/worker<br/>RUNTIME_DATABASE_URL, LOG_LEVEL"]
        ops["apps/ops<br/>migrate: MIGRATION_DATABASE_URL<br/>erasure: ERASURE_DATABASE_URL"]
    end

    subgraph compose["Docker Desktop, compose.yaml (ports bound to 127.0.0.1 only)"]
        pg["postgres:18.6-trixie<br/>host port 54320 to 5432<br/>named volume postgres-data"]
        mp["axllent/mailpit:v1.31.6<br/>SMTP 1025, web UI 8025"]
    end

    envfile -->|"POSTGRES_*"| pg
    envfile -->|"MAILPIT_*"| mp
    envfile --> api
    envfile --> worker
    envfile --> ops

    api -.->|"later: data layer, step c onward"| pg
    worker -.->|"later"| pg
    ops -.->|"later: migrate command"| pg
    worker -.->|"later: jobs and email step"| mp

    note["Until step c2 all three database URLs<br/>point at the same dev user.<br/>The three roles do not exist yet."]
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
```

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

## Checks

Run from the repository root. The services do not need to be running yet (no test uses the database until step c).

| Command | What it does |
|---|---|
| `pnpm lint` | ESLint with `--max-warnings 0` (boundary rules, skipped-test rule), then the Prettier check. |
| `pnpm format` / `pnpm format:check` | Rewrite or only check formatting. Docs and Markdown are not formatted. |
| `pnpm typecheck` | `tsc -b` over every workspace. |
| `pnpm test` | Builds, deletes old reports, then runs Vitest in every workspace. Writes `reports/vitest/<workspace>.json`. |
| `pnpm guard` | The skipped-test guard. **Run it after `pnpm test`:** it reads those reports and fails closed if they are missing. |
| `pnpm build` | `tsc -b`, then any workspace build script. |

Dev loop: packages are compiled (`tsc -b`), so run `pnpm exec tsc -b --watch` while you work, or an app will see stale types from `packages/shared`.

The lint rules and the guard are proven by fixtures in `tools/` (see `docs/project-brief.md`, decision notes N16 to N27). Do not add an `eslint-disable` comment: it has no effect and fails the lint run. A real exception is a scoped override in `eslint.config.js` with its exceptions-register row (decision note N26).

## Ports

All ports are bound to `127.0.0.1`, so nothing is reachable from your network.

| Service | Host port | Setting in `.env` |
|---|---|---|
| PostgreSQL | **54320** (not 5432, so it does not clash with a local PostgreSQL install) | `POSTGRES_PORT` |
| Mailpit SMTP | 1025 | `MAILPIT_SMTP_PORT` |
| Mailpit web UI | 8025 | `MAILPIT_UI_PORT` |

If you change `POSTGRES_PORT`, also change the port inside the three `*_DATABASE_URL` values. A test in `apps/ops` fails if the URLs in `.env.example` disagree with the compose settings.

## Environment variables

- `.env` is ignored by git. `.env.example` is committed and contains only obviously fake development values.
- **Each app validates only the variables it needs**, in its own `src/env.ts`, and fails fast at startup with a message that names the variable and the rule, never the value.
- `packages/shared` holds only pure Zod fragments (`databaseUrlSchema`, `logLevelSchema`). It never reads `process.env` and has no Node typings, so `apps/web` can import it safely.
- No code reads a generic `DATABASE_URL`.

| App or command | Variables it reads |
|---|---|
| `apps/api` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL` |
| `apps/worker` | `RUNTIME_DATABASE_URL`, `LOG_LEVEL` |
| `apps/ops` migrate and partition maintenance | `MIGRATION_DATABASE_URL`, `LOG_LEVEL` |
| `apps/ops` erasure | `ERASURE_DATABASE_URL`, `LOG_LEVEL` |

**Known gap:** the runtime, migration and erasure roles do not exist yet (step c2). Until then all three URLs in `.env.example` point at the same development user, which owns everything. The separation of variables is real, the separation of privileges is not, and nothing here proves least privilege.

## PostgreSQL version and image tags

- PostgreSQL **18** is a placeholder pinned in `compose.yaml` as the exact tag `postgres:18.6-trixie` (checked on Docker Hub on 2026-10-21). Mailpit is pinned as `axllent/mailpit:v1.31.6`. There is no `latest` and no bare major.
- **Use no features that exist only in PostgreSQL 18** (for example the built-in `uuidv7()`), so the project can drop to 17 if the hosting provider does not offer 18. The hosting step confirms availability.
- **The CI PostgreSQL service (added in b5) must use the same tag.** When you change the tag here, change it there in the same commit.
- **To update a tag:** look up the new tag on the image's Docker Hub tags page, change it in `compose.yaml`, run `docker compose pull && docker compose up -d --wait`, run `pnpm test`, and update the CI tag. A new minor version of the same major reuses the existing volume. A new **major** version does not: run `docker compose down -v` (dev data is disposable) or dump and restore.
- PostgreSQL 18 images keep their data under `/var/lib/postgresql/18/docker` and declare the volume at `/var/lib/postgresql`. `compose.yaml` mounts the volume there. Mounting it at the old `.../data` path would silently stop persisting data.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine` | Docker Desktop is not running. Start it and wait for the engine. |
| `required variable POSTGRES_PASSWORD is missing a value: copy .env.example to .env` | There is no `.env`. Copy `.env.example`. |
| `port is already allocated` or `address already in use` | Another program uses the host port. Change it in `.env` (and in the URLs, for PostgreSQL). |
| The app cannot connect with `localhost` | Use `127.0.0.1`. The container port is bound to IPv4 only, and `localhost` can resolve to `::1` on Windows. |
| `pnpm install` fails with `ERR_PNPM_UNSUPPORTED_ENGINE` | Your Node is older than 24.22.0. Install the pinned version. |
