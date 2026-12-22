# Handoff: device lists on the shared filter bar (#14887)

- **PR:** 15084, https://github.com/LanternOps/breeze/pull/15084, tip `a5d90ae6cc`, open, not merged.
- **Premise:** `components/shared/filter/FilterBar.tsx` is on `main`. It held.

## Release note

On a phone, device list filters open from one Filters button.

## Each device list, before and after

The same for every list with filters: search, Add filter with the device catalog, custom fields and the page's own fields, Groups, Advanced, and editable chips. Before, these came from device-only parts; now they come from the shared bar through `DeviceFilterToolbar`. The fields, quick filters and organization and site parameters are the same before and after.

| List | Fields besides catalog and custom | Quick filters | Chips |
|---|---|---|---|
| Devices | none | the standard set | editable |
| Organization's Devices tab | none; no Organization field | the standard set | editable |
| Patch compliance | patch state | the page's own | editable |
| Vendor updates | vendor update state | the page's own | editable |
| Security: encryption, firewall, password policy, antivirus | the page's readings, Security report received | the page's own | editable |
| OneDrive | OneDrive readings | the page's own | editable |
| Remote launcher | none | its choice of the standard set | editable |
| Fleet posture: drill-down and scan list | posture readings | standard set without pinned fields | preset chip + editable |
| Fleet finding members | none | standard set without pinned fields | preset chip + editable |
| Quarantined devices | none | none | preset chip + editable |
| Application devices drawer | software removal | standard set without pinned fields | preset chip + editable |
| Partner group's devices | none | the standard set | editable |
| Linked profiles | no bar, before and after | none | none |

Chip changes on all of them: the preset chip is in the bar, not above it, and is drawn once. A condition without a value reads "no value yet" (was "pick a value"). "Clear" reads "Clear filters".

## Link forms and the test that holds each

Paths are under `apps/web/src/components/`.

| Link | What happens | Test |
|---|---|---|
| `#filters=<filter>` | applied | `devices/list/DeviceListView.filterBar.test.tsx` |
| `#filters=` with a condition without a value, also in a nested group | holds | same file, "with an empty value holds the list" |
| `#filtersV2=` with one | adopted, then holds | same test, second case |
| `#filtersV2=`, `deviceClass`, old `sort` | adopted into the new keys | `devices/list/legacyHash.test.ts` |
| `#filters=<unreadable>` | holds | `devices/list/DeviceListView.test.tsx`, `shared/list/useListHashState.test.ts` |
| `#compliance&status=<known>` | becomes the list's filter | `patches/patchDeviceList.test.ts`, `patches/PatchComplianceView.list.test.tsx` |
| `#compliance&status=<unknown>` | holds, no request | same two files |
| `status=` beside a damaged `devices.filters` | the damaged one stays, holds | `patches/patchDeviceList.test.ts` |
| the above after an organization switch | goes on holding | `patches/patchesHash.test.ts` |
| `#vendor-updates&state=…&lane=…` | as before | the `patches/vendorUpdates*` suites |

Capture phase: the adoption of old device keys is unchanged. The Compliance link listener was moved to the capture phase too, so the list never reads the hash first.

## Screenshots

Taken and looked at, not attached to the PR: the real components in Chromium with mocked API answers, at 1280 and 375 px, for the all-devices list, an organization list and Patch compliance. Also Advanced, a damaged rule, the phone drawer and the Groups menu in it. The all-devices list was measured at 1024 px without a screenshot. No horizontal overflow and no page errors. The temporary page used for this was removed and never committed.

## For waves F2 (alerts) and F3 (tickets)

New optional props on `FilterBar`:

- `conditionEditor(field, condition, onChange)`: the page's own editor in the chip and in Advanced. Return undefined for the bar's own.
- `describe(field, condition)`: the chip's text when the value is an id.
- `valueFooter(field, condition)` now also gets the condition; `filterFooter(filter)` is drawn under Advanced.
- `groups.create`: the page's entry at the end of Add filter, with a reason when it is unavailable.
- `search.wait: false`: use it with a server `ObjectList`, which waits itself. Otherwise the search waits twice.
- `testIds(part)`: keeps a page's old test ids. A new page does not need it.

To know:

- `completeConditionsOnly(reason)` in `shared/filter` is a ready `supports` that refuses a condition without a value. Give the same function to the source and to the bar. It does not check fields or operators: an endpoint that takes fewer needs its own `supports`.
- Pass `state.unreadableFilter` from `api.unreadableFilter`, or Advanced cannot name what is damaged.
- The bar is a flex item (`min-w-0 grow basis-3xl`). Put it directly in the toolbar row, or in a `contents` wrapper.
- On a phone the group menu is unmounted while the drawer is closed. State that must last belongs to the page, as `useDeviceGroupMenuState` does.
- `pageFilterFieldLabels.test.tsx` fails until the page's `xFilterFields(t)` factory is listed there, or its hook in `FIELD_HOOKS`.
- Apply on a field just added is enabled and drops the field when it has no value.

## Checks

| Check | On | Result |
|---|---|---|
| Device, filter, list, patch, security, OneDrive, remote, admin, fleet, software, organization, guard and locale suites | branch with `main` merged | 10,323 passed, 1 todo, 0 failed (638 files) |
| `pnpm pre-pr` | same | 57 passed, 0 failed, 0 skipped |
| Web typecheck | final tip | clean |
| `devices/list`, toolbar, Groups menu, label guard, `shared`, `filters`, Patch compliance | final tip | 2451 passed, 0 failed (152 files) |
| API contract tests | before `main` was merged; no API changes here | 9466 passed, 3 skipped, 0 failed (284 files) |

`pre-pr` and the 10,323 were run before the last merge of `main`; the two "final tip" rows after it. An earlier run of the whole `devices` folder hit my own time limit and is not counted.

**Seen red**

- Against the old code: 12 of the new list and link tests, and the 4 tests for reading a damaged filter. The new bar and preset suites failed at import, because the modules did not exist yet, so their tests were not each seen failing on their own.
- Before their fix: 6 tests for four reviewer findings. The test for the Update confirmation was red with its effect switched off.
- The label guard: red when the preset was given an unlabelled inline field. Its own cases also found a hole in its first version, which skipped a bar whose first prop was `fields`.

## Review

One in-session reviewer subagent, by reading only. Six findings, all handled: four fixed with tests (a held filter released too early; a hold lost on an organization switch; an added row rewriting a filter; a malformed entry that could crash Advanced), the stale locale baseline pruned (35 entries), and one missing test added. The PR comment has the detail.

## Refused calls

None. The PR and both comments were posted by REST at the first attempt.

## Not verified

- A real API or database, and the Playwright E2E suite.
- CI on the PR: not looked at after opening.
- The full web and API unit suites, the integration suites and an API typecheck: left to CI.
- Security, OneDrive, vendor updates, fleet, software, quarantine and remote launcher lists in a browser: suites only.
- The translations by native speakers.

## Decisions for the owner

1. **A held filter with a condition without a value:** changes to other rows in Advanced wait until that condition gets a value or is removed. The other choice, applying them at once, would show more rows than the link asked for.
2. **A damaged rule cannot be taken as it is shown.** The person must change a row or clear it; there is no "use the rest" button.
3. **Organization switch on Patches:** a held filter that names a site or device is replaced by a neutral unreadable one. The next list holds, but the original conditions are gone from the link.
4. **When a list fails to load,** Save as group stays unavailable with "Wait until the list shows this filter".
5. **Doubled conditions on a catalog field that takes no "any of"** are no longer merged into one, as the shared bar already ruled.

## Private notes

None.
