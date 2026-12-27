# Handoff: wave F4c (#14892), the backup jobs list on the shared filter bar

- PR: #15319, https://github.com/LanternOps/breeze/pull/15319, base `main`, head `feature/14884-shared-ui-parts/wave-14892` at `9f60277ffb` (round 2; round 1 ended at `a6316d3a58`).
- Premise: held. The list drew its own search and selects; the tickets page mounts `FilterBar` (through `TicketFilterBar`).

## Release note

- The backup jobs list has the same filter bar as the other lists: filter by one or several statuses and by configuration, combine them, and share the filtered list as a link. Links from before keep working.

## Before and after

| | Before | After |
|---|---|---|
| Fields | status (one), configuration (one) in selects; search | status (one or several), configuration (one per condition), search, Advanced with AND / OR |
| Quick filters | none | Failed, Partial, Running; no counts |
| Chips | none | one per condition, e.g. "Status is Failed", "Config is Nightly" |
| Address | `class=`, `config=`, `q=`, `job=` | `filters=`, `q=`, `job=`; the old keys are read and rewritten |
| Empty | one sentence | "no jobs" and "none match" (with Clear) are two states |

`config=<name>` selects every job whose configuration has exactly that name. The name is the value, so old links keep their rows.

## Link forms and their tests

All in `apps/web/src/components/backup/`. F = `backupJobFilter.test.ts`, L = `BackupJobList.filter.test.tsx`, D = `BackupDashboard.test.tsx`.

| Form | Test |
|---|---|
| `class=<status>`, all eight, bare or behind `overview&` | F, L, D |
| `config=<name>`, with a comma, `--` | F, L (plain name), D (plain name) |
| `class` + `config`, with `q`, `job`, `sort` | F, L |
| `job=<id>`, bare and behind `overview&` | F, L, D |
| `job=<id>` that is not in the list | L, `BackupJobList.test.tsx` |
| `job` over an open list: A then B, A then A; Back | F, L |
| `filters=…`, with `job` | L, D |
| `class=<unknown>`, `class=a,b`, damaged `filters` | F, L, D (`class=<unknown>`) |
| `class` / `config` without a value | F |
| from another tab; plain `/backup`; `#overview` | D |
| `#profiles` | D ("opens the profiles …"), `BackupDashboard.allOrganizations.test.tsx` |

Finding 2 of the page review (a link opens the Overview without the list) was mostly fixed on `main` already; each form now has a test.

## Review

In-session reviewer subagent, one round: one important and three minor findings, all fixed, each with a test that was red first. The list is in the PR comment.

## Checks

