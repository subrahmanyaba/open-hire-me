# syntax=docker/dockerfile:1
# Build context: repository root. Runs the MCP server with the Streamable HTTP transport.
FROM node:20-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/
RUN npm ci --workspace @platform/mcp --include-workspace-root --ignore-scripts

FROM deps AS runtime
COPY tsconfig.base.json ./
COPY apps/mcp apps/mcp
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_HOST=0.0.0.0 MCP_PORT=4100
WORKDIR /app/apps/mcp
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:4100/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "src/main.ts"]
