#!/usr/bin/env bash
#
# build-stamped.sh — the single correct way to build Breeze images on a
# hotfix line. Never hand-roll `docker build` for a deploy: this reads the
# release version (BREEZE_VERSION) and the target tags (BREEZE_*_IMAGE_REF)
# straight from the host .env, stamps both images, and verifies the stamp
# landed before it reports OK.
#
# Why this exists: the Dockerfiles default APP_VERSION / PUBLIC_APP_VERSION to
# a neutral 0.1.0, and the real version lives only in .env. A bare
# `docker build` silently produces an un-stamped image and the UI shows 0.1.0.
# This wrapper makes that mistake impossible to ship quietly — it fails if the
# version is missing or the built image does not carry it.
#
# The official release flow is different and already correct: CI stamps and
# pushes ghcr.io/.../api:${BREEZE_VERSION}, and the host `docker compose pull`s
# it. This script is for locally-built hotfix lines (e.g. breeze-api:cipp-hudu).
#
# Usage:
#   scripts/build-stamped.sh [env-file]
#
#   env-file  default /opt/breeze/.env (the host's live .env)
#
# Run it from a repo checkout (the build context root).
set -euo pipefail

ENV_FILE="${1:-/opt/breeze/.env}"
[ -f "$ENV_FILE" ] || { echo "build-stamped: env file not found: $ENV_FILE" >&2; exit 1; }

read_env() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2-; }

V="$(read_env BREEZE_VERSION)"
[ -n "$V" ] || { echo "build-stamped: BREEZE_VERSION not set in $ENV_FILE" >&2; exit 1; }

API_TAG="$(read_env BREEZE_API_IMAGE_REF)"; API_TAG="${API_TAG:-breeze-api:local}"
WEB_TAG="$(read_env BREEZE_WEB_IMAGE_REF)"; WEB_TAG="${WEB_TAG:-breeze-web:local}"

echo "build-stamped: version=$V"
echo "build-stamped: api=$API_TAG web=$WEB_TAG"

docker build -f docker/Dockerfile.api --build-arg APP_VERSION="$V" -t "$API_TAG" .
docker build -f docker/Dockerfile.web --build-arg PUBLIC_APP_VERSION="$V" -t "$WEB_TAG" .

# Verify the stamp actually landed. The two images carry the version
# differently, so probe each the way it is stored:
#   - API: APP_VERSION is a runtime env var baked into the image.
#   - Web: PUBLIC_APP_VERSION is baked into the JS bundle at build time
#     (import.meta.env), NOT kept as a runtime env var — so grep the bundle.
# A mismatch fails the build loudly.
fail=0
api_env="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$API_TAG")"
echo "$api_env" | grep -qx "APP_VERSION=$V" || { echo "build-stamped: $API_TAG missing APP_VERSION=$V" >&2; fail=1; }
web_hit="$(docker run --rm --entrypoint sh "$WEB_TAG" -c "grep -rq '$V' /app/dist/client 2>/dev/null && echo yes")"
[ -n "$web_hit" ] || { echo "build-stamped: $WEB_TAG bundle missing version $V" >&2; fail=1; }

[ "$fail" -eq 0 ] || exit 1
echo "build-stamped: OK — both images stamped $V"