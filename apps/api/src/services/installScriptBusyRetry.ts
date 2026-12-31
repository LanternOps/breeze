/**
 * Shell helper shared by the generated install scripts (GET /install.sh and
 * the macOS installer zip's install.sh) for their installer and binary
 * downloads.
 *
 * Those download routes answer 503 with a Retry-After header while the server
 * is already serving its maximum number of downloads at once
 * (services/publicDownloadResponses.ts). fetch_with_busy_retry retries that
 * answer only: up to 5 attempts in all, waiting what Retry-After asks (1 to 30
 * seconds; 10 when absent), and prints the last HTTP status so the caller can
 * name a server that stayed busy.
 *
 * Usage: HTTP_CODE="$(fetch_with_busy_retry <url> <output file> [<headers file>])" || true
 *
 * Plain bash 3.2 (macOS /bin/bash); safe under `set -euo pipefail`.
 */
export const SH_FETCH_WITH_BUSY_RETRY = `fetch_with_busy_retry() {
  local url="$1" out="$2" headers="\${3:-}" attempts=5 max_wait=30 attempt=1 code="" wait="" own_headers=""
  if [[ -z "$headers" ]]; then
    headers="$(mktemp)"
    own_headers=1
  fi
  while true; do
    code="$(curl -fsSL -D "$headers" -w '%{http_code}' -o "$out" "$url" 2>/dev/null)" || true
    if [[ "$code" != "503" ]] || (( attempt >= attempts )); then
      break
    fi
    wait="$(grep -i '^retry-after:' "$headers" 2>/dev/null | tail -n 1 | cut -d ':' -f 2- | tr -dc '0-9' | cut -c 1-4 || true)"
    if [[ -z "$wait" ]]; then wait=10; fi
    wait=$((10#$wait))
    if (( wait < 1 )); then wait=1; fi
    if (( wait > max_wait )); then wait=$max_wait; fi
    echo "The server is busy serving other downloads (HTTP 503); retrying in \${wait}s (attempt \${attempt} of \${attempts})..." >&2
    sleep "$wait"
    attempt=$((attempt + 1))
  done
  if [[ -n "$own_headers" ]]; then rm -f "$headers"; fi
  printf '%s' "$code"
}`;

/** The message a script prints when the last attempt was still a 503. */
export const SH_BUSY_GAVE_UP_MESSAGE =
  'The server stayed busy serving other downloads (HTTP 503) after 5 attempts. Wait a few minutes and run this script again.';
