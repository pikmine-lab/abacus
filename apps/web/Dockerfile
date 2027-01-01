# Web app image. Build context is the repository root:
#   docker build -f apps/web/Dockerfile .
# Next.js standalone output: the runtime image carries only the traced server
# bundle and static assets, no pnpm and no workspace.
FROM node:26-slim AS build
WORKDIR /app
# Corepack, which the Node image does not carry, runs the pnpm version that
# package.json names in packageManager.
RUN npm install -g corepack@0.37.0 && corepack enable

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
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/
RUN pnpm install --frozen-lockfile

COPY . .
# Build-only placeholders: pages are dynamic, nothing connects at build time,
# but the auth module refuses to load without a secret in production mode, or
# without the MCP endpoint its tokens are bound to.
ENV NEXT_TELEMETRY_DISABLED=1 \
    BETTER_AUTH_SECRET=build-only \
    MCP_URL=https://build.invalid/mcp \
    DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN pnpm --filter @abacus/web build
# Next's file tracer copies only cjs/ out of @swc/helpers in a pnpm store, but
# the runtime resolves the esm/ entries too: complete the traced package.
RUN cp -r node_modules/.pnpm/@swc+helpers@*/node_modules/@swc/helpers/esm \
      apps/web/.next/standalone/node_modules/.pnpm/@swc+helpers@*/node_modules/@swc/helpers/

FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
EXPOSE 3000
ENV HOSTNAME=0.0.0.0 PORT=3000
CMD ["node", "apps/web/server.js"]
