#!/usr/bin/env bash
# Assembles /out in the image's build stage (Dockerfile): the compiled code the container runs, and nothing else (going-public stop 3;
# the landing row "The demo command is compiled into dist/ with everything else"). tsc -b emits src AND test into each dist/, and
# @saas/shared emits its tests beside its sources, so the image never takes a dist/ folder whole. tools/src/image checks the result
# inside the built image: dist/src present, no test, no dev/ folder, no spike.
set -euo pipefail

out=/out

# The API, the worker and ops (stop 5's deploy runs `ops migrate` from this image), and the packages they import: their dist/src only.
for pkg in apps/api apps/worker apps/ops packages/core packages/db; do
  mkdir -p "$out/$pkg/dist"
  cp "$pkg/package.json" "$out/$pkg/"
  cp -R "$pkg/dist/src" "$out/$pkg/dist/src"
done

# @saas/shared compiles src/ straight into dist/ (rootDir src), its tests and its test-support folder beside the sources.
mkdir -p "$out/packages/shared/dist"
cp packages/shared/package.json "$out/packages/shared/"
(
  cd packages/shared/dist
  find . -type f -name '*.js' ! -name '*.test.js' ! -path './test-support/*' -exec cp --parents {} "$out/packages/shared/dist/" \;
)

# The reviewed SQL migrations that `ops migrate` applies (packages/db/src/migrate.ts finds them beside the package's package.json).
cp -R packages/db/drizzle "$out/packages/db/drizzle"

# Never in the image: development-only code (apps/worker/src/dev, the demo command, note N184), the unit tests that sit beside their
# sources in src/ and so compile into dist/src (apps/api/src/env.test.ts and others: found by the image check's first run, N438), type
# declarations and source maps.
find "$out" -type d -name dev -prune -exec rm -rf {} +
find "$out" -type f -name '*.test.js' -delete
find "$out" -type f \( -name '*.d.ts' -o -name '*.map' -o -name '*.tsbuildinfo' \) -delete

# The built web app, which Caddy serves (deploy/Caddyfile).
cp -R apps/web/dist "$out/web"
