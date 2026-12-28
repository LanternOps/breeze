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

## Round 2

| Point | Result | Test |
|---|---|---|
| 1 | fixed. Stops at 401, 403, 429, no answer (also 502 to 504) and when the policy is gone; the rest is reported as not sent | `DeployMonitorDialog.several.test.tsx`: "a run that does not get to the end" |
| 2 | fixed. Progress bar with "Monitors done: 4 of 12"; Cancel stops after the running request, then the dialog says what was attached | same file: progress and cancel tests, "after a cancel during the check of a policy…" |
| 3 | fixed. The deleted monitor is named and the next one creates the policy | same file: "a new policy" |
| 4 | fixed. The policy is named, listed and selected; a repeat uses it | same file: "a new policy", "lists the policy under its real owner…" |
| 5 | fixed. Each reason stands with its names | same file: report tests |
| 6 | fixed | `DeployMonitorDialog.test.tsx` |
| 7 | fixed. Policies that cannot fit are left out, for one monitor as for several; `MonitorsListPage.test.tsx` corrected | `DeployMonitorDialog.test.tsx`, `DeployMonitorDialog.several.test.tsx`, `MonitorsListPage.test.tsx` |
| 8 | fixed. The former condition is back. A person who sees the strip but may not attach gets a disabled button with the reason | `MonitorsListPage.test.tsx` |
| 9 | fixed. Header, body and footer; "Attach to configuration policy" is the title, the menu entry and the button of the monitor page | the title in `DeployMonitorDialog.test.tsx`; the spacing by screenshot at 390 and 1280 px (no unit test can see it) |
| 10 | fixed. Loading, could not be loaded, or the id | `AlertFilterBar.test.tsx`: "the chip of the organization shows…" |
| 11 | fixed, for the list and for the counts. The text of the answer tells a refused site from a refused organization | `AlertsPage.siteFilter.test.tsx`: "with a filter on the organization too" |
| 12 | fixed. The badge of such a group shows the same state | `CorrelatedAlertGroups.filter.test.tsx`: "a group without a recorded status…" |
| 13 | fixed. A notice with Clear filters | same file: "a group the address opens" |
| 14 | fixed. A name is a link only when `GET /users` lists the person for this reader; until then, and when that read fails, it is the plain name. One more request, only when a name is there and the reader may read users | `AlertDetails.actorName.test.tsx`, `AlertDetailPage.actorName.test.tsx` |
| 15 | fixed. Singular in all languages; French says "Groupes affichés : 1 sur 5". Docs: `alerts.mdx`, `notifications.mdx`, `monitors.mdx`, `device-groups.mdx` | `CorrelatedAlertGroups.filter.test.tsx`, `attachWords.test.ts` |
| 16 | fixed. Each named line was taken out once, and at least one test failed | `DeployMonitorDialog.several.test.tsx`, `MonitorsListPage.test.tsx`, `AlertsPage.siteFilter.test.tsx`, `CorrelatedAlertGroups.filter.test.tsx` |

Every point held. `origin/main` had not moved, so there was nothing to merge.

**Seen red, and in which order.** For the attach dialog, the recommended strip and the alerts pages the code was written before its tests. The new tests were then run against the former files: 25 failed for the monitors, 14 for the alerts pages, each because the text, control or behaviour was missing. The tests for the findings of the review came before the code: 13 failed first.

**Review run: in-session reviewer subagent** (of the diff of round 2). Two medium, four low, three nits, all fixed:

1. Medium: after a Cancel during the check of a policy that was then refused, the next Attach sent nothing and closed the dialog.
2. Medium: French and Italian words were wrong when the smaller number was 1.
3. Low: a gateway error while a policy was created did not say that the policy may exist.
4. Low: the created policy could be listed under the wrong owner.
5. Low: the page did not read its list again after no answer or a deleted monitor.
6. Low: the chip of the organization read an error that other lists share.
7. Nits: one old name in the docs, a notice that a screen reader could miss, an unclear English sentence.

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
| `/alerts/correlations` | Several groups of two organizations. Search, filter by organization, press both tiles, open a group, press Back. Open `#q=…&group=…` with a search that hides the group: the notice with Clear filters. |
| `/alerts/delivery` | Some routing rules and escalation policies. Search in both sections; reload with a search in the address. |
| `/alerts/monitors` | Tick several monitors, then Attach: progress, Cancel in the middle, the report, a second press. Delete one of them in another tab first: it is named. Tick monitors of two organizations: the reason stands in the dialog. Recommended strip: the same dialog; with `devices:write` but without `alerts:write` its button is disabled with a reason. The bulk bar now has four buttons: look at 390 px. |
| `/alerts` | All organizations: Add filter, Organization. The severity counts change with it. With a site filter too, a site that is refused is named as the site. |
| `/alerts` drawer and `/alerts/[id]` | An alert that a person acknowledged and resolved: both names are links. As a user of the organization, with a technician of the partner: the plain name. |

