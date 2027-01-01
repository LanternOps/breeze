#!/usr/bin/env bash
# Tripwire: the Go toolchain on PATH must not build darwin binaries whose
# Mach-O minos is higher than the floor declared in agent/platform-floors.json.
# Override the toolchain with GO=/path/to/go.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GO_BIN="${GO:-go}"
READER="$ROOT/scripts/release/macho-min-os.mjs"
floor="$(node "$READER" --target)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/main.go" <<'GOSRC'
package main

func main() { println("hello") }
GOSRC
cat >"$tmp/go.mod" <<'GOMOD'
module floorprobe

go 1.21
GOMOD

echo "check-darwin-floor: toolchain $("$GO_BIN" version), declared macOS floor $floor"
for arch in arm64 amd64; do
  (cd "$tmp" && CGO_ENABLED=0 GOOS=darwin GOARCH="$arch" GOFLAGS=-mod=mod "$GO_BIN" build -o "hello-$arch" .)
done
# Use the same compatibility check as the final release artifacts.
node "$READER" --check "$tmp/hello-arm64" "$tmp/hello-amd64"
