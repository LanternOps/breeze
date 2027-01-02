#!/usr/bin/env bash
# Reads changed-file paths on stdin (one per line) and prints fifteen lines in
# GITHUB_OUTPUT form: `code`, `docs`, `agent`, `app`, the six area flags
# `api`, `web`, `portal`, `addins`, `m365`, `rust`, `topology_browser`,
# `agent_code`, `integration`, `path_readers` (booleans), then `reader_tests`
# (sorted space-separated test paths; empty with path_readers=true means all).
# One optional argument:
# `--pull-request` (path-gates `integration`; see below).
#
# `agent_code=true` is the agent area: agent/**, shared packages, CI/tooling,
# global infrastructure inputs, unknown paths, and files Go tests read in apps/.
# Node-install root manifests set the app areas only. `agent` remains the
# separate QEMU recovery-media dependency gate.
#
# A documentation path is docs/**, apps/docs/**, or a *.md / *.mdx file
# anywhere — the exact set `ci.yml` used to `paths-ignore` and `docs-ci.yml`
# used to trigger on. `code=false` means EVERY path is documentation, so the
# code jobs are skipped; `docs=true` means at least one is, so the docs check
# (astro check + build) runs.
#
# `agent=true` gates the Recovery media E2E (QEMU) job: true when a changed
# path is in the job's pinned dependency set (qemu-gate-paths.txt beside this
# script — the two Go commands it builds, their transitive module-internal
# imports, go.mod/go.sum and recovery-media/), OR is `.github/workflows/ci.yml`
# itself, OR is this classifier script or that list — each of which can change
# what the job runs without touching agent/ at all.
#
# `app=false` gates the "tooling-only" class: a PR that touches only CI
# plumbing (workflow YAML other than ci.yml, `.github/scripts/**` other than
# the explicit app inputs listed below, `scripts/release/**`,
# `scripts/security/**` other than check-agent-binary-signatures.sh, and
# `.github/release-provenance/**`) skips the whole app suite (typecheck,
# test-api, test-web, builds, integration, ...). `app` starts false and only
# flips true when a non-docs path falls OUTSIDE that allowlist, so a
# docs-only PR (code=false) also reports app=false — harmless, since
# code=false already skips everything the app gate would. The explicit
# exceptions carve out files the allowlisted directories contain that a
# HEAVY job (not lint/check-migrations/security-audit) actually consumes:
# ci.yml itself; this classifier; prepare-ci-apt-sources.mjs (used by
# guided-setup-smoke); tauri-apt.sh (used by rust-check);
# check-agent-binary-signatures.sh (used
# by build-agent); verify-release-images.sh (copied and run by
# scripts/smoke-guided-setup.sh inside guided-setup-smoke — an INDIRECT
# consumer, so grep the scripts heavy jobs call, not just ci.yml);
# mobile-native-ci.test.mjs (listed in mobile-native-changes' paths-filter to
# trigger the native iOS build); qemu-gate-paths.txt (its drift test lives in
# agent/cmd/breeze-backup and runs in test-agent, which is app-gated). `.github/actions/**` is deliberately NOT
# allowlisted. Adding a file under an allowlisted directory that a heavy job
# runs? Add its carve-out here AND to the pinned list in the test.
#
# Area outputs (`api`, `web`, `portal`, `addins`, `m365`, `rust`) gate the
# heavy jobs that exercise exactly one application area (test-api, test-web,
# the add-in and M365 suites, rust-check, ...; integration-test has its own
# `integration` output, below).
# A wrong area gate SILENTLY skips a whole area's tests, so they fail OPEN:
#   - shared/global inputs (packages/**, the root manifests and lockfile,
#     patches/**, root tsconfig*, ci.yml, .github/scripts/**, docker/**,
#     root docker-compose* / Dockerfile*, scripts/**, ee/**) set EVERY area,
#     except that packages/shared/** only sets `rust` for files the Rust
#     sources read (see the case below);
#   - a code path that matches no area rule (e2e-tests/**, a new
#     top-level dir or app, ...) sets EVERY area;
#   - an area whose tests READ another area's files is also set when those
#     files change (see the cross-area block below). test-api carries the
#     repo-wide contract suites (Dockerfile/manifest enumeration over apps/*,
#     exchangeRateBoundary over apps/web/src + apps/portal/src, tierConfig
#     parity, the viewer input schema), so web/portal/viewer and every app's
#     Dockerfile/package.json also set `api`. test-web carries a contract
#     test that reads apps/api/src/services/accounting/types.ts directly
#     (accountingProviders.test.ts, since the web cannot import API code), so
#     that one file also sets `web`; so does apps/api/src/services/monitors/**
#     (unconvertibleReasonCoverage.test.ts reads its conversion reason codes).
#     `ci-area-gating.test.mjs` scans
#     the sources for such references and fails when one has no rule here.
# Docs paths set no area. apps/mobile/** sets none either: mobile is gated by
# its own `mobile-native-changes` filter and test-mobile rides `app`.
#
# `topology_browser` gates the one job that builds the production web bundle
# and drives it in a real Chromium (`topology-browser-gate` in ci.yml, #6117).
# It is deliberately narrow: only the topology UI, the build/CSP configuration
# that governs how the layout module worker is emitted and allowed to run, the
# shared topology contracts the bundle validates against, the specs/fixtures
# themselves, and this workflow. It is matched only inside the non-docs branch,
# so `topology_browser=true` always implies `code=true` — the gate builds and
# boots the web app, which is meaningless on a PR that skips the code jobs.
# Every path it matches also falls outside the tooling allowlist, so it implies
# `app=true` as well.
#
# `integration` (#5936) gates the 16-shard real-Postgres
# `integration-test` job. It is path-gated ONLY when the caller passes
# `--pull-request` — ci.yml does that on the `pull_request` branch and nowhere
# else, so the merge queue (the real gate) and every other event run the full
# suite for any code change. Without the flag it is simply `code`. With the flag
# it fails OPEN: it is false only for the paths the suite provably cannot read —
# agent/**, the web/portal/viewer/helper/mobile apps (less the web fixtures the
# suite reads, named before the exclusion), the four Office add-ins,
# the three M365 executors, and the root Cargo.* / rust-toolchain* manifests —
# and true for everything else (apps/api/** incl. migrations and scripts,
# packages/**, ee/**, root manifests/lockfile/patches/tsconfig, docker*,
# .github/**, and any path no rule names). `ci-area-gating.test.mjs` re-derives
# that exclusion list from the suite's configs, imports/reads and the job's
# steps, and fails if anything the suite reaches lands in it. Like
# topology_browser it is matched only on a non-docs path, so it implies code.
#
# Fail-closed: an empty file list is `code=true docs=true agent=true
# app=true topology_browser=true agent_code=true integration=true` and every area true. Deciding "nothing
# changed" from no evidence is how a broken listing would green a PR (or
# silently skip a job that should have run).
set -euo pipefail

