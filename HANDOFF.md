# Handoff: plan for the report builder's real filters

- **Pull request:** #14994, https://github.com/LanternOps/breeze/pull/14994 (draft, base `main`, branch `spec/report-builder-real-filters`)
- **Kind:** documents only. No code, no new pull request, no merge.
- **Spec:** `docs/superpowers/specs/web-ui/2026-12-22-report-builder-real-filters-spec.md`, status "approved 2026-12-26"
- **Plan:** `docs/superpowers/plans/web-ui/2026-12-26-report-builder-real-filters.md`
- **Premise:** held. The spec was on the branch with D1 to D9 open.
- **main:** merged into the branch at `ae4f50eb71` (merge commit). It had not moved at the last push.

## Corrections to the spec

1. The software report and its data route already read `software_inventory` (#15011, after v0.133.0). D8 is done and has no wave.
2. The software report has size limits: refused above 300,000 rows, no PDF above 4,000. The spec said that no type has a limit.
3. `ReportRunOptions.rowLimit` exists. The preview must not use it: it reads the first rows before the filter and skips the ceiling.
4. The software report also reads `filters.siteIds`.
5. CSV and Excel files name the device groups now, so they will also name the filter. The spec said that a CSV does not.
6. `exportReport` already passes the device groups in every format.
7. The shared `FilterBar` exists. The builder mounts it, not `FilterBuilder`. It keeps a half-built row inside, so it needs one new optional signal.
8. The compliance row key is `isCompliant`, not "compliant".
9. The customer portal shows only its own fixed definitions, none of the five types, so nothing changes there.
10. The Preview button of the one-time report page also sends no organization.
11. A series keeps config keys that the builder does not know. Only the old builder keys are replaced by defaults.
12. "No `selection` can be stored before release 2" was too strong: a script can have stored the key already. The spec now says what happens then.
13. The assistant's config check moves from the last wave to release 1.
14. Field lists live in `packages/shared`, not in the registry entries; the evaluator lives in the API and only its table of cases is shared.
15. The fix for the Alert Summary template's severity, and the end of overwriting `legacyFilters`, are in wave W1.
16. About 40 line numbers moved and are updated. Findings are cited from `docs/testing/ui-coherence/dashboard-reports/` on main.

## Answers this brief asked for

- **Order:** release N applies `config.selection` and refuses to store it; release N+1 accepts it and the builder uses it. The section "Releases and compatibility" covers old page with new server, new page with old server, rollback, and stored reports with the old keys.
- **Waves:** release N: A1 to A6 (API and shared), W1 to W3 (web). Release N+1: A7 (API), W4 and W5 (web).
- **Side by side:** A1 with A3; A2, A6 and W1; A4 with A6; A4 or A5 with W1 or W2. The plan names the files where the others meet.
- **Migration, export, tenancy registration:** none in any wave. **Security review:** A4, A5, A7; a short one for A3.
- **Scope proof:** one row per wave in the plan.
- **Page review:** W1, W2, W3, W4 and W5 fix or partly fix the findings listed in the plan's table; the rest are marked "stays".

## Review

Review run: in-session reviewer subagent. One subagent read both documents against the code. 14 findings, all handled. The largest: the guard against an old server missed two paths; the parity test could not run as first described; one severity would have been lost between two waves. The summary is a comment on the pull request.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped. A first run was cut off by the time limit it was started with; this is the complete second run. No package changed, so there was no typecheck |
| `cd apps/api && npx vitest run contract` | 287 files; 9,511 tests passed, 3 skipped |
| `pnpm test:docs-automation` | 6 passed |
| `scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings |
| `git diff --check` | clean |
| Citations of the spec against main | all compared by script, the changed ones read by hand |
| Files that the plan cites | every one exists, or is named as new |

The contract run finished before the last two wording commits to the documents. `pre-pr` ran on the text of the last commit. CI had not finished when this was written.

**Seen red:** nothing. The change has no code, so there was no test to write first.

**Refused calls:** none. The title, the body and both comments were accepted at the first try.

## Not verified

- Nothing was run in a browser and no planned behaviour was tried out.
- "Postgres ignores an offset in a text compared with a column that has no zone" is inferred.
- Whether the shared filter controls treat a report field that has the name of a device field (`status`, `osType`) as the device field. W4 has a test for it.
- The whole API and web suites and the integration suites were not run; they are left to CI.

## Decisions for the owner

1. **OD-P1, the software report's ceiling of 300,000 rows with a filter.** A: refuse before the filter, as today. B: count after the filter, which needs reading in parts. Recommended and planned: A.
2. **Choices made without asking,** each easy to change in the plan: at most 50 conditions and 100 values per list in a report filter; no "between" for numbers, because the shared control draws dates for it; the filter's words are English in documents, like the rest of their text.
3. **An observation about the assistant:** its `generate` action only stores a run as `pending`. By a search in the code, nothing picks such a run up. The plan does not depend on it.

One private note for the orchestrator: look at `apps/api/src/services/aiToolsFleet.ts`.
