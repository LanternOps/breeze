# Handoff, round 2: device lists on the shared filter bar (#14887)

- **PR:** 15084, https://github.com/LanternOps/breeze/pull/15084, tip `eb75a6bd95`, open, not merged.
- Round 1, with the table of lists and the link forms, is in `HANDOFF.md` on `handoff/cloud-14887-device-bar`. This file holds what is new.

## Release note

On a phone, device list filters open from one Filters button.

## The ten points

Paths are under `apps/web/src/components/`. "List test" is `devices/list/DeviceListView.filterBar.test.tsx`, which uses the real `DeviceListView`.

| # | Now | Test |
|---|---|---|
| 1 | No edit in Advanced is applied until no condition without a value is left, at any depth. | List test: fill one, remove one, each flat and nested. Asserts no list request, no Export, no select all matching, Save as group disabled, URL unchanged |
| 2 | A draft goes when the filter or the organization changes under it, and does not come back. The same for an open chip editor and for rows not yet applied in Advanced. | List test, "a draft in the bar": unreadable, other readable, held, none, organization switch |
| 3 | A field with a choice without a value is not merged. A click that chooses a value on that field replaces it. | `shared/filter/filterGroup.test.ts`, and the list test |
| 4 | No count and no preview request in Advanced for a held filter. | List test |
| 5 | See the caller list below. | |
| 6 | The Vendor updates link listener runs in the capture phase. | `patches/VendorUpdatesView.test.tsx` |
| 7 | `supports` is in the dependencies of the `source` memo. | None of its own |
| 8 | Docs page and comment corrected; `docsIndex.json` regenerated with `scripts/build-docs-index.ts`. | `aiToolsDocs` suite |
| 9 | Advanced draws the group picker for a group field. | `devices/DeviceFilterToolbar.bar.test.tsx` |
| 10 | Left as it is: not a one-line change. | |

After the last merge, a fresh run of the docs index also adds a page that `main` brought in without regenerating. That is not in this PR.

## Every caller, and what it does with a held filter

"Held" here: readable, with a condition without a value ("blank"). On an unreadable link the bar has no filter, so the person's edit replaces the whole of it.

| Function | Caller | With a held filter |
|---|---|---|
| `completeOnly` | `AdvancedFilter`, on each edit of the rows | Not applied while any blank is left |
| `normalize` (`mergeChoices`) | `AdvancedFilter`, on the rows and on what is applied | Leaves a field with a blank choice alone |
| `normalize` | `FilterBar.add` (Add filter) | Same |
| `normalize` | `FilterBar.toggle` (quick filter) | Same |
| `normalize` | `FilterBar`, edit of a chip | Same; the other blanks stay |
| `withCondition`, on | `FilterBar.add` | Adds beside the blank. On the blank's own field `equals` or `in` replaces it: an edit of that field |
| `withCondition`, on | `toggleQuickFilter` | Same. A quick filter that requires a value on another field sets that field too |
| `withCondition`, on | `fieldLookup` (`fieldsToAdd`, `fieldForNew`) | Only asks what may be offered; applies nothing |
| `withCondition`, off | `toggleQuickFilter`: switching off, and other quick filters that give way | Blanks stay (new) |
| `withCondition`, off | `dropOrphans` | Blanks stay (new) |
| `setChosenValues` | `withCondition` | With values: replaces the choice on that field. Without: keeps blanks |
| `setChosenValues` | `mergeChoices` | Not called for a field with a blank |
| `toggleQuickFilter` | `FilterBar`, which quick filters to show | Applies nothing |
| `toggleQuickFilter` | `FilterBar.toggle` | As above |

Other ways to change the filter:

| Path | With a held filter |
|---|---|
| Removing a chip | Only that condition goes; other blanks go on holding |
| Clear, and removing the whole group in Advanced | Clears it: the person's edit |
| Applying a group, or Edit rule | Replaces it whole; a rule with a blank holds |
| Default group | Not applied over it |
| Save as group, Update group | Unavailable |
| `status=` and `state=` links on Patches | The held filter stays, also with a nested blank (new) |
| Organization switch on Patches | The next list holds |

## Seen red

- 19 tests before the first fixes, each because the hold was released, a draft survived, a count was asked for, or a link was adopted late.
- 2 tests for `status=` and `state=` links beside a held filter.
- 3 tests for the reviewer's findings.
- Two tests passed from the start, because the behaviour was right: the group picker, and a click on the same field. Both failed when the code was changed on purpose.

The second nested case of the `status=`/`state=` tests, the organization switch for rows and chip editor, and "an applied edit keeps focus and rows" were added after the fix. They were not seen red.

## Checks

| Check | On | Result |
|---|---|---|
| Device, filter, list, patch, security, OneDrive, remote, admin, fleet, software, organization, guard, locale and keyboard suites | before the last merge of `main` | 10,549 passed, 1 todo, 0 failed (652 files) |
| `pnpm pre-pr` | same | 58 passed, **1 failed**: the API typecheck ran out of memory and gave no result |
| Web typecheck | final tip | clean |
| Lists, bar, patches, organizations, remote launcher, keyboard, guards | final tip | 3843 passed, 1 todo, 0 failed (216 files) |
| API contract tests and `aiToolsDocs` | final tip | 9511 passed, 3 skipped, 0 failed (285 files) |

- The API typecheck ran this time because `docsIndex.json` is an API file. No API code changed. It is left to CI.
- In an earlier run one encryption page test hit its 5 second limit under load. It passed in every run after that, without a change to it.

## Review

One in-session reviewer subagent on the first round 2 commit, by reading only. The fixes made after it were not reviewed again.

- **Fixed:** a quick filter switched off dropped a blank on its field; a new blank row stopped two choices from merging; Vendor updates counts under a held list.
- **Kept:** Add filter on the blank's own field applies that field's first value at once, as it does everywhere.
- **Comment corrected:** Advanced shows no count for a value that does not suit its field either, such as text in a number field, although the list still asks for that filter. Edits to other rows wait there too.

## Refused calls

None.

## Not verified

- Round 2 in a browser: tests only.
- A real API or database, the Playwright E2E suite, the full unit and integration suites.
- CI on the PR: not looked at.

## Decisions for the owner

1. Decision 1 of round 1 now reads: no edit in Advanced is applied until no condition without a value is left.
2. Should a quick filter that sets a second field by itself (its `requires`) replace a blank on that field? It does now.
3. `software/titles/StatusFilter.tsx` replaces the whole filter of the Software titles list when a status is ticked, also while that list is held. It is not a device list, so it was left alone.

## Private notes

None.
