#!/usr/bin/env bash
# Each integration runner owns two Compose projects. Pull their shared images
# once while pnpm installs, then let both projects initialize concurrently.
set -euo pipefail

# On early exit, finish with the background clients before the workflow's
# always() steps collect logs and tear down both projects.
cleanup() {
  local pid
  for pid in $(jobs -pr); do
    kill "$pid" 2>/dev/null || true
  done
  wait
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pnpm install --frozen-lockfile &
install_pid=$!

# Retry only the image pull on a transient Docker Hub failure (#5892).
for attempt in 1 2 3; do
  if docker compose -f docker-compose.test.yml pull; then
    break
  fi
  if [[ $attempt == 3 ]]; then
    echo "::error::Failed to pull test-stack images after 3 attempts."
    exit 1
  fi
  echo "::warning::docker compose pull failed (attempt $attempt/3), retrying in $((attempt * 10))s"
  sleep "$((attempt * 10))"
done

COMPOSE_PROJECT_NAME=breeze-test-b \
  BREEZE_TEST_PG_PORT=5434 BREEZE_TEST_REDIS_PORT=6381 \
  BREEZE_TEST_PG_CONTAINER=breeze-postgres-test-b BREEZE_TEST_REDIS_CONTAINER=breeze-redis-test-b \
  BREEZE_TEST_NETWORK=breeze-test-network-b \
  docker compose -f docker-compose.test.yml up -d --wait --wait-timeout 60 &
second_pid=$!

docker compose -f docker-compose.test.yml up -d
timeout 60 bash -c 'until docker exec breeze-postgres-test pg_isready -h 127.0.0.1 -U breeze_test -d breeze_test; do sleep 1; done'
timeout 60 bash -c 'until docker exec breeze-redis-test valkey-cli ping | grep -q PONG; do sleep 1; done'

# A bare wait would hide either child's failure.
wait "$second_pid" || { echo "::error::Second test stack failed to start."; exit 1; }
wait "$install_pid" || { echo "::error::Frozen pnpm install failed."; exit 1; }
