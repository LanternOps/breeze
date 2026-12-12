# syntax=docker/dockerfile:1

# Build only the isolated executor workspace from the frozen monorepo lockfile.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
RUN npm install -g pnpm@10.34.5
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
COPY patches ./patches
COPY apps/m365-graph-actions-executor/package.json ./apps/m365-graph-actions-executor/
COPY packages/shared/package.json ./packages/shared/
RUN pnpm install --frozen-lockfile --filter=@breeze/m365-graph-actions-executor...

COPY apps/m365-graph-actions-executor/tsconfig.json apps/m365-graph-actions-executor/tsup.config.ts ./apps/m365-graph-actions-executor/
COPY apps/m365-graph-actions-executor/src ./apps/m365-graph-actions-executor/src
COPY packages/shared/src ./packages/shared/src
RUN pnpm --filter=@breeze/m365-graph-actions-executor build && \
    pnpm --filter=@breeze/m365-graph-actions-executor deploy --legacy --prod /deployed

# The runner contains the compiled entrypoint and production dependencies only.
# Credentials, identity tokens, JWKs, and tenant descriptors are injected by the
# identity-capable deployment environment at runtime; none enter this image.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runner
WORKDIR /app
ENV NODE_ENV=production
# Build identity served by GET /version (no secrets).
ARG APP_VERSION=unknown
ARG GIT_SHA=unknown
ENV APP_VERSION=${APP_VERSION}
ENV GIT_SHA=${GIT_SHA}
ENV M365_GRAPH_ACTIONS_EXECUTOR_AUTOSTART=1

# CVE-2026-14456: the pinned base digest predates fixed libcrypto3/libssl3 3.5.8-r0,
# so upgrade those packages; remove the bundled npm/npx package managers because
# the runtime entrypoint is `node` and never invokes them.
# CVE-2026-124747: the base also ships busybox 1.38.0-r9; fixed in 1.38.0-r12.
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh ssl_client && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --from=build --chown=node:node /deployed/node_modules ./node_modules
COPY --from=build --chown=node:node /deployed/dist ./dist
COPY --from=build --chown=node:node /deployed/package.json ./package.json

USER node
EXPOSE 3004
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["node", "-e", "fetch(`http://${process.env.M365_GRAPH_ACTIONS_EXECUTOR_BIND_HOST}:${process.env.M365_GRAPH_ACTIONS_EXECUTOR_PORT}/healthz`).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "dist/index.cjs"]
