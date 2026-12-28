# Handoff: alert groups, alert delivery and monitors, small page faults

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/alerts/correlations` | F7, older groups cannot be reached | needs the API | `GET /alerts/correlations` gives no page and no total. The page says that search and filters look only in the loaded groups. |
| 2 | `/alerts/correlations` | F9, no filter or search | fixed | Search by alert or device; filter by status, severity, organization; kept in the address. |
| 3 | `/alerts/correlations` | F11, the recorded answer is gone after a reload | needs the API | The list of groups does not return the recorded answer. |
| 4 | `/alerts/monitors` | F7, monitors cannot be attached from the list | fixed | A selection: fixed here, up to 50 at once. One monitor from its row was fixed already in #15477 (row action `attach` in `monitorListActions.tsx`). |
| 5 | `/alerts/monitors` | F9, recommended monitors use their own picker | fixed | They open the dialog that every monitor uses; the picker is removed. |
| 6 | `/alerts/correlations` | F14, English text | needs the API | Only the analysis that the server writes is left, on the page and in the note. |
| 7 | `/alerts` | F26, drawer: plain text for rule, users and monitor | fixed, one part left | Users link to their record. The monitor link says the monitor's name: was fixed already in #15477 (`AlertDeviceInfo.tsx`). Left: a rule without a monitor has no page of its own, so its name stays text beside the link to the policies. |
| 8 | `/alerts/[id]` | F15, the same on the page | fixed, one part left | As 7. |
| 9 | `/alerts/correlations` | F19, counts in the tiles are not links | fixed | "Groups" and "Grouped alerts" show what they count. The two percentages and reductions open no list and stay text. |
| 10 | `/alerts/delivery` | F15, no search for rules and policies | fixed | A search for each. No type filter: they have no type. |
| 11 | `/alerts` | F18, "Select all" takes one page | needs the API | The bulk route takes at most 100 ids, and the page size already goes to 100. More needs a bulk action by filter. |
| 12 | `/alerts` | F19, columns cannot be sorted | needs the API | `GET /alerts` has no sort parameter. Sorting one page in the browser would be wrong. |
| 13 | `/alerts/monitors/[id]` | F14, covered devices are plain tables | needs the API | See below. |
| 14 | `/alerts/monitors/[id]` | F15, those tables have no filter | needs the API | Comes with 13. |
| 15 | `/alerts` | F17, AI verdicts and organization | organization: fixed; verdicts: needs the API | The organization of the alert is a filter in the all-organizations view, also for alerts without a device. |
| 16 | `/alerts/[id]` | F16, drawn by hand | left | Larger than its label: the actions have to become record actions and the sections tabs, and about a dozen test files describe the present layout. `components/alerts/AlertDetailPage.tsx` stays in the baseline. |

## Every finding in one word

| # | result |
|---|---|
| 1 | needs the API |
| 2 | fixed |
| 3 | needs the API |
| 4 | fixed (one monitor from its row: was fixed already) |
| 5 | fixed |
| 6 | needs the API |
| 7 | fixed (monitor name: was fixed already; rule name: left) |
| 8 | fixed (monitor name: was fixed already; rule name: left) |
| 9 | fixed |
| 10 | fixed |
| 11 | needs the API |
| 12 | needs the API |
| 13 | needs the API |
| 14 | needs the API |
| 15 | fixed (organization); needs the API (AI verdicts) |
| 16 | left |

## Pull request

PR 15586: https://github.com/LanternOps/breeze/pull/15586

Branch `fix/alert-groups-and-delivery-pages-say-more`, base `main`, `Refs #14958, #14905`. Not merged.

## Needs the API

- **1:** paging and a total for `GET /alerts/correlations`; then search and filters there too.
- **3:** the recorded answer (wrong group, grouping dismissed) on each group of that list.
- **6:** the analysis as codes with values, or in the reader's language.
- **11:** a bulk action on alerts by filter, with a count to confirm.
- **12:** a sort parameter for `GET /alerts`.
- **13 and 14:** a device filter field for "covered by monitor". The shared device list can then show these devices, with its filters, selection and actions, and the count can open it.
- **15:** a parameter for the AI verdict on `GET /alerts`. Today there is only `hideAiNoise`.

