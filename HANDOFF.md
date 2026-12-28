# Handoff: partner overview, time synchronization, fleet posture

PR: #15515 (https://github.com/LanternOps/breeze/pull/15515), branch `fix/partner-and-device-time-pages-say-more`, target `main`, `Refs #14998, #14905`.

## Findings

| # | Finding | Result | Note |
|---|---|---|---|
| 1 | /partner F1 | fixed | Names open `/organizations/<id>`. "Add customer" is now "Manage organizations": no address opens the add form. |
| 2 | /partner F2 | fixed | The health value, its filter and its sort are gone; the server sends none. |
| 3 | /devices/time F4 | needs the API | `/time-status` sends no display name. |
| 4 | /partner F4 | fixed, one part needs the API | Device counts open their devices. "Open alerts" is a link, its number is not (see "Needs the API"). |
| 5 | /partner F5 | fixed | Shared device list. |
| 6 | /partner F6 | fixed | Shared device list. |
| 7 | /partner F7 | fixed | "Not available", with the reason, for a reader without `alerts:read`. |
| 8 | /partner F8 | fixed | "Security score", in 8 locales. |
| 9 | /partner F13 | fixed | Shared device list. |
| 10 | SF4 | fixed on `/partner`, `/devices/time`, `/devices/posture`; left elsewhere | `/`, `/logs` and the report pages belong to other changes. |
| 11 | /devices/posture F4 | fixed | Selection, all matching, Run script, Deploy software; also on the "Never scanned" and "Stale scans" lists. |
| 12 | /devices/time F2 | needs the API | The device list has no time projection. Selection is now in the rows; sorting and search are not. |
| 13 | /devices/time F3 | fixed | Ticks are in the rows, hold over pages, and one box ticks the page. |
| 14 | /partner F3 | fixed | `DeviceListView` over all organizations. |
| 15 | /devices/posture F5 | fixed | Reason in the title: still loading, or nothing to export. |
| 16 | /devices/time F6 | fixed | The commands give their reason; the organization choice is gone. |
| 17 | /devices/time F7 | fixed | The header chooses. An organization named by the address is shown and can be left. |
| 18 | /partner F11 | fixed | "Organization" and "Partner overview", in 8 locales. |
| 19 | /partner F14 | fixed | Shown as `n/100`. |
| 20 | SF6 | fixed on `/devices/posture`; left elsewhere | `/analytics`, `/logs`, `/reports/adhoc` and `/reports/templates` belong to other changes. |

None was fixed already on `main`.

## Needs the API

- `/time-status`: a display name for each row (finding 3).
- `POST /devices/query`: a projection with the time status (finding 12).
- `/partner/dashboard` leaves out open alerts of removed devices, and `GET /alerts` lists them. With one definition the number can be the link (finding 4).
- `/time-status` lists removed devices and does not say so. A command to one is refused, and the page shows the refusal.

## Look at in a browser

- `/partner`, header on all organizations: cards, counts, security score sort, device list with two devices ticked.
- `/partner`, header on one organization: "Total devices", "Open alerts" and "View open alerts" are buttons that leave it and say so; "N devices match" under a filter agrees with the list; Deploy software is not offered.
- `/partner` as a user without `alerts:read`: "Not available", no alert links.
- `/partner` at 390, 1024 and 1280 px, also in Spanish and German.
- `/devices/posture`: open a product and tick a device; "Stale scans" list; Export while the report loads; the page and file in German.
- `/devices/time`: tick on two pages, resync, refresh (the ticks go, the outcomes stay); the question before the timezone command; no ticks; a device without time data; an address with `#orgId=<id>`.

## Review

One in-session reviewer subagent, 8 findings.
- Fixed: script scope for a selection across organizations; the alert number that was a link; narrow tiles on the cards; the width of the sort select; two locale baselines.
- Needs the API: removed devices on `/devices/time`.
- Left: no byte-order mark in the CSV (no export in the repo has one), and category names on the device record (see below).

## Checks (round 1; those of round 2 are at the end)

On the merged tree:
- `pnpm pre-pr`: 59 passed, 0 failed, 0 skipped (includes eslint, `astro check` for web and docs, the contract checks it runs)
- `vitest run src/lib/i18n src/locales`: 990 passed
- `vitest run src/components/partner src/components/moneyRollupApproximate.test.tsx src/components/devices/time src/components/devices/FleetPosture src/components/devices/Script src/components/devices/useScript src/components/devices/list src/lib/__tests__`: 1937 passed, 1 todo

