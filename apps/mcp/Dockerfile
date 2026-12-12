# syntax=docker/dockerfile:1.7
# MCP server over Streamable HTTP. Build context: repository root.
# MCP_AUTH_TOKEN is runtime-only (the server refuses to start in http mode without it).
ARG NODE_IMAGE=node:20-bookworm-slim

# Every workspace manifest is needed: `npm ci` validates the whole lockfile.
FROM ${NODE_IMAGE} AS manifests
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/

FROM manifests AS build
RUN --mount=type=cache,target=/root/.npm \
    npm ci --workspace @platform/mcp --include-workspace-root --ignore-scripts
COPY tsconfig.base.json ./
COPY apps/mcp apps/mcp
RUN npm run build -w @platform/mcp

FROM manifests AS prod-deps
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --workspace @platform/mcp

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_HOST=0.0.0.0 MCP_PORT=4100
COPY --from=prod-deps /app /app
COPY --from=build /app/apps/mcp/dist /app/apps/mcp/dist
WORKDIR /app/apps/mcp
USER node
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||4100)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/main.js"]