## Look at in a browser

| Page | State |
|---|---|
| `/alerts/correlations` | Several groups of two organizations. Search, filter by organization, press both tiles, open a group, press Back. |
| `/alerts/delivery` | Some routing rules and escalation policies. Search in both sections; reload with a search in the address. |
| `/alerts/monitors` | Tick two monitors, then Attach: names, count, one toast. Tick monitors of two organizations: the reason stands in the dialog. Recommended strip: the same dialog. The bulk bar now has four buttons: look at 390 px. |
| `/alerts` | All organizations: Add filter, Organization. The severity counts change with it. |
| `/alerts` drawer and `/alerts/[id]` | An alert that a person acknowledged and resolved: both names are links. |

## Checks

| Command (in `apps/web`) | Result |
|---|---|
| `npx vitest run src/components/alerts` | 79 files, 885 passed |
| `npx vitest run src/components/monitoring` | 57 files, 855 passed |
| `npx vitest run src/components/shared` | 103 files, 1525 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales` | 107 files, 1856 passed, 1 todo |
| `npx vitest run src/components/devices/DeviceGroups src/components/devices/pageFilter src/components/remote` | 78 files, 1688 passed |
| `pnpm pre-pr` (repository root; with ESLint and astro check of the web app, and the typecheck of the docs) | 61 passed, 0 failed, 0 skipped |

All of them ran after the last code change. No typecheck of the API: nothing it reads changed. The contract suites of the API were not run, for the same reason. In the docs, the text about the correlations page (`features/ml-insights.mdx`) names the search, the filters and the tiles.

## Seen red

Each new behaviour had a failing test first. The reasons were that the control, link, text or request was missing:

- groups: 12 filter and tile tests, then 1 for a group without a status
- delivery: 8 of 9 search tests (the ninth, "offers no search while there is no rule", held from the start)
- monitors: 8 tests of the dialog for several, 4 of the recommended strip, 3 of the list and its actions; after the review 4 of the dialog and 1 of the list
- alerts: 3 of the organization filter, 1 of the organization switch, 2 of the user links; after the review 1 of the severity counts

"Is not offered while one organization is selected" held from the start, because an unknown field was refused before too.

## Review

Review run: in-session reviewer subagent. Six findings and one nit, all fixed:

1. Medium: a refused attach of several gave no reason. It now shows the server's sentence, and stops when the policy itself is refused.
2. Medium: the dialog of the recommended monitors closed when the list was read again. It stays.
3. Low: the dialog now offers a policy for all organizations only to people who can change one, and says so to the others.
4. Low: the severity counts were for a moment those of the former filter. They are cleared.
5. Low: "Members" of a group could differ from the tile. Both count the listed alerts.
6. Low: three states were offered that a group never has. They are gone, and a group without a state counts as open.
7. Nit: a comment without its code. Removed.

## Not verified

- Nothing was looked at in a browser; 390, 1024 and 1280 px were not measured.
- Playwright specs were not run. None uses a control that changed.
- The whole web and API unit suites and the integration suites are left to CI.
- Translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- **50 monitors at once.** The route takes one monitor for each request, so a selection is sent one after the other. A bulk route would allow more. Is 50 enough?
- **Monitors of different organizations** cannot be attached together. The dialog says so and does not split them into several policies.
- **Recommended strip:** it now follows `alerts:write`, the permission that the attach route asks for.
- **"Grouped alerts" and "Members"** count the alerts that are listed, not the number that the group reports.
- **A link with an organization filter** that is opened while another organization is selected shows no alerts and offers to clear the filter. It does not switch the organization.
- **Rule names (7, 8):** should a rule without a monitor get a page or a link to the rules that need conversion?

## Private notes

- One private note for the orchestrator: `apps/api/src/routes/alerts/correlations.ts`

## Release note

Alert groups, routing rules and escalation policies can be searched; alert groups can be filtered; several monitors can be attached to a configuration policy at once; and the alerts list can be filtered by organization, including alerts without a device.
