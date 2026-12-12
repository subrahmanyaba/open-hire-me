#!/bin/sh
# API container entrypoint: apply pending migrations, optionally seed the demo, then exec the server so it is the
# process that receives SIGTERM (graceful shutdown). Workers do not use this script (command: node dist/worker.js).
set -eu

if [ "${MIGRATE_ON_START:-true}" = "true" ]; then
  echo "[entrypoint] prisma migrate deploy"
  # Prisma takes a Postgres advisory lock, so several API replicas starting at once are safe.
  prisma migrate deploy --schema ./prisma/schema.prisma
fi

if [ "${SEED_ON_START:-false}" = "true" ]; then
  # Idempotent demo seed (skips when jobs exist). It creates demo users: never enable it for a real deployment.
  echo "[entrypoint] seeding demo data (SEED_ON_START=true)"
  node --enable-source-maps dist/seed.js
fi

exec node --enable-source-maps dist/main.js "$@"
