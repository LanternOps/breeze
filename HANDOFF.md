# Handoff: Devices list, maintenance and removed devices, grid card

- **PR:** #15233, https://github.com/LanternOps/breeze/pull/15233
- **Branch:** `fix/devices-list-maintenance-and-removed`, base `main`, no migration.
- **State:** all points done, except the "removed hidden" hint (its parts no longer exist). Not merged.

**Release note:** The Devices list shows a device as Maintenance for as long as its maintenance runs, and its filters, counts, bulk actions and CSV export agree. Removed devices can be listed again with "Show removed devices", and the grid card's menu stays inside the card.

## Points

| Point | State |
|---|---|
| 1. Maintenance reads as Online | Done. Rows carry `maintenanceUntil`; one rule in `packages/shared/src/utils/deviceMaintenance.ts` and `apps/api/src/services/deviceMaintenanceStatus.ts`. Used by the list's status filter, sort, counts, `GET /devices/stats`, bulk targets, CSV, and on the web by the badge, menus, bulk bar and compare picker. After the lease ends, the next refresh shows the stored status. |
| 2. Removed devices | Done. A filter with Status is or in Removed asks for them, at any depth, in a link or a preset. "Show removed devices" is kept in the address as `removed=1`. The set of "all matching" follows it. Docs page corrected. |
| 2. Hint for hidden removed devices | **Left out.** The component and its texts from v0.133.0 are gone from `main`. |
| 2. Bulk Restore and Delete permanently | **Also fixed:** with active and removed rows ticked together, the page was handed all of them, so the confirm window counted too many. It now gets only the removed ones. |
| 3. Grid card | Done and measured in Chromium at the six widths. The grid's columns changed too (`sm` 2, `xl` 3, `2xl` 4), because at 1024 px the name kept about 11 px. |
| 3. Sparkline | Done. Fewer than two samples show "No trend data". |
| 4. Critical filter | Done, for the list only: active and acknowledged. |
| 4. Row menu order | Done. A fixed order, tested by taking away each permission in turn. |
| 5. Hostname column in the CSV | Done. Always on, right after Device. |
| 5. Bulk Lock window | Done. It has the toast's sentence; the toast stays. |
| 5. Filter names | Done in German as asked. Also changed: Spanish and Turkish (both keys), French and Portuguese (days since last seen), Italian (headless). |

## Consumers of a status condition

**List rule** (a running lease counts as Maintenance):

| Consumer | Note |
|---|---|
| `POST /devices/query`, its counts, targets and export | Own leaves in `deviceListQuery/listFields.ts` |
| `GET /devices/stats` and the dashboard links | Counts match the lists they open |
| Dashboard Fleet card, offline rows | Leaves out devices in maintenance, as the Offline count does |
| Quick chips, Quarantined page, dashboard group counts | Go through the list query |
| Remote launcher | Asks for Online and Maintenance; launch is disabled with the reason when the device is not connected |
| Script picker with an advanced filter (`useFilteredDeviceOptions.ts`) | "Online" asks for Online and Maintenance, so no connected device disappears. An offline device in maintenance shows there too. |

**Stored rule, unchanged** (reads `devices.status`):

| Consumer | Why |
|---|---|
| Dynamic device groups: `groupMembership.ts`, `groupAdmissions.ts`, `deviceMembershipDiff.ts`, `deviceGroupTargetJudge.ts`, `deviceGroupRuleValues.ts`, `partnerGroupPreview.ts`, `routes/groups.ts`, the group review projection | Membership must not change through this PR |
| `deploymentTargetResolver.ts`, `flows/fleetFilterGroupGate.ts`, `flows/builtins/fleetTargets.ts`, `contractEstimateSql.ts` | They pick targets or amounts from stored rules |
| `routes/filters.ts` (`/filters/preview`), `routes/alerts/alerts.ts` | Shared by group and rule editors |
| `GET /devices?status=`, `GET /devices/options?status=` | Public parameters keep their meaning; both now return `maintenanceUntil` |
| `fleetFilter.ts` (AI fleet tool) | Flows freeze their device sets from it. An answer filtered by status also counts and lists by the stored status, so it agrees with itself; without a status filter it uses the shown status. |

## Decisions for the owner

1. Removed and quarantined devices keep that badge while a lease runs. End maintenance still applies to a quarantined one.
2. A list filter on Status or Critical, saved as a device group, uses the stored rule. The group can hold other devices than the list showed. The "~N devices match" preview in the list's filter bar also uses the stored rule, so it can differ from the list's total.
3. Wake and Start maintenance still count removed devices as eligible, and the API refuses each one with a reason. `bulkActionGating.ts` records this as deferred. "Show removed devices" makes it reachable on this page; excluding them would be a small follow-up.
4. "Show removed devices" adds removed devices to the others; it does not show only them. That is how v0.133.0 worked.
5. Should the "removed hidden" hint be built again?

## Seen red first

- API: 30 new or changed tests (lease on rows, status filter, critical filter, status sort, End maintenance targets, stats, CSV status and Hostname).
- Web: 10 (badge, card, compare picker, menu order, bulk eligibility, sparkline, long name), then 8 (removed devices, address, ticked rows, Lock window), then 4 (remote launcher).
- After the review: 3 (script picker, dashboard card, filtered fleet counts).
- Not seen red: the shared helper's own unit test and the new database suite, both written with or after the code; the grid column change, which was found and checked in the browser.

## Checks

| Check | Result |
|---|---|
| API: `deviceListQuery`, `filterEngine`, `deviceStats`, `deviceGroup*`, `deviceAttention*` | 1375 passed |
| API: `routes/devices` | 2323 passed |
| API: `deviceStats`, `aiToolsFleet` after the review fixes | 262 passed |
| API: `vitest run contract` | 9491 passed, 3 skipped (286 files) |
| Database suites named deviceList, deviceQuery, filterEngine, deviceGroup and related | 683 of 688 passed; the other 5 expected a CSV without the Hostname column |
| The suites that read the CSV, run again after correcting them | 124 of 125 passed; the last one was corrected and then passed (7 of 7) |
| Web: `components/devices` | 6265 passed |
| Web: `lib/deviceList`, `lib/__tests__`, `lib/i18n`, `locales`, dashboard, remote, scripts, shared list | 4399 passed, 1 todo |
| `packages/shared`: maintenance, bulk actions, device list | 32 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 60 of 61 passed (lint for API and web; typecheck for web, shared and docs). **The API typecheck did not finish: it ran out of memory** |
| API typecheck in parts | source half: no errors; test half: only the 18 test files changed here, no errors |

The counts above were taken before the last merge of `main`, which changed only the remote viewer; `pre-pr` and the typechecks ran after it.

## Review

Review run: in-session reviewer subagent. No blocker, five findings:

| Finding | Result |
|---|---|
| Script picker lost connected devices in maintenance behind an advanced filter | Fixed, tested |
| AI fleet counts disagreed with their own status filter | Fixed, tested |
| Dashboard listed a device its Offline count left out | Fixed, tested |
| Wake and Start maintenance include removed devices | Left, decision 3 |
| Turkish menu text used another word than the badge | Fixed |

## Not verified

- The API typecheck over all test files is left to CI.
- The full app was not started; the card was rendered alone with sample data.
- The whole API and web unit suites and the other database suites are left to CI.
- Translations were not checked by native speakers.

## Refused calls

None on GitHub. The full API typecheck was stopped twice for lack of memory.

One private note for the orchestrator: look at `apps/api/src/services/filterEngine.ts`.
