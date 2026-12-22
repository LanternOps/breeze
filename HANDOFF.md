# Handoff: wave F1a (#14886), the generic filter bar

PR: #15010, https://github.com/LanternOps/breeze/pull/15010
Branch: `feature/14884-shared-ui-parts/wave-14886`, base `main`. Not merged, issue not closed.
The premise held: `components/shared/states/` is on main.

## `filters=` link shapes on main, and the tests that prove each still works

| Shape | Where | Tests |
|---|---|---|
| `#filters=` | `/devices` | `useListHashState.test.ts`, `DeviceListView.test.tsx`, `legacyHash.test.ts`, `devicesHref.test.ts`, `dashboardLinks.test.ts`, `KpiStrip.test.tsx`, `FleetStatusCard.links.test.tsx`, `deviceCoverageLinks.test.ts`, `admissionHash.test.ts`, `SitesPage.test.tsx`, `GroupExecutionNotice.test.tsx`, `AutomationRunHistory.skipped.test.tsx`, `UnconvertedSavedFilters.test.tsx`, `DeviceGroupsPage.viewDevices.test.tsx` |
| `#…&devices.filters=` | site and organization record tabs | `siteLinks.test.ts`, `siteLinks.counts.test.ts`, `OrgDevicesTab.test.tsx` |
| `#…&devices.filters=` | software application drawer | `ApplicationDevicesDrawer.test.tsx`, `TitleRemovalStatus.test.tsx`, `SoftwareRemovalDialog.test.tsx` |
| `#compliance&devices.filters=` | patch compliance | `patchesHash.test.ts`, `PatchComplianceView.list.test.tsx`, `PatchesPage.hash.test.tsx` |
| `#vendor-updates&vendor.filters=` | vendor updates | `vendorUpdatesList.test.ts`, `VendorUpdatesView.test.tsx`, `patchesHash.test.ts` |
| `members-<id>.filters=` and the partner group prefix | device group members | `DeviceListView.test.tsx`, `PartnerGroupDetails.list.test.tsx` |
| the finding members and fleet posture prefixes | security report | `FleetPostureReport.list.test.tsx` |
| old `#filtersV2=` | `/devices` | `legacyHash.test.ts` |

All of these ran on the final code and passed; the 24 other than the first two and `vendorUpdatesList.test.ts` were also run by name: 24 files, 546 passed. None of them was changed for this wave except `useListHashState.test.ts`, `DeviceListView.test.tsx` and `vendorUpdatesList.test.ts`, which gained cases.

## What a user sees for a link whose filter cannot be read

- **Server list:** no request is sent. In place of the rows: "This link's filter cannot be applied here", "Nothing was loaded, so you don't see rows the filter leaves out. Clear it to load the list, or set a new filter.", and a Clear filters button. The toolbar stays usable. There are no rows, pager, selection, bulk bar, "all matching", counts or export. Clear, or setting a filter, loads the list.
- **Static list:** the same message and button, and no rows until Clear, although the page already holds the rows.
- Search, sort, page and size changes keep the unreadable value in the link, so a reload still says so. A filter the page's `supports` refuses is held in the same way.

## What wave F1b must know

1. **Groups is a render prop** (a change from the plan's interface): `groups={{ menu: (p) => <DeviceGroupMenu {...p} />, onSaveAsGroup, ruleBlockedReason }}`. Pass `p` whole: `unreadable` keeps a stored default group from replacing the link.
2. **A page with the bar passes `presetChip` to the bar and not to `ObjectList`**, or the chip is drawn twice.
3. **Pages without `ObjectList`** load only when `useListFilterHash().ready && !unreadable`, and draw `UnreadableFilterState`.
4. **The search waits twice** on a server `ObjectList`: 300 ms in the bar and 300 ms in `useListData`. Drop one when mounting.
5. **"No results match" is not announced by the bar**; it does not know the row count. The list has to say it.
6. The filter's encoder and decoder live in `shared/list/listFilterCodec.ts` (F2 changes the schema there). `linkableFilter` leaves a half-built row out of a link; `conditionIsReady` is what the bar applies.
7. A field whose first value makes a complete condition (yes/no, a list of choices) applies at once from Add filter. A text field opens its editor first.
8. The bar needs a wrapper that can shrink and grow in the toolbar (`min-w-0 grow basis-3xl`), as the device toolbar has today.
9. `testHost.tsx` in `shared/filter` is test support, not a component to mount.

## Checks

Run on the final code (a later merge of `main` brought docs only):

| Command | Result |
|---|---|
| `npx vitest run src/components/shared src/components/filters src/components/patches src/components/software` | 192 files, 2,449 passed |
| `npx vitest run` on `components/devices/list`, `DeviceFilter*`, `DeviceGroup*`, `filterDefault*`, `components/backup`, `components/scripts` | 141 files, 3,218 passed |
| `npx vitest run` on every other test that builds or reads a filter link | 26 files, 365 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales` | 97 files, 1,763 passed, 1 todo |
| `npx vitest run src/validators/filters` in `packages/shared` | 4 files, 175 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck was killed for lack of memory, so it is **left to CI**. Web and shared typechecks and web lint pass. |

- Browser: scratch page, not committed, Chromium at 375, 640 and 1280 px, keyboard only. No sideways scroll, focus kept on a control, 0 loads while held, 1 after Clear.
- Seen red first: unreadable link in `useListHashState` (3) and `ObjectList` (8); `FieldSelector` (2); vendor updates counts (1); `DeviceListView` (2); `DeviceGroupMenu` (1); after review, 6 in the bar and 2 in the link code.
- **Not seen red first:** `FilterBar.test.tsx`, `ActiveChips.test.tsx`, `legacyFilterKeys.test.ts` and `useListFilterHash.test.tsx` were first run after their code. 17 single-place breaks of the code were each caught by the matching test. Two `useListHashState` cases (an absent filter, an edit replaces it) passed from the start.

## Review

Review run: in-session reviewer subagent, one round, reading only.

- Fixed: removing a chip while its editor was open could bring it back over the next chip.
- Fixed: Clear did not cancel a search still waiting when the applied search was empty.
- Fixed: a single choice with "is any of" was rewritten to "is", so its chip did not light.
- Fixed: a half-built row could make the user's own link unreadable.
- Fixed: Apply on an empty value closed the editor without a word. The button is now off.
- Left: the `filtersV2` and `state=` links and the double wait (see below and point 4).

## Decisions for the owner

1. **An old `/devices#filtersV2=` link that is damaged** is still removed from the URL, and the list opens whole. `legacyHash.test.ts` pins this and the plan gives that file to F1b, so I left it. Recommended for F1b: hand the damaged value on as `filters`, so the list holds like any other.
2. **`#vendor-updates&state=<unknown>`** still means no filter, also beside a damaged `vendor.filters`. A test pins it. Recommended: hold here too.
3. **Switching organization in place on Patches** drops an unreadable filter, as it drops any filter that belongs to one organization. Left as is.

## Not verified

- The whole web, API and agent suites (CI).
- The bar on a real page with live data; no page mounts it.
- Screen reader, touch device, browsers other than Chromium.
- Translations by a native speaker.

## Refused calls

None. The API typecheck did not finish: it was killed for lack of memory, once, and is left to CI.