gate_integration=false
for arg in "$@"; do
  case "${arg}" in
    --pull-request) gate_integration=true ;;
    *) echo "classify-pr-paths: unknown argument '${arg}'" >&2; exit 2 ;;
  esac
done

# The QEMU job's dependency set, pinned beside this script (see that file's
# header). Missing or empty means we cannot tell what the job depends on, so
# every agent/ change runs it (fail closed).
# ci-area-gating.test.mjs starts this script thousands of times: no subshells here.
QEMU_GATE_FILE="${BASH_SOURCE[0]%/*}/qemu-gate-paths.txt"
qemu_gate_entries=()
if [[ -r "${QEMU_GATE_FILE}" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [[ -n "${line}" ]] && qemu_gate_entries+=("${line}")
  done < "${QEMU_GATE_FILE}"
fi
if [[ ${#qemu_gate_entries[@]} -eq 0 ]]; then
  echo "classify-pr-paths: qemu-gate-paths.txt missing or empty beside the classifier; every agent/ change will run the QEMU job (fail-closed)" >&2
fi
# qemu_gate_hit PATH — true when PATH is one of the pinned files or lies under
# one of the pinned directories. A pinned directory ends with '/', so
# 'agent/internal/backup/' cannot match 'agent/internal/backup2/x.go'.
qemu_gate_hit() {
  local p="$1" e
  [[ ${#qemu_gate_entries[@]} -eq 0 ]] && return 0
  for e in "${qemu_gate_entries[@]}"; do
    if [[ "${e}" == */ ]]; then
      [[ "${p}" == "${e}"* ]] && return 0
    else
      [[ "${p}" == "${e}" ]] && return 0
    fi
  done
  return 1
}

# Protected integration floor, independent of the PR exclusion rules.
INTEGRATION_FLOOR_FILE="${BASH_SOURCE[0]%/*}/integration-floor-paths.txt"
floor_entries=()
if [[ -r "${INTEGRATION_FLOOR_FILE}" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [[ -n "${line}" ]] && floor_entries+=("${line}")
  done < "${INTEGRATION_FLOOR_FILE}"
fi
if [[ ${#floor_entries[@]} -eq 0 ]]; then
  echo "classify-pr-paths: integration-floor-paths.txt missing or empty beside the classifier; integration runs for every code change (fail-closed)" >&2
fi
# floor_hit PATH — true when PATH is one of the pinned files or lies under
# one of the pinned directories. A pinned directory ends with '/', so
# 'apps/api/src/db/' cannot match 'apps/api/src/db-extra/x.ts'.
floor_hit() {
  local p="$1" e
  [[ ${#floor_entries[@]} -eq 0 ]] && return 0
  for e in "${floor_entries[@]}"; do
    if [[ "${e}" == */ ]]; then
      [[ "${p}" == "${e}"* ]] && return 0
    else
      [[ "${p}" == "${e}" ]] && return 0
    fi
  done
  return 1
}

# Docs-only changes can affect tests which read documentation by path.
READER_MAP_FILE="${BASH_SOURCE[0]%/*}/path-reader-map.txt"
reader_files=()
reader_patterns=()
reader_hits=()
readers_unknown=false
if [[ -r "${READER_MAP_FILE}" ]]; then
  while read -r reader pattern || [[ -n "${reader}" ]]; do
    line="${reader} ${pattern}"
    [[ "${line}" == *"#"* ]] && read -r reader pattern <<< "${line%%#*}"
    [[ -z "${reader}" ]] && continue
    reader_files+=("${reader}")
    reader_patterns+=("${pattern}")
  done < "${READER_MAP_FILE}"
fi
if [[ ${#reader_files[@]} -eq 0 ]]; then
  echo "classify-pr-paths: path-reader-map.txt missing or empty beside the classifier; path_readers=true with no reader list (fail-closed: the runner runs every mapped test)" >&2
  readers_unknown=true
fi

code=false
docs=false
agent=false
app=false
api=false
web=false
portal=false
addins=false
m365=false
rust=false
topology_browser=false
agent_code=false
integration=false
seen=false
all_areas_except_rust() {
  api=true; web=true; portal=true; addins=true; m365=true
}
all_areas() {
  all_areas_except_rust; rust=true
}
while IFS= read -r path; do
  [[ -z "${path}" ]] && continue
  seen=true
  for ((i=0; i<${#reader_files[@]}; i++)); do
    # Deliberately unquoted: these are Bash globs, including slash-matching *.
    if [[ "${path}" == ${reader_patterns[$i]} ]]; then
      reader_hits+=("${reader_files[$i]}")
    fi
  done
  case "${path}" in
    apps/docs/package.json) docs=true; code=true ;;
    docs/*|apps/docs/*|*.md|*.mdx) docs=true; continue ;;
    *) code=true ;;
  esac
  # Area (first match wins). In a case pattern `*` also matches '/', so the
  # root-only globals below are anchored by their leading literal.
  case "${path}" in
    # rust-check runs cargo and no JS build, so packages/shared reaches it only
    # through the files the Rust sources embed or read in tests (ci-area-gating
    # re-derives this list from them). test-viewer, which does use its TypeScript,
    # is not area-gated. This applies in the merge queue too: both events classify.
    packages/shared/src/fixtures/prompt-catalog/*|\
    packages/shared/src/fixtures/prompt-host/*|\
    packages/shared/src/promptCatalog/catalog/*|\
    packages/shared/src/promptHost/kinds.ts) all_areas; agent_code=true ;;
    packages/shared/*) all_areas_except_rust; agent_code=true ;;
    packages/*) all_areas; agent_code=true ;;
    package.json|pnpm-lock.yaml|pnpm-workspace.yaml|.npmrc|.node-version|.nvmrc|patches/*|tsconfig*.json) all_areas ;;
    .github/workflows/ci.yml|.github/scripts/*|docker/*|docker-compose*|Dockerfile*|scripts/*|ee/*) all_areas; agent_code=true ;;
    apps/api/*) api=true ;;
    apps/web/*) web=true ;;
    apps/portal/*) portal=true ;;
    apps/excel-addin/*|apps/word-addin/*|apps/powerpoint-addin/*|apps/outlook-addin/*) addins=true ;;
    apps/m365-graph-read-executor/*|apps/m365-graph-actions-executor/*|apps/m365-communications-executor/*) m365=true ;;
    apps/viewer/*|apps/helper/*|Cargo.*|rust-toolchain*) rust=true ;;
    apps/mobile/*|apps/docs/*) : ;;
    # agent/** is the agent area AND sets api: ~30 test-api contract suites read
    # agent sources/fixtures by path (backupAgentContract, schemas.commandResult,
    # agentWs.rejectionFrame, cisBenchmarkSafeguards, yaraRuleSets, releaseTrustChain,
    # aiAgentDiagnosisPrompt reads the whole agent/ tree, ...). The cross-area scan
    # in ci-area-gating.test.mjs (which walks agent/**/*.go too) proves the other
    # five areas read nothing under agent/.
    # The Go files the helper's Rust tests read (envelope.rs -> message.go,
    # chat.rs -> chat.go, client.rs -> helperlog.go) and its vitest identity-pin test (installIdentityPin.test.ts
    # -> install_windows.go, broker.go); ci-area-gating re-derives this list. They also set rust.
    agent/internal/ipc/chat.go|agent/internal/ipc/message.go|agent/internal/ipc/helperlog.go|\
    agent/internal/helper/install_windows.go|agent/internal/sessionbroker/broker.go) api=true; agent_code=true; rust=true ;;
    agent/*) api=true; agent_code=true ;;
    *) all_areas; agent_code=true ;;
  esac
  # Cross-area reads: the READING area must also run when these change.
  case "${path}" in
    apps/*/Dockerfile*|apps/*/package.json) api=true ;;
  esac
  case "${path}" in
    apps/web/*|apps/portal/*|apps/viewer/src/*) api=true ;;
    apps/api/src/routes/portal/*) portal=true ;;
    apps/api/src/services/accounting/types.ts) web=true ;;
    # unconvertibleReasonCoverage.test.ts reads every `unconvertible:<code>`
    # the conversion services can return, so a new API reason is caught on
    # the PR that adds it, not on some later web PR.
    apps/api/src/services/monitors/*) web=true ;;
    # executionRefusedFields.test.ts reads filterEngine.ts to catch drift in its refused-field list.
    apps/api/src/services/filterEngine.ts) web=true ;;
    # filters/filterFields.apiParity.test.ts reads the API field catalog to keep the web copy in step.
    apps/api/src/services/filterFieldCatalog.ts) web=true ;;
    # auditFormat.test.ts reads the server's activity labels, so a new one gets its name in the web app.
    apps/api/src/services/deviceEventFeed.ts) web=true ;;
    # queuedActionName.test.tsx reads which commands can wait, so a new one gets its name in the web app.
    apps/api/src/services/commandOfflinePolicy.ts) web=true ;;
    # orgMergeGroups.test.ts reads the merge registry, so a new table gets a group in the merge preview.
    apps/api/src/services/orgMergeRegistry.ts) web=true ;;
    # security/antivirusProviders.apiParity.test.ts reads the API provider catalog to keep the web copy in step.
    apps/api/src/routes/security/schemas.ts) web=true ;;
    # lib/passwordRule.test.ts compares the password rule of the web forms with the server's.
    apps/api/src/services/password.ts) web=true ;;
    # patches/patchSkipReasonCoverage.test.ts reads the codes a skipped patch job result can carry, so a new one gets a sentence.
    apps/api/src/jobs/patchJobExecutor.ts|\
    apps/api/src/jobs/patchSchedulerWorker.ts|\
    apps/api/src/routes/admin/abuse.ts|\
    apps/api/src/routes/devices/commands.ts|\
    apps/api/src/services/commandAuthorizationSubject.ts|\
    apps/api/src/services/commandCancelPropagation.ts|\
    apps/api/src/services/commandClaimEligibility.ts|\
    apps/api/src/services/commandIncarnation.ts|\
    apps/api/src/services/deviceDecommission.ts|\
    apps/api/src/services/deviceInstallBoundary/handlers/commands.ts|\
    apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts|\
    apps/api/src/services/deviceUninstallDrain.ts|\
    apps/api/src/services/dispatchDeviceCommand.ts|\
    apps/api/src/services/installPatchesRevalidation.ts|\
    apps/api/src/services/patchDecisionLeftOut.ts|\
    apps/api/src/services/patchJobFinalizer.ts|\
    apps/api/src/services/patchOutcomes/installPayload.ts|\
    apps/api/src/services/patchRestartHold.ts|\
    apps/api/src/services/scriptCommandRevalidation.ts|\
    apps/api/src/services/tenantOffboarding.ts|\
    apps/api/src/services/unassignedPool/deliveryEligibility.ts|\
    apps/api/src/services/updateRingQueuedWork.ts) web=true ;;
    # security/threats/findingLabels.test.ts compares the names of the threat list with the EDR provider keys and
    # the stored threat statuses, so a new one gets its word in the web app.
    apps/api/src/services/edrProviders/providerKeys.ts|\
    apps/api/src/db/schema/security.ts) web=true ;;
    # organizations/record/orgMemberRefusals.test.ts reads the refusal texts these files answer with.
    apps/api/src/routes/orgUsers.ts|\
    apps/api/src/routes/users.ts|\
    apps/api/src/routes/userMembers/invite.ts|\
    apps/api/src/routes/userMembers/manage.ts|\
    apps/api/src/routes/userMembers/shared.ts|\
    apps/api/src/services/membershipOutsideScope.ts|\
    apps/api/src/services/organizationMembershipDelegation.ts|\
    apps/api/src/services/roleAssignment.ts|\
    apps/api/src/services/userDirectory.ts|\
    apps/api/src/middleware/fullPartnerMembership.ts|\
    apps/api/src/middleware/auth.ts) web=true ;;
  esac
  case "${path}" in
    .github/workflows/ci.yml|.github/scripts/classify-pr-paths.sh|.github/scripts/qemu-gate-paths.txt) agent=true ;;
    agent/*) qemu_gate_hit "${path}" && agent=true ;;
  esac
  # Go readers: wire/limits_test.go, wire/critical_result_limits_test.go,
  # websocket/server_error_frame_test.go, macosuninstall/script_test.go and
  # tools/agentsim/sim/budget_contract_test.go.
  # Kept separate from the app-area cases: uninstall.sh must still set both web
  # and api as well as the agent area.
  case "${path}" in
    apps/api/src/routes/agents/schemas.ts|\
    apps/api/src/services/agentCommandResultValidation.ts|\
    apps/api/src/routes/agentWs.ts|\
    apps/web/public/scripts/uninstall.sh|\
    apps/api/src/__tests__/integration/agentHotPathQueryBudget.integration.test.ts) agent_code=true ;;
  esac
  case "${path}" in
    .github/workflows/ci.yml) app=true ;;
    .github/workflows/*.yml) : ;;
    .github/scripts/classify-pr-paths.sh) app=true ;;
    .github/scripts/prepare-ci-apt-sources.mjs) app=true ;;
    .github/scripts/tauri-apt.sh) app=true ;;
    .github/scripts/mobile-native-ci.test.mjs) app=true ;;
    .github/scripts/qemu-gate-paths.txt) app=true ;;
    # Imported by apps/api/vitest.integration.config.ts to shard integration-test,
    # and its types are checked by typecheck through that config (W07a).
    .github/scripts/shard-partition.mjs) app=true ;;
    .github/scripts/shard-partition.d.mts) app=true ;;
    .github/scripts/prepare-integration.sh) app=true ;;
    .github/scripts/run-integration-pair.py) app=true ;;
    .github/scripts/*) : ;;
    scripts/security/check-agent-binary-signatures.sh) app=true ;;
    scripts/security/*) : ;;
    scripts/release/verify-release-images.sh) app=true ;;
    scripts/release/*) : ;;
    .github/release-provenance/*) : ;;
    *) app=true ;;
  esac
  # Topology production-browser gate (#6117): the topology UI, the web
  # build/CSP config that governs the layout module worker, the shared topology
  # contracts, the Discovery page and the site-key gate the Discovery entry point
  # mounts behind (#14634), the Chromium specs/fixtures and this workflow. Reached only on a
  # non-docs path (the docs branch above `continue`s), so it implies code=true.
  case "${path}" in
    apps/web/src/components/topology/*|\
    apps/web/src/components/discovery/DiscoveryPage.tsx|\
    apps/web/src/components/discovery/discoveryHash.ts|\
    apps/web/src/hooks/useSiteFromHash.ts|\
    apps/web/src/components/shared/SiteScopeChip.tsx|\
    apps/web/src/pages/discovery/*|\
    apps/web/src/middleware.*|\
    apps/web/astro.config.*|\
    apps/web/vite.config.*|\
    apps/web/package.json|\
    pnpm-lock.yaml|\
    packages/shared/src/validators/topology*|\
    packages/shared/src/types/topology*|\
    e2e-tests/playwright.topology-worker.config.ts|\
    e2e-tests/tests/topology-*.spec.ts|\
    e2e-tests/helpers/topology*|\
    e2e-tests/pages/TopologyPage.ts|\
    .github/workflows/ci.yml) topology_browser=true ;;
  esac
  # Integration-test gate (#5936). Ungated unless --pull-request; then only the
  # paths the real-Postgres suite provably cannot read are false (fail open).
  if [[ "${gate_integration}" != "true" ]]; then
    integration=true
  else
    case "${path}" in
      apps/*/package.json|packages/*/package.json|ee/*/package.json|package.json|pnpm-workspace.yaml|pnpm-lock.yaml|.npmrc|*/.npmrc|.nvmrc|*/.nvmrc|.node-version|*/.node-version|patches/*) integration=true ;;
      # #12956 W02: the Wisp trust integration tests compare live route bodies with these committed web fixtures.
      apps/web/src/lib/__fixtures__/wispTrust/*) integration=true ;;
      # #13096 W06: storageRunway.integration.test.ts compares a real storage runway read with this committed web fixture.
      apps/web/src/components/analytics/__fixtures__/storageRunwayResponse.json) integration=true ;;
      agent/*|\
      apps/web/*|apps/portal/*|apps/viewer/*|apps/helper/*|apps/mobile/*|\
      apps/excel-addin/*|apps/word-addin/*|apps/powerpoint-addin/*|apps/outlook-addin/*|\
      apps/m365-graph-read-executor/*|apps/m365-graph-actions-executor/*|apps/m365-communications-executor/*|\
      Cargo.*|rust-toolchain*) : ;;
      *) integration=true ;;
    esac
    floor_hit "${path}" && integration=true
  fi
done

# Indexed arrays plus sort -u keep set semantics on macOS Bash 3.2 too.
path_readers=false
reader_tests=
if [[ "${readers_unknown}" == "true" ]]; then
  path_readers=true
elif [[ ${#reader_hits[@]} -gt 0 ]]; then
  path_readers=true
  reader_tests=$(printf '%s\n' "${reader_hits[@]}" | LC_ALL=C sort -u | paste -sd ' ' -)
fi

if [[ "${seen}" != "true" ]]; then
  echo "classify-pr-paths: no changed files listed; treating as a code+docs+agent+app+topology_browser+integration change in every area (fail-closed)" >&2
  code=true
  docs=true
  agent=true
  app=true
  all_areas
  topology_browser=true
  agent_code=true
  integration=true
  path_readers=true
  reader_tests=
fi

echo "code=${code}"
echo "docs=${docs}"
echo "agent=${agent}"
echo "app=${app}"
echo "api=${api}"
echo "web=${web}"
echo "portal=${portal}"
echo "addins=${addins}"
echo "m365=${m365}"
echo "rust=${rust}"
echo "topology_browser=${topology_browser}"
echo "agent_code=${agent_code}"
echo "integration=${integration}"
echo "path_readers=${path_readers}"
echo "reader_tests=${reader_tests}"
