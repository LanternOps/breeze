# Handoff: record pages cleanup, round 2

PR: #15094, https://github.com/LanternOps/breeze/pull/15094 (branch `fix/record-pages-cleanup`, last commit `732abeedbd`). Open, not merged. The first round is in `handoff/cloud-14884-record-cleanup`.

## The points

1. **Organization, check of the reports: done.** An id that is none (`isOrgIdForHash`) is not found, and the reports are not asked. Retry only when `failure.retryable`. Otherwise the way to the list stands under the error, so that the page is no dead end.
2. **Archive dialog: done.** The title of the result takes focus, and the comment says only what is known. From that title Shift+Tab would have left the dialog, so the shared `Dialog` now keeps it inside when focus is before the first control. This touches every dialog.
3. **Organizations board: done** with `useFocusAfterAction`, for Archive. Cancel still gives focus back to the row's menu button.
4. **One first-level heading: done** in `RecordState`, for all five pages, while loading, refused, failed and not found. No page had to be left out. It is for screen readers only and names the kind of record ("Site"). The organization page's own heading and its bookkeeping are gone. A card in place of "not found" says with `hasHeading` that it brings its own; only the inactive organization's card does. `StateRegion` passes the heading over when it places focus, and `useFocusAfterAction` goes on from it to the heading that replaces it.
5. **Comments: done** in `featuresStore.ts` and `loadError.ts`.
6. **Policy and site tests: done.** They press Retry and see the second read and the record.

The scope line is left as it is (your decision 2).

## What a person sees differently

- An address without a real organization id says "not found" with the way to the list.
- A check of the reports that would fail again shows the way to the list, and no Retry.
- Keyboard: focus on the result's title after an archive; on the page heading after Close on the organizations board.
- Screen readers: one main heading on every record page in every state.

## Release note

- Organizations: after you archive an organization, pressing Enter again no longer closes the result before you have read it.
- Organizations list: after you archive an organization, keyboard focus goes to the page heading.
- Record pages (organization, site, device, flow, configuration policy): each has one main heading for screen readers, also while it loads or cannot be shown. This replaces the organization-only line of the first round.
- Dialogs: Shift+Tab stays in the dialog when focus is on text before the first control.

## Checks, on `732abeedbd`

| Check | Result |
|---|---|
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `src/stores` | 160 files, 2937 passed, 1 todo |
| `organizations` (with the board), `flows`, `sites`, policy page | 109 files, 1591 passed |
| `components/shared`, device page, archive and merge dialogs | 142 files, 1404 passed |
| `eslint src` in `apps/web` | clean |
| `pnpm pre-pr`, complete | 57 passed, 0 failed, web typecheck included |
| Chromium, 5 pages, loading / 403 / 404 / 500, 375 and 1280 px, before and after | one first-level heading in all 40; no other element moved or changed size or color |

Seen red first, points 1 to 4: 27 tests failed for the missing behavior. By changing the code for a moment: the heading passed over by `StateRegion`, the way on from the stand-in heading, and Retry on a refused policy and site (4 tests failed).

Existing assertions changed: `RecordPage` tests that expected no first-level heading without a record now expect the kind of record. In the organization tests of the first round, a 404 of the reports check no longer offers Retry, and the archive result's focus is on its title.

## Review

In-session reviewer subagent, on `9b39e9dd47` only: no important finding, 3 nits. The missing tests were added. Two older cases in the shared `Dialog` were left, see below. The strix review was requested by comment after the last push; I did not read any answer.

## Refused calls

None.

## Not verified

- A real API, a real screen reader, browsers other than Chromium.
- The new focus steps (title of the result, board, Shift+Tab) in a browser: unit tests only.
- API contract tests were not run again: the PR changes no API file.
- The whole unit suites, integration, RLS and E2E: left to CI. CI results were not looked at.
- One commit reached `main` during the last checks (`85375faa79`, two files of the remote desktop viewer). It is not merged into the branch, so that what was checked is what was pushed.

## Decisions for the owner

1. Merge on the organizations board: when a merge ends, its row goes in the same way, so Close probably loses focus as Archive did. Not tested and not changed, because the brief names Archive. Same one-line fix?
2. Shared `Dialog`, both older than this PR: with focus on a checked radio that is not the first of its group, Shift+Tab probably leaves the dialog (inferred from the code); and a dialog without any enabled control does not hold Tab. A follow-up?
