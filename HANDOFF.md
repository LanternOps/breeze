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
- `/partner`, header on one organization: "Total devices" leaves it and says so; Deploy software is not offered.
- `/partner` as a user without `alerts:read`: "Not available", no alert links.
- `/partner` at 390, 1024 and 1280 px, also in Spanish and German.
- `/devices/posture`: open a product and tick a device; "Stale scans" list; Export while the report loads; the page and file in German.
- `/devices/time`: tick on two pages, resync, refresh; no ticks; a device without time data; an address with `#orgId=<id>`.

## Review

One in-session reviewer subagent, 8 findings.
- Fixed: script scope for a selection across organizations; the alert number that was a link; narrow tiles on the cards; the width of the sort select; two locale baselines.
- Needs the API: removed devices on `/devices/time`.
- Left: no byte-order mark in the CSV (no export in the repo has one), and category names on the device record (see below).

## Checks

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
- `ScriptPickerModal` and `useScriptRun` take `orgId: null`, for scripts of every organization. This is shared code; other callers are unchanged.

## Release note

The partner overview links its organizations and device counts, names the security score, and shows devices in the standard device list. Devices in the Fleet Posture report can be selected for scripts and deployments. Time commands are chosen in the Time Sync list itself.