Before the last merge of `main`, after the last code change:
- `vitest run src/components/devices` (two shards): 6655 passed, 1 failed at the 5 s test limit while both shards ran (`list/DeviceListView.ported.test.tsx`). That file passes alone (98 passed) and in the later run above.
- `vitest run src/components/shared`: 1519 passed
- `src/lib/__tests__`, `src/lib/i18n`, `src/locales` with the partner tests: 1914 passed, 1 todo

Seen red before the change: 26 tests in the first round (partner 11, posture 5, time 10), then 2 for the review findings.

## Refused calls

None.

## Not verified

- No page was opened in a browser; the layout was reasoned from the classes.
- No Playwright spec uses a control that changed; none was run.
- The whole web suite, the API suites and the integration suites are left to CI.

## Decisions for the owner

- "Add customer" became "Manage organizations". Should `/organizations` get an address that opens its add form?
- The Management tab of a device still shows the English category names, because the device record was out of scope. The translated names (`devices:fleetPosture.categories`) are ready for it.
- `ScriptPickerModal` and `useScriptRun` take `orgId: null`, for scripts of every organization. This is shared code; other callers keep their scripts, and all of them now get the number of devices as a translated text.

## Release note

The partner overview links its organizations and device counts, names the security score, and shows devices in the standard device list. Devices in the Fleet Posture report can be selected for scripts and deployments. Time commands are chosen in the Time Sync list itself.

## Round 2

Points of the independent review of `4b2ff93844`. All seven held.

| # | Point | Result | Seen red first |
|---|---|---|---|
| 1 | Time commands reached ticked devices that had left the list | fixed: Refresh clears the ticks, the outcomes stay | yes: the count and the enabled commands stayed after a refresh |
| 2 | "Set timezone" for many devices without a question | fixed: `ConfirmDialog` with the number; both commands stop at the limit of the device list (500), said beside them | yes, 4 tests (one is an existing test that now confirms) |
| 3 | The dashboard was read for the organization of the header | fixed: `skipOrgIdInjection: true` | yes |
| 4 | Count, custom fields and groups of a list over all organizations | fixed in `listOptionsOrg.ts`, for every list with the scope `all` while the header names an organization | yes, 2 tests |
| 5 | Run script on "all matching", through to the POST | test added on `/partner`; the behaviour was right already | not by nature: seen red with the handler reduced to the rows a page had shown |
| 6 | Totals opened in a new tab showed one organization | fixed: with an organization in the header they are buttons without an address, also "View open alerts" in the page header | yes, 3 tests |
| 7 | English text in `useScriptRun` | fixed: `scriptPickerModal.runOnDevices`, plural, in 8 locales | yes, 2 tests |

**Point 4, other lists.** Lists pinned to an organization, and lists that follow the header (the Devices page), make the same reads as before; the tests that cover them are unchanged and pass. Three other lists have the scope `all` too and change with it while the header names an organization: quarantined devices, linked profiles, and the devices of a partner group. An existing test that expected the header's organization for such a list was changed to the new rule. The dialog that creates a group from the list chooses the owner as before.

**Checks**, after the last code change:
- `pnpm pre-pr`: 59 passed, 0 failed, 0 skipped (includes eslint, `astro check` for web and docs)
- `vitest run src/components/devices`: 6750 passed
- `vitest run src/components/partner src/components/admin src/components/organizations/record src/stores src/lib/__tests__ src/lib/i18n src/lib/deviceList src/locales src/components/shared`: 5387 passed, 1 todo
- A first run of the targeted tests had 1 failure in `DeviceDetails.hashNavigation.test.tsx` (the topology view did not appear in time). It passed alone and in the full run above.

**Not verified:** nothing was opened in a browser; no Playwright spec uses a changed control and none was run; the whole web suite, the API suites and the integration suites are left to CI. After the checks, `main` was merged once more (only new versions of container images); nothing was run again after it. No reviewer read round 2.

**Refused calls:** none.

**Docs:** `features/time-sync.mdx` now names Refresh, the question and the limit.
