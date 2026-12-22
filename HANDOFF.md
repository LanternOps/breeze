# Handoff: script run dialog advanced filter

- PR: #14962, https://github.com/LanternOps/breeze/pull/14962 (open, not merged; base `main`)
- Branch: `fix/script-run-dialog-filter`, `origin/main` merged in, no force-push

## Answers

**Read used.** `POST /devices/query`: it takes a condition group, organization and site scope, and returns an exact total. Search, status and operating system go in the same condition group; the site goes in `scope.siteIds`. The organization is the script's, else the caller's pin, else the one the console is on, as for the unfiltered list. No API change.

**Places that mount the dialog.** `ScriptsPage`, `ScriptExecutionsPage` ("Run again") and `DeviceScriptHistory` ("Run again" on a device). None passes `devices`, so all three had the fault and all three get the fix from the dialog itself.

**Other uses of `useFilterPreview` / `FilterBuilder`.** None has the same fault, so no other dialog was changed:

| Place | What it does |
|---|---|
| `DeviceTargetSelector` (automations, flows, deployments, sweeps, reports) | Devices, groups and filter are separate modes. The filter is saved as the target and is never shown beside a list it should narrow. The preview shows the server's total. |
| `DeviceGroupFormDialog` | The rule and the static device picker are separate group types. The preview shows the server's total. |
| `DeviceFilterBar` (`AlertsPage`) | Hands its filter to the page. How `AlertsPage` applies it was not reviewed. |

Seen in passing, not changed: `DeviceTargetSelector` pins its device list to the `orgId` it is given, but its filter preview follows the console's organization, so the preview count can be for another organization than the target.

## Review

One in-session reviewer subagent: 7 findings, 5 fixed, 2 left (see Decisions). Summary is a comment on the PR.

## Checks

| Check | Result |
|---|---|
| scripts, filters, hooks, `lib/deviceList` suites | 962 passed |
| devices suite, two shards | 3162 + 2314 passed |
| guards (`src/lib/__tests__`), locales, i18n | 1735 passed, 1 todo |
| dialog and `useDeviceOptions` suites after the last code change | 93 passed |
| `pnpm pre-pr` (ESLint and `astro check` for web included) | 57 passed, 0 failed, 0 skipped |
| Full web, API and integration suites | left to CI; still queued when this was written |

The first three rows ran just before the last small change to `useFilteredDeviceOptions.ts` (reading the first page again when rows and total disagree) or, for the devices shards, across it. The fourth row and `pre-pr` ran after it.

**Seen red.** The first 13 new tests, all against the old dialog. Later tests, with their fix taken out: closing the filter with a search typed, list limits, rows and total disagreeing, a selected device that no longer exists. An earlier red run was discarded because a test helper, not the dialog, made 8 tests fail.

**Refused calls.** None.

## Not verified

- No browser run against a real stack. The tests use the real picker and builder with a fake server; each filtered request is parsed with `deviceListQuerySchema`.
- A selection of more than 500 devices. The server's limit of 500 targets per run is unchanged, and the dialog does not warn about it for ticked devices.
- One device leaving while another joins between two page reads: the total does not change, so the swap is not noticed.
- The translations were not read by native speakers.

## Decisions for the owner

1. **Incomplete condition.** The dialog blocks choosing and running until the condition is finished or Advanced Filters is closed, and says so. The alternative the brief allowed, treating it as no filter, was not taken. Opening Advanced Filters therefore pauses the list until a value is typed.
2. **Selected device while matches are still to load.** It reads "Not in the devices loaded so far", because the dialog cannot yet know whether it matches. It reads "Outside the filters" once everything is loaded.
3. **Select all drops devices outside the filter** that were ticked earlier, so that it selects exactly the matches.
4. **List limits.** 20 conditions and 3 levels, of which the dialog uses up to 4 conditions, and one level when the filter is "any condition". The builder lets a user go past them; the dialog then says so. Should the builder stop earlier?
5. **Software version without a version.** The shared rule calls it complete, so the server refuses it and the dialog shows that with Retry. Should the shared rule change? It is also used for device groups.
6. **Shared hook.** `useDeviceOptions` changed slightly for all its users: rows of another search count as stale while the search is debounced, and an aborted read's answer is ignored.
