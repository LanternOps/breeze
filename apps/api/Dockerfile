# ============================================
# Breeze RMM API - Multi-stage Dockerfile
# ============================================

# Stage 1: Base image with pnpm
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN npm install -g pnpm@10.34.5
RUN apk add --no-cache libc6-compat python3 make g++
WORKDIR /app

# Stage 2: Install dependencies
FROM base AS deps
WORKDIR /app

# Copy workspace configuration
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/api/package.json ./apps/api/
COPY packages/shared/package.json ./packages/shared/
# apps/api and the built-in @breeze/ext-workspace extension depend on these
# source-only workspace packages; their manifests must be present so pnpm
# creates the workspace symlinks the API's tsup bundle resolves at build time.
COPY packages/extension-sdk/package.json ./packages/extension-sdk/
COPY packages/extension-web-sdk/package.json ./packages/extension-web-sdk/
COPY packages/extension-testkit/package.json ./packages/extension-testkit/
COPY ee/workspace/package.json ./ee/workspace/

# Install all dependencies
RUN pnpm install --frozen-lockfile --prefer-offline

# Stage 3: Build the application
FROM base AS builder
WORKDIR /app

ARG NODE_ENV=production
ENV NODE_ENV=${NODE_ENV}

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=deps /app/packages ./packages
COPY --from=deps /app/ee ./ee

# Copy source code
COPY apps/api ./apps/api
COPY packages ./packages
COPY ee ./ee
COPY tsconfig.json ./

# Build the built-in workspace extension's web bundle. Its server code needs
# no separate build step here -- the API's own tsup build (below) bundles
# @breeze/ext-workspace source directly via noExternal: [/^@breeze\//].
RUN pnpm --filter @breeze/ext-workspace build:web

# Build the API
WORKDIR /app/apps/api
RUN pnpm build

# Export only compiled files. Release jobs replace this stage with a named
# context containing these same-run artifacts; ordinary builds use builder.
FROM scratch AS release-dist
COPY --from=builder /app/apps/api/dist /apps/api/dist
COPY --from=builder /app/ee/workspace/dist /ee/workspace/dist

