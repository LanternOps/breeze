# Handoff: one network asset list, waves 14 and 17

Pull request: #15761, https://github.com/LanternOps/breeze/pull/15761 (ready, not a draft)
Branch: `feature/15691-one-network-asset-list/wave-15707`, comes after #15724, #15728, #15740 and #15743.

## Changes to the contract (read this first)

No name, type or text of the contract was changed. These were **added**, all optional:

- `NetworkAssetListViewProps.selectionKey?: string`. The list keeps its ticks after a bulk action. The page raises this only on `'done'`.
- `NetworkAssetListViewProps.supplyHistoryMissing?: boolean`. For Printers: goes to `networkAssetColumns`.
- `AssetTile.loading?: boolean`. A number that is still being read says "Loading", not "Unknown".
- `ApproveSeveralDialog({ counts, onAnswer })` and `useApproveSeveral()`, which returns `{ counts, onAnswer, confirm }`. Give `confirm` to `networkAssetBulkActions` and the other two to the dialog.

## What the plan asked for, and where it stands

| Asked | Stands |
|---|---|
| One rule for what a list takes | Done: `networkAssetFilterSupports(side)`; `networkAssetSupports` is it for the API; no import circle |
| `filters.notHere`, 8 locales | Done, and used as the reason of a refused condition |
| Wave 14: `NetworkAssetListView` | Done, not mounted |
| Wave 14: `NetworkAssetTiles` | Done |
| Wave 14: `ApproveSeveralDialog` | Done, tested by itself; Approve keeps `sameOrg: true`, so nobody can reach it yet |
| Wave 17: filter bar and one filter in the address, both tabs | Done |
| Wave 17: each card equals its list | Done, seen in the browser on both tabs |
| Wave 17: Usage crossed with filter and search; how many had no readings | Done |
| Wave 17: both exports under a filter | Done, same columns and names; one new mark, see below |
| Wave 17: old links, rewritten once | Done, both tabs |
| Wave 17: `state=bogus` | Done: no rows, no export on both tabs, until Clear |
| Wave 17: organization offered with All organizations | Done |

## Deviations

1. **A site can still be chosen as the scope of the page when an answer was cut.** The plan replaces the site select by the site filter, which narrows only the printers that are loaded. When the list of printers, the supply history or the usage report was cut or refused as too large, the page says "Pick a site to see all of it", and only a new read helps. In those cases the old site select stands beside the bar and sets `site=`, and the bar does not offer its own site field. With whole answers there is only the bar.
2. **A usage export under a filter or a search is marked `-truncated`, with the notice, when the list of printers was cut.** The filter is asked of that list, so printers past the cut are missing from the report. Without a filter each export still depends on its own answer alone. Wave 17b has a test on this ("Both exports, only one answer cut"): keep the filtered case.
3. "Clear filters" leaves the site of the page's scope. It used to take that off too. The chip removes it.
4. The text of a held filter is the shared one, "This link's filter cannot be applied here", not the words in the plan's table.
5. The printers are read also while the filter is held: they give the cards and the choices of the bar. The rows and exports are held.
6. With the supply history missing, "Runs out within" is not offered. A link that has it says why no printer is listed.
7. The unused `PRINTER_STATE_FILTERS` and `filterPrinters` are gone. `matchesStateFilter` stays, because tests of waves 11 and 13 compare with it.
8. An empty group inside a filter keeps the reason "Filter cannot be read": it is no condition, so "cannot be filtered by that" would name nothing. The limit of 8,000 characters now holds for Printers too.

## For the waves that build on this

- **15 and 16:** give `useListFilterHash` the same `hashPrefix`, the source's own `supports` and the old filter keys; raise `selectionKey` on `'done'` only; pass the empty states in `states`; set `loading` on the tiles while the summary is read. Ordering by organization is taken only with All organizations.
- **17b:** the test id `printers-filter-state` is gone, and `printers-filter-site` is there only with a cut answer. `printers-search` stays. The end-to-end page object needed no change.

## The number of days that starts at 0

It is a trap. Choosing "Runs out within (days)" applies "<= 0" at once: the list is empty, the export is off, and no box is open to type in. The person has to find out that the chip can be pressed.

Proposal, in the shared bar and for every number: a new number has no value yet, as a new text has none. The bar then opens the editor and applies nothing until a number is typed (`defaultFilterValue.ts`: number starts empty; `conditionIsReady` already waits for such a value). It touches every list with a number field, so it needs its own small pull request. Only for Printers, a field could name its first value (14, as the card), but the first way is better.

## Decisions for the owner

1. Keep deviation 1, the site select beside the bar for a cut answer? The other way is new words for the notice, and no way on the page to see the rest. I recommend keeping it.
2. The number that starts at 0: the change in the shared bar as proposed?
3. The hint in the search box ("Search name, organization, site, model, serial number or IP") is cut off at 1366 px and on a phone, because the shared box has a widest size. A shorter text, or leave it? The text is fixed by the contract, so it was left.

## What a person should look at in a browser

1. Monitoring, Printers. Press each card: as many rows as its number. Type a search: the card is no longer pressed. Press it again: the search is gone.
2. Add filter, Site, then "Runs out within (days)": see the trap above. Press the chip and set 14.
3. Open Usage: the same filter, and a line that says how many printers had no readings. Export on both tabs and compare with the rows.
4. Open a site's record and its printers: the site chip, no site field in the bar. Remove the chip.
5. Open `/monitoring/printers#usage&state=bogus`: no rows, no export; Clear brings them back.
6. All organizations: the organization field. One organization: none.
7. The same at phone width; the filters are behind one button there.

## Review

Review run: in-session reviewer subagent. Three findings, all fixed, each with a test seen red first: no way to read one site again after a cut answer; a filtered usage export not marked when only the list of printers was cut; the keyboard focus was lost after Clear filters. The last one is also in the shared `NoMatchState`, which is outside these waves and was not changed.

## Checks

Commands and counts, on the merged branch:

| Command | Result |
|---|---|
| `npx vitest run src/components/networkAssets src/components/monitoring/printers src/lib/siteLinks src/lib/orgLinks` | 25 files, 614 passed |
| `npx vitest run src/lib/__tests__` | 54 files, 870 passed, 1 todo |
| `npx vitest run src/lib/i18n src/locales` | 53 files, 991 passed |
| `npx tsc --noEmit -p .` in `apps/web` | no errors |
| `npx eslint` on the two folders | clean |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck ran out of memory and gave no answer, so it is **left to CI**. Run before the last small changes (one label, two tests, a merge); lint, web typecheck and the tests above were run again after them |

Seen red first: the one rule, 8 failures (old words, an empty group taken, a bad network not named); wave 14, the three files on missing modules, then five changes that break the code on purpose, each caught by 1 to 3 tests; wave 17, 36 failures; the review's findings, 7 failures.

## Refused calls

None.

## Not verified

- The API typecheck: it ran out of memory here.
- Printers against a running API with real printers. The browser had mocked answers.
- The end-to-end test `printer-supplies` was not run.
- Back was tried in the browser for the site only; for a filter it is a unit test with an address change.
- The whole web suite, the API suites and the integration suites are left to CI. The contract tests of the API were not run: these commits change nothing they read.
- CI itself: not waited for.

## Release note

Printers: the shared filter bar, with filters for site, model, printer state and days until a supply runs out.

(Wave 14 has none: it is not mounted.)
