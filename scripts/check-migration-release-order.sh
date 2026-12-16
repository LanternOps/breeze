#!/usr/bin/env bash
# Migration release-order guard.
#
# Some migrations must reach customers one release after another migration,
# never in the same release (each row of scripts/migration-release-order.tsv
# names the reason). autoMigrate applies every file in apps/api/migrations, so
# if both land on main before a release is cut, both ship together. This guard
# makes the order mechanical: both files a row names must be in the tree, and a
# stable release tag (vX.Y.Z, no prerelease suffix) reachable from HEAD must
# already contain the earlier one and not the later one. Otherwise it fails,
# and the change carrying the later migration waits until that release is cut.
# Add a row in the same change that adds its later migration, and update it
# with any rename.
#
# A tag alone does not prove a release went out: a release run can fail after
# the tag is pushed, or leave the release a draft. Where `gh` is installed and
# signed in (the release procedure), the tag only counts when its GitHub
# release is published and neither a draft nor a prerelease. Elsewhere (CI has
# no token here) it warns that publication was not confirmed and judges by the
# tag alone.
#
# It runs in CI's Check Migrations job (full history and tags) and in the
# release procedure before the cut (.claude/skills/release, Step 0.2). It
# changes nothing at run time: an instance upgrading across both releases at
# once still applies both migrations in filename order.
#
# Row format (tab-separated; '#' lines and blank lines ignored):
#   <later migration filename>\t<earlier migration filename>\t<reason>
#
# Usage: check-migration-release-order.sh   (run from the repository root)

set -euo pipefail

MIGRATIONS_DIR="apps/api/migrations"
REGISTRY="scripts/migration-release-order.tsv"

fail() {
  echo "check-migration-release-order: error: $*" >&2
  exit 1
}

[ -f "$REGISTRY" ] || fail "$REGISTRY not found (run from the repository root)"

STABLE_TAG='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

# Whether GitHub releases can be read in this run: gh installed and signed in.
# Decided on first use, so a registry with no rows never calls gh.
gh_checks=""
gh_warned=false
gh_can_read_releases() {
  if [ -z "$gh_checks" ]; then
    gh_checks=false
    if command -v gh >/dev/null 2>&1 && gh auth status </dev/null >/dev/null 2>&1; then
      gh_checks=true
    fi
  fi
  [ "$gh_checks" = true ]
}

# True when the tag's GitHub release is published (not a draft, not a
# prerelease). A tag with no release, or one gh cannot read, is not published.
release_published() {
  local state
  state="$(gh release view "$1" --json isDraft,isPrerelease --jq '"\(.isDraft) \(.isPrerelease)"' </dev/null 2>/dev/null)" || return 1
  [ "$state" = "false false" ]
}

line_number=0
active=0
while IFS= read -r line || [ -n "$line" ]; do
  line_number=$((line_number + 1))
  case "$line" in
    ""|'#'*) continue ;;
  esac
  IFS=$'\t' read -r later earlier reason extra <<EOF
$line
EOF
  if [ -z "${later:-}" ] || [ -z "${earlier:-}" ] || [ -z "${reason:-}" ] || [ -n "${extra:-}" ]; then
    fail "malformed row $line_number in $REGISTRY: expected <later>, <earlier> and <reason>, tab-separated"
  fi

  # Every row names two files that are in the tree. A row added with the later
  # migration stays true for good (shipped migrations are never deleted), so a
  # missing file means one was renamed and the row was not updated with it.
  for named in "$later" "$earlier"; do
    [ -f "$MIGRATIONS_DIR/$named" ] || \
      fail "row $line_number in $REGISTRY names $named, which is not in $MIGRATIONS_DIR. If the migration was renamed, update the row in the same change."
  done
  active=$((active + 1))

  carried_by=""
  passed_over=""
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    [[ "$tag" =~ $STABLE_TAG ]] || continue
    git cat-file -e "$tag:$MIGRATIONS_DIR/$earlier" 2>/dev/null || continue
    # A tag that already carries the later migration shipped both together.
    git cat-file -e "$tag:$MIGRATIONS_DIR/$later" 2>/dev/null && continue
    if gh_can_read_releases; then
      if ! release_published "$tag"; then
        passed_over="$passed_over $tag"
        continue
      fi
    elif [ "$gh_warned" = false ]; then
      echo "check-migration-release-order: warning: gh is not installed or not signed in, so whether each release tag was published (not a draft or a failed release run) is not confirmed; judging by the tag alone." >&2
      gh_warned=true
    fi
    carried_by="$tag"
    break
  done < <(git tag --merged HEAD --list 'v*' --sort=-v:refname)

  if [ -z "$carried_by" ]; then
    {
      echo "check-migration-release-order: error: $later must ship in a release after the one that carries $earlier."
      echo "  No stable release tag reachable from HEAD contains $earlier without $later, so both would ship in the next release."
      if [ -n "$passed_over" ]; then
        echo "  Tags that carry $earlier but whose GitHub release is not published (missing, draft or prerelease):$passed_over"
      fi
      echo "  Reason: $reason"
      echo "  Hold the change that adds $later until a release containing $earlier is tagged."
      echo "  (Needs full history and tags: git fetch --tags --unshallow.)"
    } >&2
    exit 1
  fi
  echo "check-migration-release-order: $later follows $earlier, shipped in $carried_by"
done < "$REGISTRY"

echo "check-migration-release-order: OK ($active active row(s))"
