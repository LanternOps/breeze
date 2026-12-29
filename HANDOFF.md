# Handoff: One network asset list, wave 15 (Discovery on the shared list)

PR: #15797, https://github.com/LanternOps/breeze/pull/15797 (ready, comes after #15761; not to be merged before the API of plan waves 6, 6b, 8 and 9, and only together with Monitoring)

**For the other waves: no name, type or text of the contract was changed.** Nothing in the parts of #15761 had to be worked around, except one: Retry in the list's error state is the list's own and tells the page nothing, so this page wraps `source.load` to read failed numbers again after the list has an answer. The Monitoring page needs the same, or the list gets a callback.

## What the plan asked for

| Asked | State |
|---|---|
| Assets tab is the shared list, one organization, id `network-assets.discovery`, prefix `assets`, `lastSeen desc` | Done |
| Tiles Pending, one per pending type, Approved, Dismissed | Done |
| Quick view and `?asset=` by id, over the Assets tab | Done |
| Ticks on two pages, one approve, one request | Tested |
| `?asset=` of an asset on another page | Tested |
| Unknown site reads no list, old or new route | Tested |
| Old links: first request carries them, one request | Tested |
| Summary fails: list works, tiles without numbers | Tested |
| 404 from `/network/assets`: message, Retry, other tabs work | Tested |
| Without `devices:write`: no checkboxes, no change in the menu | Tested |
| `DiscoveredAssetList.tsx` still exports the types | Done |
| Baseline line removed, e2e spec changed, review record updated | Done; the e2e spec was not run |

## Old page against new page

| Before | Now |
|---|---|
| `#assets` | the same; the list adds `assets.sort` and `assets.size` to the address |
| `#assets/site/<id>` | the same |
| `assets.status=`, `assets.type=` | filters Approval, Type |
| `assets.profile=` | filter Profile; one that is gone finds nothing and can be removed |
| `assets.subnet=<range>`, `other`, `none` | filter Network; "Outside the scanned networks"; "No address" |
| `assets.q=`, `assets.sort=host`, `-host` and the like | search and sort, `host` is now Name |
| `?asset=<id>` | opens over Assets (before: only over the map); leaves the address on close |
| Chip Pending, Approved, Dismissed with number | tile, same number |
| Chip per type with number over all assets | Type filter; a tile only for types that have pending assets |
| Chip per profile with number | Profile filter, with number |
| Chip per subnet with number | Network filter, without number |
| Clear all | Clear filters |
| Click on the name | opens the record, as before |
| Click elsewhere on the row | see "cannot do after" |
| Row menu: Open Web UI, Open network asset, View details, monitoring settings, Approve, Dismiss | the same menu |
| Select all visible, Clear selection, Approve, Dismiss, limit of 200 | checkbox of the page, ticks kept over pages, the same two actions and limit |
| Table header and sort select on narrow screens | table header; the list's own sort on phones |
| Quick view from a node of the map | the same |

**What a person could do before and cannot do after**

1. See how many assets each subnet has.
2. See the number of approved or dismissed assets of one type without filtering.
3. See the response time in the row (it is in the quick view).
4. Tick every asset that matches in one click: it is one page at a time.
5. See pending rows tinted; the Approval column says it.
6. See MAC address, manufacturer, "Monitored" and "Agent" in every row at once: MAC address, Manufacturer, Monitoring and Linked device are columns to switch on. The host name under a label is only in the quick view (the search finds it).
7. Click anywhere in the row to open the record: the name does it.

## Deviations

- `DiscoveredAssetList` draws nothing until the address is read, so that the first request carries its filter.
- The tab of `DiscoveryPage` is read with `useHashState`. With the old listener, Back from Assets could let the list write its keys into the address of the next tab.
- The quick view closes for good when its tab is left. A failed read (not a 403 or 404) has Retry.
- After a change, numbers that cannot be read again are "Unknown", not the old ones.
- Choices of the Profile filter also hold profiles that found nothing (0).
- `AssetDetailModal.tsx`, `IdentitySection.tsx`, `useNetworkAsset.ts` import from `networkAssets/assetTypes` (one line each), which wave 21 does for the rest. Their tests failed to load otherwise.
- e2e: the assertions on the address accept the keys that the list adds.
- `timezone`, a prop nobody passed, is gone from `DiscoveredAssetList`.
- Texts `discoveredAssetList.*` that nothing uses any more stay in `discovery.json`; wave 21 removes them.
- The review record credits older pull requests for findings they had fixed (F6, F11, F14, F15, F16, F21); only the Site column of F12 is from this wave.

## To look at in a browser (with the API of waves 6, 6b, 8, 9)

1. Open a site's record, follow its link to the assets. The chip names the site; only its assets are listed.
2. Press each tile; the number equals the total under the list. Press it again: the filter goes.
3. Press Pending, tick two, Approve. A message says 2; the tile falls by 2; the ticks go. Reload: the filter stays.
4. Go to page 2, row menu, View details; close; still page 2.
5. Open the details, press Back, return to Assets: no dialog.
6. Open `/discovery?asset=<id of an asset on another page>#assets`.
7. Go Assets, Profiles, Back, Forward: the address of Profiles holds no `assets.` key.
8. Repeat 2 to 4 at phone width, and as a person who may only read (no checkboxes, no Approve).

Seen this way with **mocked** answers in Chromium: 1 to 4, 6, 7, phone width, read-only, an unknown site, an API without the routes. Step 5 is covered by a test. Changing a filter replaces the address, so Back leaves the page instead of undoing the filter; that is the shared list's rule.

## Review

One in-session reviewer subagent over this wave's own diff. Five findings, all fixed: the quick view came back with its tab; a failed quick view read looked like a removed asset; Retry did not read the numbers again; the review record was not updated; a removed race test had no replacement.

## Checks

On the final code, with `main` merged:

- `npx vitest run src/components/discovery src/components/networkAssets src/lib/__tests__`: 97 files, 1760 passed, 1 todo
- `npx tsc --noEmit -p .` in `apps/web`: no errors

Before the last merge of `main`, on the same web code of this PR:

- `npx vitest run src/components/{discovery,networkAssets,devices/networkDevice,devices/NetworkDevice*,monitoring,topology}`: 193 files, 2753 passed
- `npx vitest run src/lib/__tests__ src/lib/i18n src/locales`: 107 files, 1861 passed, 1 todo
- `pnpm pre-pr`: 61 passed, 1 failed. The one is `typecheck @breeze/api`, which was stopped for lack of memory and gave no result; it is left to CI. This PR changes nothing in the API. `eslint` and `typecheck` of `@breeze/web` passed.

Seen red: 38 of the new tests against the old table (the list was not mounted, the quick view did not open); then the three tests for the first three review findings. The restored race test passed at once.

## Not verified

- Anything against a real API; `sites-reachability` end to end.
- The rest of the web suite, API suites, integration tests: left to CI.
- Other browsers; languages other than English in the browser.

## Refused calls

None.

## Decisions for the owner

- Is it right that `?asset=` leaves the address when the quick view closes? Taken: yes, so a reload does not open it again.
- Should pending rows keep a tint? Taken: no, as the shared list has none.

## Release note

Discovery: the asset list now has pages, columns you can choose, a site column and the shared filter bar. Old links keep working. The numbers beside each subnet are gone; subnets are choices of the Network filter.