| Check | Result |
|---|---|
| web `src/components/backup` | 56 files, 1549 passed |
| web `src/components/shared` | 98 files, 1455 passed |
| web `src/lib/__tests__ src/locales src/lib/i18n` + `pageFilterFieldLabels` | 107 files, 1944 passed, 1 todo |
| api `vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 58 passed, 0 failed, 0 skipped (includes eslint and typecheck of `apps/web`) |

Seen red: 20 of the list tests against the old list (no bar, no held state, filter lost on a job link, stale answer shown, question left open, late details failure, Retry on a 400); the organization switch test against the old dashboard; the tests for the four review findings.

Not seen red: `backupJobFilter.test.ts` was written after `backupJobFilter.ts`, and the link tests in D pass on the old dashboard file too, so those are regression tests.

Refused calls: none.

## Not verified

- (Round 1; see Round 2 for what was tried since.) Nothing was seen in a real browser: the bar's look on a narrow screen, the drawer over the bar, and Back with the real router.
- No Playwright spec was run; none uses the removed controls.
- Whole web suite, whole API unit suite and integration suites: left to CI. CI results were not awaited.
- `apps/api` was not type checked here; nothing in it changed.

## Decisions for the owner

1. **Organization in the configuration choice.** Not added: the job list is only shown for one organization, so there is no place where two organizations' configurations meet. If the list is ever shown for all organizations, the API must send the organization with each job first.
2. **`apps/api/src/data/docsIndex.json`** was not regenerated, although one line of `backup/monitoring.mdx` changed (it named a date range filter that does not exist). The brief says to leave `apps/api` alone. The next docs change will carry it, or run `pnpm exec tsx scripts/build-docs-index.ts`.
3. A Stop question now closes by itself when its job ends or leaves the filtered list while the question is open.

## For the next wave

- A link to one record over an open list needs the list's keys put back before the list reads the hash, and a mark on the history entry so that Back is not taken for a new link. Do not use the capture phase for it: Chromium ignores it on `window`. Mount a `useHashState` reader before the list instead; see `KeepListOnJobLink` in `BackupJobList.tsx`.
- Three other places still add a capture listener for `hashchange`: `DeviceListView.tsx`, `VendorUpdatesView.tsx` and `PatchComplianceDeviceList.tsx`. They were not checked or changed here.
- `useListSetChange` closes a question when the address changes, not when a poll moves a row out of the list. Here the question is drawn in the list's toolbar and reads the list's own state (`StopQuestion`).
- A static list needs its own `supports` for fields and operators; `backupJobFilterSupports` is a small example.
- A new `*FilterFields(t)` factory must be listed in `pageFilterFieldLabels.test.tsx`.

# Round 2

Every point held in the code. L = `BackupJobList.filter.test.tsx`, F = `backupJobFilter.test.ts`. `origin/main` had not moved, so there was no merge.

| Point | What changed | Test | Red first |
|---|---|---|---|
| 1. Endless detail requests | Only the newest request ends the wait. A failure is also ignored when an earlier request already brought the details | L "ask twice, not without end …" (button, links), "keep what the first request brought …" | yes |
| 2. Job link loses the filter in Chrome and Edge | `KeepListOnJobLink`, mounted before the list, puts the filter back inside the one listener that all `useHashState` readers share: no second render, no new event. The list draws the Stop question and hands it its own state | L "a job link keeps the list whatever the order of the hash listeners" (as added, last first) | yes, both orders |
| 3. `in` without a list | `matchesBackupJob` never throws; the link holds the list | L "… in … holds the list" (no value, 7, true, {}, text; both fields), F "a condition with a value that is none" | yes, for no value, null, 7 and true. `{}` and a text were red in F only |
| 4. Server's reason | the body goes to `loadErrorFromStatus` | L "400 / 500 says the reason of the server" | yes |
| 5. Time-out text | shown as a plain failed read with Retry | L "a time limit of the database …" | yes |
| 6. No jobs at all | says that there are no jobs, also with a filter or search | L "says that there are no jobs also when a link brings …" | yes |
| 7. Failed read while held; both failures | the error is shown above the held state; list and details each have their line | L "403 / 500 is shown while …", "shows both when …" (either first) | yes |
| 8. "Any of" after a switch | one group that is left is the filter itself | F "drops an "any of" …, and keeps one of statuses in its simple form" | yes |

Same pattern elsewhere on the page (point 1): the other effect that sends a request, the second read for a linked job that is missing, remembers which job it asked for, so it asks once per job. The poll follows the rows. Nothing to change.

## Corrected and added tests

These passed on the old code, so each was checked by taking the behaviour out: it then failed.

- The question goes away when the list changes: the new filter still shows the job.
- A ticked job that left the list: goes from queued to running under "queued".
- The configuration editor starts empty.
- An older list read that fails after a newer one succeeded shows nothing.
- Details that fail after the panel was closed show nothing.
- The assertion on a test id that no code has is gone.

## Results

| Check | Result |
|---|---|
| web `src/components/backup`, on the final code | 56 files, 1606 passed |
| web `src/components/shared` | 98 files, 1455 passed |
| web `src/lib/__tests__ src/locales src/lib/i18n` + `pageFilterFieldLabels` | 107 files, 1944 passed, 1 todo |
| api `vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, complete, on the final code | 58 passed, 0 failed, 0 skipped |

The first `pre-pr` of this round failed on the web typecheck (a type imported from the wrong file), and that commit (`7229e8e15d`) had been pushed. `9f60277ffb` fixes it. The shared, lib and contract suites ran before that commit, which changes types only.

In Chromium (the list component alone, made-up answers, no styles), old and new code side by side:

- Job link over a filtered list: the old code showed all three jobs without a chip; the new one keeps the one job and its chip.
- `in` without a list: the old code threw and the page went blank; the new one holds the list.
- Stop on the visible job opens the question, another filter closes it, and Back brings the earlier filter back (new code).

## Not verified in round 2

- The whole page in a browser with the API, Astro's router and styles; Firefox and Safari; the narrow layout, and how the error looks above the held state.
- No Playwright spec was run. The whole web, API unit and integration suites are left to CI, which was still running at the time of writing.

## Choices made

- A 403 keeps the translated sentence about access; the server's own text is not shown for it. Tickets and Alerts do the same through `LoadErrorState`.
- An error about details now stays until the next good read of the list or the next press on a job. Before, the start of every poll cleared it.
