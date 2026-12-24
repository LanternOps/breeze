# Handoff: patch, software, policy and script pages say when something could not be read

- PR: #15225, https://github.com/LanternOps/breeze/pull/15225
- Branch: `fix/failed-reads-patches-policies-scripts`, tip `8e7444726a`

## Findings

| Page | Finding | State |
|---|---|---|
| `/patches` | F2, F6, F12 | Done |
| `/patches` | F16 | Done, except one case: see "Not done" 1 |
| `/software` | F3, F19, F28 | Done |
| `/software-inventory` | F5, F21 | Done |
| `/patches`, `/software`, `/software-inventory` | SF4 rest | Done |
| `/audit-baselines` | F5, F8 | Done; also the load errors of the dashboard and the list themselves |
| `/configuration-policies` | F7, F9, F10 | Done |
| `/configuration-policies/[id]` | F16, F21, F22 | Done |
| `/flows`, `/flows/[id]/edit`, `/flows/runs/[runId]`, `/scripts`, `/scripts/[id]` (page and provenance panel), `/scripts/[id]/executions`, `/ai-script-proposals/[proposalId]` | SF3 rest | Done |
| `/ai-script-proposals/[proposalId]` | F3 | Done |
| `/flows/runs/[runId]` | F8 | Done |

### Not done, and why

1. Held versions (`/patches` F16): a 403 still reads as a fault with Retry. `apps/web/src/lib/api/heldVersions.ts` throws an error without the status, and that file is outside the folders of this brief. The tab already treats a refusal correctly once the helper passes the status on.
2. The flow pages still say "Flow not found" when the server's feature settings could not be read. `FlowDetailPage` tells the two apart; the list, editor and run page do not. Not in the lines of the brief.
3. The Active and Inactive cards of `/configuration-policies` still show a dash when their count could not be read. Not in the lines of the brief.
4. The compliance view of `/patches` without the device list preview, and the audit baseline record page, were not changed. Not in the lines of the brief.
5. A new update ring still starts with order 0 when the rings could not be read.

No premise turned out to be wrong.

## Review summary

Review run: in-session reviewer subagent. One round, eight findings.

- Fixed: the wake status panel stayed on its loading state when an action ended after the page was turned; the script runs page lost its filter and pager when the script could not be read; an ended session could show "nothing yet" on patches, rings and scripts; the audit baseline dashboard and list did not follow the rule themselves; the version manager could load without end when it has no package; missing tests; six translations.
- Not fixed: the held versions helper, see above. Still without a test: update rings that could not be read again (the notices on the rings tab and in the patch details), a refusal of such a read, and two ring reads that overlap.

## Checks

| Check | Result |
|---|---|
| `vitest run` on the six touched folders of `src/components` | 300 files, 4681 tests passed |
| `vitest run src/lib/i18n src/locales src/lib/__tests__` | 103 files, 1814 passed, 1 todo |
| `cd apps/api && npx vitest run contract` | 286 files, 9491 passed, 3 skipped |
| Web typecheck | exit 0 |
| eslint on the changed web files | exit 0 |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped |

### Seen red

New and changed tests were run against the pages of `main`:

- patches: 25 failed, 71 passed
- software, audit baselines, configuration policies: 61 failed, 555 passed
- flows, scripts: 56 failed, 217 passed. Some of these, in the script proposal tests, failed only as a result of the test before them.
- review fixes, against the branch before them: 12 failed, 118 passed. The tests for the notices on versions and patches that could not be read again passed there: they cover behaviour that was already in the branch.

## Refused calls

None. Every push and every GitHub write was accepted.

## Not verified

- No browser run; component tests only.
- The whole web suite and the whole API unit suite were left to CI. Integration suites were not run.
- The translations were not read by native speakers.
- CI results were not waited for.

## Decisions for the owner

1. May `lib/api/heldVersions.ts` be changed so that its error carries the status? It is a small change.
2. "Not found" offers a way back to the list and no Retry, as the shared part does. The brief can be read as asking for a Retry there too.
3. The refused record pages offer no Retry, as the brief says. `FlowDetailPage` still offers one.
4. The duplicate-text limits for `patches.json` went up by 2 (pt-BR) and 1 (it-IT), because "patch" and "patches" are the same words there.
5. The commit "the configuration policy pages say when…" also holds a first part of the flow pages, by mistake. The next commit completes it.
