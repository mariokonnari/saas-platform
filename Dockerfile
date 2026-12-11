# The production image (ADR 0016 D6 and O1 A; going-public stop 3, notes N437 and N438): one container holding Caddy, the API and the
# worker under a supervisor, plus `ops` for the deploy's migrations (stop 5). Checked by tools/src/image (`pnpm image`), locally and
# in CI's image job.
#
# Every base is pinned by tag AND digest. The digests are the multi-platform index digests read on 2026-12-07; the Node one is the
# image of the argon2 timing in N430. tini is pinned to Debian bookworm's exact package version.
#
# The image that runs is Debian slim with the Node image's node binary copied in, and nothing else of the Node image (going-public
# stop 4, the owner's option A, note N445): no npm, npx, corepack or yarn in ANY layer. The Node image ships npm with its own
# dependencies (minimatch 10.2.5, with open advisories in stop 4) and yarn as one bundled file; nothing in production runs them, and a
# file deleted in a later layer would still be published in the base layer. The Debian pin follows the Node pin's age rule (at least
# 14 days old: bookworm-20261123-slim, pushed 2026-11-24, read on 2026-12-09) and is the Node image's release (Debian 12.15, glibc
# 2.36-9+deb12u14, the same libstdc++6 and libgcc-s1, compared on 2026-12-09). tools/test/image.test.ts and `pnpm image` check both. The build installs only from the
# lockfile (--frozen-lockfile, so pnpm's release-age rule applies as in CI). The image is NOT claimed to be reproducible bit for bit
# (timestamps and apt's index differ between builds); stops 4 and 5 deploy it by its own digest.
#
# Nothing secret is in the build context (.dockerignore admits a fixed list of paths and refuses every .env) or in the image: every
# secret comes from the environment at run time. The test that inspects the image for secrets is stop 4's (ADR 0016, 2026-12-07).

ARG NODE_IMAGE=node:24.22.0-bookworm-slim@sha256:91acba91b842bec0bf7ea6f5e09c644c7ccad72c4996ed9616d861d1c7cd60d4
ARG CADDY_IMAGE=caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
ARG DEBIAN_IMAGE=debian:bookworm-20261123-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# Build: the whole workspace with its development dependencies, compiled as CI compiles it (`pnpm build`: tsc -b, then vite build).
FROM ${NODE_IMAGE} AS build
ENV CI=true
WORKDIR /repo
RUN corepack enable
# The manifests first, so a change to the sources reuses the installed dependencies; deploy/ last, so a change to the Caddyfile or the
# supervisor rebuilds only the final image.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/ops/package.json apps/ops/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY tools/package.json tools/
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tools/ tools/
RUN pnpm build
COPY deploy/assemble.sh deploy/
RUN bash deploy/assemble.sh

# Production dependencies only, of the three programs the image holds and the packages they import.
FROM ${NODE_IMAGE} AS deps
ENV CI=true
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/ops/package.json apps/ops/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY tools/package.json tools/
RUN pnpm install --prod --frozen-lockfile --filter "@saas/api..." --filter "@saas/worker..." --filter "@saas/ops..."

FROM ${CADDY_IMAGE} AS caddy

# The Node image, only as the source of its node binary.
FROM ${NODE_IMAGE} AS node

# The image that runs: Debian slim, the user `node` made as the Node image makes it (uid and gid 1000), tini, and the node binary.
FROM ${DEBIAN_IMAGE}
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini=0.19.0-1+b3 \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/bash --create-home node
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy
WORKDIR /app
COPY --from=deps /repo/node_modules ./node_modules
COPY --from=deps /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=deps /repo/apps/ops/node_modules ./apps/ops/node_modules
COPY --from=deps /repo/apps/worker/node_modules ./apps/worker/node_modules
COPY --from=deps /repo/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /repo/packages/db/node_modules ./packages/db/node_modules
COPY --from=deps /repo/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=build /out/ ./
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --chmod=0755 deploy/supervisor.sh /usr/local/bin/supervisor
# Not secrets: where things listen, and production mode, so every production refusal of the apps' settings applies. Caddy's data and
# config folders point at /tmp because the code under /app belongs to root and the processes run as `node`, which cannot change it.
ENV NODE_ENV=production \
  PORT=10000 \
  API_HOST=127.0.0.1 \
  API_PORT=3100 \
  XDG_DATA_HOME=/tmp/caddy/data \
  XDG_CONFIG_HOME=/tmp/caddy/config
USER node
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/supervisor"]