# Production dependency closure only. `deps` installs devDependencies too
# (vitest, tsup, drizzle-kit, ...) because builder needs them; the runner must
# not ship them. Copying deps' node_modules shipped ~1 GB of build/test tooling
# and with it every advisory in that tooling -- e.g. picomatch
# (CVE-2026-112366, #12114), which has no production path into @breeze/api.
# dist/index.cjs bundles @breeze/* sources and keeps only apps/api's
# `dependencies` external (tsup.config.ts), so the prod closure is all it loads.
# The node_modules trees are deleted and re-linked from deps' content-addressed
# store (outside /app), offline. Running `pnpm install --prod` over the existing
# trees is NOT enough: it only unlinks the dev packages and leaves them in
# node_modules/.pnpm, where they still ship and still scan (verified).
# Inheriting from deps keeps the workspace manifests in lockstep with it.
FROM deps AS prod-deps
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules ee/*/node_modules && \
    pnpm install --frozen-lockfile --offline --prod

# Runtime source and workspace dependencies do not require compilation. Keeping
# them separate lets release packaging skip builder when release-dist is supplied.
FROM prod-deps AS runtime-source
COPY packages ./packages
COPY ee ./ee
COPY apps/api/package.json ./apps/api/package.json
COPY apps/api/migrations ./apps/api/migrations
COPY apps/api/assets ./apps/api/assets

# YARA rule pre-check (#6263 W03a): `breeze-yarac` is the agent's own compiler
# and compile policy (agent/cmd/breeze-yarac), so a rule set that validates
# here compiles on every agent of the same engine. Cross-compiled on the build
# platform (pure Go, CGO off) instead of under QEMU for each target arch. The
# Go tag must equal agent/go.mod's `go` directive
# (scripts/security/check-go-version-pins.sh); the digest pins the image.
FROM --platform=$BUILDPLATFORM golang:1.26.12-alpine@sha256:e48d0fb2a2d1aa6959b08cc4424ac6ec0f166af3812b6beec13b56dfc401c674 AS yarac
ARG TARGETOS
ARG TARGETARCH
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src/agent
COPY agent/go.mod agent/go.sum ./
RUN go mod download
COPY agent/cmd/breeze-yarac ./cmd/breeze-yarac
COPY agent/internal ./internal
COPY agent/pkg/httpguard ./pkg/httpguard
RUN GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags "-s -w" -o /out/breeze-yarac ./cmd/breeze-yarac

# Stage 4: Production runner
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runner
WORKDIR /app

# Refresh libcrypto3/libssl3 because the pinned base digest predates the fix for
# CVE-2026-14456; install wget for healthcheck; remove the bundled npm (and its
# vendored undici, CVE-2026-12151) since the runtime entrypoint is `node`, not npm.
# CVE-2026-124747: the base also ships busybox 1.38.0-r9; fixed in 1.38.0-r12.
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh ssl_client && \
    apk add --no-cache wget && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Set production environment
ENV NODE_ENV=production
ENV API_PORT=3001
ARG APP_VERSION=0.2.0
ENV APP_VERSION=${APP_VERSION}
# Build stamp: `DT-YYYYMMDDHHMM-<short sha>` (UTC build time + commit); read by
# version.ts and served from /system/version. Empty when not baked.
ARG BUILD_STAMP=""
ENV BUILD_STAMP=${BUILD_STAMP}
# Server-only release images bake the binaries release they pair with (empty
# for full releases); read by services/binarySource.ts. Never set via compose.
ARG BREEZE_BINARIES_VERSION=""
ENV BREEZE_BINARIES_VERSION=${BREEZE_BINARIES_VERSION}

# Create non-root user for security
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 hono

# Copy API build output and dependencies while preserving pnpm workspace symlink layout.
# /app/apps/api/node_modules links into /app/node_modules/.pnpm.
COPY --from=release-dist --chown=hono:nodejs /apps/api/dist ./apps/api/dist
COPY --from=runtime-source --chown=hono:nodejs /app/apps/api/package.json ./apps/api/package.json
COPY --from=prod-deps --chown=hono:nodejs /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps --chown=hono:nodejs /app/node_modules ./node_modules
COPY --from=runtime-source --chown=hono:nodejs /app/packages ./packages

# Built-in extensions: this runner's WORKDIR ends at /app/apps/api (see below),
# and builtinRegistry.ts's CJS-bundle fallback resolves packageDir relative to
# process.cwd() -- so the copy destination must be apps/api/ee, not /app/ee.
COPY --from=runtime-source --chown=hono:nodejs /app/ee ./apps/api/ee
COPY --from=release-dist --chown=hono:nodejs /ee/workspace/dist ./apps/api/ee/workspace/dist

# Copy migration files for auto-migrate on startup
COPY --from=runtime-source --chown=hono:nodejs /app/apps/api/migrations ./apps/api/migrations
# Document theme assets (vendored OFL font files for proposal/quote PDF
# rendering — see apps/api/src/services/documentThemes.ts). FONT_DIR resolves
# from process.cwd(), and this runner's cwd ends at /app/apps/api (WORKDIR
# below), so the destination mirrors the migrations copy above.
COPY --from=runtime-source --chown=hono:nodejs /app/apps/api/assets ./apps/api/assets
# YARA pre-check binary (services/yaraPrecheck.ts default path). Root-owned and
# not writable by the runtime user.
COPY --from=yarac /out/breeze-yarac /usr/local/bin/breeze-yarac
# Run the API from its workspace path so module resolution uses apps/api/node_modules first.
WORKDIR /app/apps/api

# Switch to non-root user
USER hono

# Expose API port
EXPOSE 3001

# Health check endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:3001/health || exit 1

# Start the application
CMD ["node", "dist/index.cjs"]
