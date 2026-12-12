# syntax=docker/dockerfile:1.7
# API + worker image. Build context: repository root (see docker-compose.yml).
#
#   api     : default CMD -> docker-entrypoint.sh (prisma migrate deploy, optional demo seed, node dist/main.js)
#   workers : same image, command ["node", "--enable-source-maps", "dist/worker.js"]
#
# No secrets are baked in: DATABASE_URL, REDIS_URL, JWT_SECRET and LLM keys are runtime environment only.
ARG NODE_IMAGE=node:20-bookworm-slim

FROM ${NODE_IMAGE} AS base
# openssl: required by the Prisma engines. ca-certificates: TLS to the LLM providers.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /app

# Every workspace manifest is needed: `npm ci` validates the whole lockfile.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/

# ---- build: full deps (incl. dev: prisma CLI, tsup), prisma generate, bundle to apps/api/dist ----
FROM manifests AS build
# The api postinstall runs `prisma generate`, which needs the schema.
COPY apps/api/prisma/schema.prisma apps/api/prisma/schema.prisma
RUN --mount=type=cache,target=/root/.npm \
    npm ci --workspace @platform/api --workspace @platform/shared --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
# prisma generate + tsup (dist/main.js, dist/worker.js, dist/seed.js; @platform/shared compiled in)
RUN npm run build -w @platform/api

# ---- prod-deps: production dependencies only (no prisma CLI, tsx, tsup, typescript) ----
FROM manifests AS prod-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --workspace @platform/api --workspace @platform/shared

# ---- prisma-cli: isolated Prisma CLI, pinned to the lockfile's version, for `migrate deploy` at start-up ----
FROM base AS prisma-cli
COPY package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    PRISMA_VERSION="$(node -p "require('./package-lock.json').packages['node_modules/prisma'].version")" \
 && npm install --prefix /opt/prisma-cli --no-package-lock --omit=dev "prisma@${PRISMA_VERSION}"

# ---- runtime ----
FROM base AS runtime
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=4000 \
    PATH=/opt/prisma-cli/node_modules/.bin:$PATH
COPY --from=prisma-cli /opt/prisma-cli /opt/prisma-cli
# node_modules (root + nested workspace node_modules) and manifests from the production install
COPY --from=prod-deps /app /app
# Generated Prisma client (+ query engine for this platform) from the build stage
COPY --from=build /app/node_modules/.prisma /app/node_modules/.prisma
COPY --from=build /app/apps/api/dist /app/apps/api/dist
COPY apps/api/prisma/schema.prisma /app/apps/api/prisma/schema.prisma
COPY apps/api/prisma/migrations /app/apps/api/prisma/migrations
COPY --chmod=755 apps/api/docker-entrypoint.sh /app/apps/api/docker-entrypoint.sh
# Defensive: strip CRLF in case the script was checked out on Windows without .gitattributes.
RUN sed -i 's/\r$//' /app/apps/api/docker-entrypoint.sh
WORKDIR /app/apps/api
USER node
EXPOSE 4000
# Liveness only (no dependency checks). Compose gates dependants on /api/ready instead; worker services
# (same image, no HTTP server) disable this healthcheck.
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["./docker-entrypoint.sh"]
