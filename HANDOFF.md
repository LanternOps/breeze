# Handoff: wave F4f, the patches list on the shared filter bar

- PR: #15318, https://github.com/LanternOps/breeze/pull/15318
- Branch: `feature/14884-shared-ui-parts/wave-14895`, base `main`. Not merged, issue not closed.
- Premise check: held (`PatchList.tsx` had the four filters in `useState`; `TicketsPage.tsx` uses `FilterBar`).

## Release note

The patches list has the shared filter bar: filter by severity, approval status, operating system and source, search by package ID, KB number or CVE too, and share the filtered list as a link.

## Before and after

| | Before | After |
|---|---|---|
| Fields | 4 selects (severity, status, source, OS), one value each | severity, approval status, operating system, source; is, is not, any of, none of; AND/OR and nesting in Advanced |
| Source chips | page level, not aware of the source select; counts of the whole catalog | quick filters of the bar, they set the source condition; the count is the rows a press leaves |
| Chips | none | one for each condition; "Held indefinitely" for `held=` |
| Search | title, description | also package ID, external ID (KB), CVEs |
| In the link | ring, held, open patch, search | also filter, sort, page, rows per page (`patches.*`) |

## Link forms and their tests

| Form | Test |
|---|---|
| `#patches`, `#patches/<id>` | `patchesHash.test.ts`, `PatchesPage.filterBar.test.tsx`, `PatchesPage.details.test.tsx` |
| `#patches&ring=<id>`, `#ring=<id>` | `patchesHash.test.ts`, `PatchesPage.ringReads.test.tsx`, `PatchesPage.filterBar.test.tsx` |
| `#patches&held=<ring>` | `PatchesPage.held.test.tsx`, `PatchesPage.filterBar.test.tsx` |
| `#patches&q=<text>` (old) | `patchesHash.test.ts`, `PatchesPage.filterBar.test.tsx` |
| `#compliance&status=…`, `#compliance&patch=…` | `patchesHash.test.ts`, `usePatchListLinks.test.tsx` |
| `#jobs`, `#rings`, `#vendor-updates&state=…` | `patchesHash.test.ts`, `PatchesPage.hash.test.tsx` |
| `patches.filters`, `.q`, `.sort`, `.page`, `.size` | `PatchesPage.filterBar.test.tsx` |

## Checks

| Command | Result |
|---|---|
| `npx vitest run src/components/patches` | 45 files, 894 passed |
| `npx vitest run src/components/shared` | 98 files, 1456 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales` | 106 files, 1852 passed, 1 todo |
| `npx vitest run src/components/dashboard src/components/devices/list src/components/devices/pageFilterFieldLabels` | 54 files, 1229 passed |
| `pnpm pre-pr` (ESLint, `astro check`, repository contracts), after the last code change | 58 passed, 0 failed, 0 skipped |
| `cd apps/api && npx vitest run contract` | 287 files, 9511 passed, 3 skipped |

## Seen red

- `PatchesPage.filterBar.test.tsx` was written before the page was changed: 44 of 46 failed. The two that passed describe what already worked (a page after the last one; a run in progress).
- `usePatchListLinks.test.tsx`, the scan, approval and cut-list tests, and the focus test in `FilterBar.test.tsx`: each failed before its fix.
- **Not test first:** the pure helpers (`patchListFilterQuery.ts`, `patchListFilterCatalog.ts`, the new functions of `patchesHash.ts`) were written before their unit tests, so those unit tests were never seen red.

## Review

One in-session reviewer subagent read the whole diff. Six findings:

1. A status link followed after a reload on Compliance lost the patches filter. Fixed, tested.
2. A scan that ended after a ring change left the list loading. Fixed, tested.
3. An approval that ended after a ring change marked rows of the new ring as approved. Fixed; bulk is tested, the single review uses the same check without a test of its own.
4. The "cut short" notice showed numbers of the ring before. Fixed, tested.
5. Focus was lost when the held chip was removed. Fixed in `shared/filter/ActiveChips.tsx`, tested. My first fix took the focus from the Compliance list, which places it itself; that page's suite caught it, and the bar now steps in only when the page has not.
6. Back is treated like a followed link. Left as it is, see the decisions.

## Not verified

- Nothing was seen in a browser: layout, wrapping of the bar beside the title, dark mode, real phone widths, screen readers.
- Playwright specs were not run. None uses a removed control, so none was changed.
- Full web suite, full API unit suite and integration suites: left to CI.

## Decisions for the owner

- `q` is translated to `patches.q`; when both are present `patches.q` wins.
- The search still looks in the description, so that old `q` links open the same rows.
- Back over an entry that names only a patch (`#patches/<id>`) opens it with the current filter and ring, because such an entry cannot be told from a followed link.
- A tab change keeps only `patches.*`; the `devices.*` and `vendor.*` filters are dropped there as before.
- Search, sort and page do not stay over an organization switch, only the filter does.
- The "All" chip is gone: pressing the active chip, or Clear, does the same. The chips count loaded rows; the server's catalog counts are no longer shown.
- Beta is text in the chip ("Apple · Beta"), because a quick filter has no place for a badge.
- The explanation about held patches stays as a note; its "Show all patches" button is replaced by the chip.
- A page size in a link that the list does not offer gives the default. An unknown sort key is ignored.

## For the next wave

- A page whose tabs can mount their own list needs its link listener registered before them. `usePatchListLinks.ts` registers one at module level, because a child's layout effect runs before its parent's.
- `patchListFilterSupports` is shared by the bar, the list and the organization switch.
- Removing a preset chip now moves the focus to "Add filter", unless the page put the focus somewhere itself.

## Refused calls

None. One difference: the `@strix-security review` comment was posted with that text alone, but GitHub shows an attribution footer under it that was added on the way. If Strix does not start, post the line again by hand.
