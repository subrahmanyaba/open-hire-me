# syntax=docker/dockerfile:1
# Build context: repository root (see docker-compose.yml).
FROM node:20-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/api/prisma apps/api/prisma
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/
RUN npm ci --workspace @platform/api --workspace @platform/shared --include-workspace-root --ignore-scripts

FROM deps AS runtime
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npx --workspace @platform/api prisma generate
ENV NODE_ENV=production
WORKDIR /app/apps/api
EXPOSE 4000
# Default command = the HTTP API: sync schema (pgvector extension is created by the schema + init.sql), optionally
# seed, then start. The worker services reuse this image with `command: ["npx", "tsx", "src/worker.ts"]`.
CMD ["sh", "-c", "npx prisma db push --skip-generate && if [ \"$SEED_ON_START\" = \"true\" ]; then npx tsx prisma/seed.ts; fi && npx tsx src/main.ts"]
