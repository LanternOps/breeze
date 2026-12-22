#!/usr/bin/env bash
# Pre-flight for the patch advisory feed workflow (#14138): every input the run needs must be set
# before anything is downloaded, signed or uploaded. Prints names only, never a value or a URL.
set -euo pipefail

missing=0

require_secret() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    echo "::error::${name} is not set in the signing-production environment"
    missing=1
  fi
}

require_secret PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY
require_secret PATCH_ADVISORY_EXPORT_URLS
require_secret PATCH_ADVISORY_EXPORT_TOKEN

# The instances accept only a token of 32 characters or more (routes/internal/patchAdvisoryExport.ts).
token_trimmed="$(printf '%s' "${PATCH_ADVISORY_EXPORT_TOKEN:-}" | tr -d '[:space:]')"
if [ -n "$token_trimmed" ] && [ "${#token_trimmed}" -lt 32 ]; then
  echo "::error::PATCH_ADVISORY_EXPORT_TOKEN is shorter than 32 characters; the instances refuse it"
  missing=1
fi

if [ -z "${PATCH_ADVISORY_FEED_PUBLIC_KEYS:-}" ]; then
  echo "::error::PATCH_ADVISORY_FEED_PUBLIC_KEYS is not set as a repository or environment variable"
  missing=1
fi

if [ -n "${PATCH_ADVISORY_EXPORT_URLS:-}" ]; then
  line_no=0
  urls=0
  while IFS= read -r line || [ -n "$line" ]; do
    line_no=$((line_no + 1))
    line="${line%$'\r'}"
    # Surrounding whitespace is ignored; blank lines are skipped.
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -z "$line" ] && continue
    urls=$((urls + 1))
    case "$line" in
      https://?*) ;;
      *)
        echo "::error::PATCH_ADVISORY_EXPORT_URLS line ${line_no} is not an https URL"
        missing=1
        ;;
    esac
  done <<< "$PATCH_ADVISORY_EXPORT_URLS"
  if [ "$urls" -eq 0 ]; then
    echo "::error::PATCH_ADVISORY_EXPORT_URLS lists no URL"
    missing=1
  fi
fi

exit "$missing"
