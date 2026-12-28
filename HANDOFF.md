# Wave 5: six additions to the shared list (#15697)

PR: #15728, https://github.com/LanternOps/breeze/pull/15728 (open, ready, waits for the release). Branch `feature/15691-one-network-asset-list/wave-15697`.

## Read first: what differs from the plan's contract

1. **"Select all matching" has one exception.** The contract: the link shows only when a visible bulk action has `matching !== false`. As built, it also shows when the list passes `onMatchingPreflight`. The plan says `ObjectList.test.tsx` stays green untouched, and its case "an all-matching selection with no action allowed for it asks for no count" needs the link with only `matching: false` actions and a preflight handler. Lists with a handler: Devices and software titles. **Waves 12 and 14: pass no `onMatchingPreflight`, and the contract holds as written.**
2. No name or type of the contract changed.

What the later waves should know:

- `filterState` must use the same `hashPrefix` as the list and be given from the first render on, or never. `legacyFilterKeys` then go to `useListFilterHash`, not to the list.
- The source needs its own `supports` also with `filterState`; without it any filter holds the list (as today).
- `replace`, `setFilter` and `setSearch` always lead to page 1, also when they set what is already set (pressing the active tile, or "after adding an asset").
- `onSortedRows` compares rows by identity. Memoize `toPrinterRows(...)`, or a page that keeps the rows in state renders for ever. It gives `[]` while the filter is held, on an error, and when an organization is required.
- Ordering by a column of a static source needs that column's `exportValue` (as today).
- Class and groups (`class`, `group`) stay the list's own; "Clear filters" clears them too.

## What was asked, and where it stands

| Asked | State |
|---|---|
| 1. `legacySortKeys` | Done, `list/legacySortKeys.ts` |
| 2. "All matching" only with an action that accepts it | Done, with the exception above |
| 3. `whole: true` | Done |
| 4. `onSortedRows` | Done |
| 5. `renderRowActions` | Done |
| 6. `filterState`, and `useListFilterHash().replace` | Done; the owner is chosen in one place, `list/useListState.ts` (new file, not named in the plan) |
| A list without the additions is unchanged | One test of its own, and all lists that mount it |
| `coreImports.test.ts` | Green |

`ListTable.tsx`, `ListCards.tsx` and `legacyFilterKeys.ts` needed no change. No text was added, so `translationCoverage.test.ts` is untouched.

## Checks

All in `apps/web`, on the final code.

| Command | Result |
|---|---|
| `npx vitest run src/components/shared/list src/components/shared/filter` | 31 files, 592 passed |
| `npx vitest run` on every test file that imports a component mounting the list or its filter hook, plus all of `components/devices/list` (run as two halves) | 173 files; 3,058 + 2,114 = 5,172 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales` | 107 files, 1,859 passed, 1 todo |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (with the typecheck of `@breeze/web`) |

`origin/main` had not moved since the branch was made, so there was nothing to merge.

Seen red first: 23 cases before any code (missing feature each time), then 4 after the review (3 for page 1, 1 for the empty card bar). Cases that passed from the start because they describe today's behaviour: the list without additions, the warning without `whole`, an unknown old sort name, a page turn that keeps the filter, a filter the source refuses. The cases for StrictMode and for `onSortedRows` on an error or without an organization were added after the code and were not seen red.

## Review

In-session reviewer subagent, one round, by reading only.

| Finding | Result |
|---|---|
| Medium: `replace` with the filter already set dropped `page` from the address while the list stayed on its page | Fixed, with 3 tests |
| Low: `renderRowActions` returning `false` drew an empty bar on the phone card | Fixed, with a test |
| Low: `onSortedRows` on an error or without an organization untested | Tests added |
| Low: nothing under StrictMode | Test added |

## For a person in a browser

1. Scripts, Monitors, Devices: filter, sort, turn a page, tick all, go Back. No difference expected.
2. Devices with more rows than one page: tick the page; "Select all N matching" is offered, and the bulk actions count.
3. Flows with more flows than one page: tick the page. The link "Select all N matching" is gone, because none of the bulk actions takes it. The bulk bar works for the ticked rows.
4. The additions themselves show nowhere until waves 14 to 17b.

## Not verified

- No browser run.
- Full web suite, API unit, API contract and integration suites: left to CI; nothing on the API side changed.
- The additions with the real asset source and columns.

## Refused calls

None. One wider test run (755 files, close to the whole web suite) was started and stopped, and replaced by the 173 files above.

## Decisions for the owner

- Keep the `onMatchingPreflight` exception, or change that one case in `ObjectList.test.tsx` and drop it. Recommended: keep it; only Devices and software titles are concerned.
- The plan says `Refs #15038` and "never `Closes`" until wave 21; the brief says `Closes #15697` and `Refs #15691`. The brief was followed.

## Release note

None from the plan ("Release note. None"). If the Flows change should be named: "Flows: 'Select all matching' is no longer offered, because no bulk action there takes it."
