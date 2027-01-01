# MCP server image. Build context is the repository root:
#   docker build -f apps/mcp/Dockerfile .
# Node 26 runs the TypeScript sources directly (type stripping): no build step,
# what runs in the container is exactly what the tests exercised.
FROM node:26-slim
WORKDIR /app

# Corepack, which the Node image does not carry, runs the pnpm version that
# package.json names in packageManager.
RUN npm install -g corepack@0.37.0 && corepack enable

# Install with only the manifests first so the layer caches across code changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/application/package.json packages/application/
COPY packages/auth/package.json packages/auth/
COPY packages/commitments/package.json packages/commitments/
COPY packages/core/package.json packages/core/
COPY packages/identity/package.json packages/identity/
COPY packages/investments/package.json packages/investments/
COPY packages/kernel/package.json packages/kernel/
COPY packages/ledger/package.json packages/ledger/
COPY packages/market/package.json packages/market/
COPY packages/platform/package.json packages/platform/
COPY packages/recoveries/package.json packages/recoveries/
COPY apps/mcp/package.json apps/mcp/
RUN pnpm install --frozen-lockfile --prod

COPY migrations migrations
COPY packages/application packages/application
COPY packages/auth packages/auth
COPY packages/commitments packages/commitments
COPY packages/core packages/core
COPY packages/identity packages/identity
COPY packages/investments packages/investments
COPY packages/kernel packages/kernel
COPY packages/ledger packages/ledger
COPY packages/market packages/market
COPY packages/platform packages/platform
COPY packages/recoveries packages/recoveries
COPY apps/mcp apps/mcp

ENV NODE_ENV=production
EXPOSE 3000

# Migrations run at startup: forward-only, advisory-locked, so concurrent
# replicas cannot race each other.
CMD ["sh", "-c", "node packages/platform/src/migrate.ts && node apps/mcp/src/main.ts"]