## Checks

| Command (in `apps/web`) | Result |
|---|---|
| `npx vitest run src/components/alerts` | 902 passed |
| `npx vitest run src/components/monitoring` | 884 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1856 passed, 1 todo |
| `npx vitest run src/components/shared src/components/devices/DeviceGroups src/components/devices/pageFilter` | 1878 passed |
| `pnpm pre-pr` (repository root; with ESLint and astro check of the web app, and the typecheck of the docs) | 61 passed, 0 failed, 0 skipped |

All of them ran after the last code change. No typecheck of the API: nothing it reads changed. The contract suites of the API were not run, for the same reason. In the docs, the text about the correlations page (`features/ml-insights.mdx`) names the search, the filters and the tiles.

## Seen red (round 1)

Each new behaviour had a failing test first. The reasons were that the control, link, text or request was missing:

- groups: 12 filter and tile tests, then 1 for a group without a status
- delivery: 8 of 9 search tests (the ninth, "offers no search while there is no rule", held from the start)
- monitors: 8 tests of the dialog for several, 4 of the recommended strip, 3 of the list and its actions; after the review 4 of the dialog and 1 of the list
- alerts: 3 of the organization filter, 1 of the organization switch, 2 of the user links; after the review 1 of the severity counts

"Is not offered while one organization is selected" held from the start, because an unknown field was refused before too.

## Review (round 1)

Review run: in-session reviewer subagent. Six findings and one nit, all fixed:

1. Medium: a refused attach of several gave no reason. It now shows the server's sentence, and stops when the policy itself is refused.
2. Medium: the dialog of the recommended monitors closed when the list was read again. It stays.
3. Low: the dialog now offers a policy for all organizations only to people who can change one, and says so to the others.
4. Low: the severity counts were for a moment those of the former filter. They are cleared.
5. Low: "Members" of a group could differ from the tile. Both count the listed alerts.
6. Low: three states were offered that a group never has. They are gone, and a group without a state counts as open.
7. Nit: a comment without its code. Removed.

## Not verified

- In round 2 only the attach dialog was looked at in a browser, with made-up answers of the API, at 390 and 1280 px. The other changes of round 2 were not.
- Playwright specs were not run. None uses a control that changed.
- The whole web and API unit suites and the integration suites are left to CI.
- Translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- **50 monitors at once.** The route takes one monitor for each request, so a selection is sent one after the other. A bulk route would allow more. Is 50 enough?
- **Monitors of different organizations** cannot be attached together. The dialog says so and does not split them into several policies.
- **Recommended strip:** shown as before this PR (`devices:write`). The button in it asks for `alerts:write`, as the route does, and says so when it is missing.
- **A new policy whose first monitor was deleted:** the next one creates it. If that one belongs to all organizations, so does the policy; the dialog lists it that way.
- **"Deployed to" and "Not deployed"** stay as words for the state; the action is called attach everywhere.
- **"Grouped alerts" and "Members"** count the alerts that are listed, not the number that the group reports.
- **A link with an organization filter** that is opened while another organization is selected shows no alerts and offers to clear the filter. It does not switch the organization.
- **Rule names (7, 8):** should a rule without a monitor get a page or a link to the rules that need conversion?

## Private notes

- One private note for the orchestrator: `apps/api/src/routes/alerts/correlations.ts`

## Release note

Alert groups, routing rules and escalation policies can be searched; alert groups can be filtered; several monitors can be attached to a configuration policy at once, with progress and a list of what could not be attached; and the alerts list can be filtered by organization, including alerts without a device.
