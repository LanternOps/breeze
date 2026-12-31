# Handoff: Reports, list, series, templates and results

Branch: `fix/report-pages-second`. Pull request: none, as the brief asks. The text for it is below.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /reports | F6, portal report without Edit and Delete | fixed | The row says why; the actions stay in the menu, disabled, with the reason. See "Needs the API". |
| 2 | /reports | F8, no search, filter, sort | fixed | Type and schedule are asked of the server, so they cover all reports. Search and sorting cover the loaded rows, and the page says so when there are more. |
| 3 | /reports | F10, Delete asks in a browser window | fixed | Shared question; it keeps the report it was opened for. |
| 4 | /reports | F11, icons instead of the menu | fixed | Reports and multi-org reports. |
| 5 | /reports | F12, spinner over the page | fixed | The list stays while it is read again. |
| 6 | /reports | F13, tabs by hand | fixed | `OverflowTabs`; Recent runs is `#runs`; Back leads to the tab before. |
| 7 | /reports/series/[id] | F1, "saved" too early | fixed | The failed part is named, and the next try repeats only that part. |
| 8 | /reports/series/[id] | F2, no Run now, state, way to the organizations | fixed | The same list of organizations as in the reports list. |
| 9 | /reports/[id]/edit | F1, two ways of saving | fixed | Contacts are saved with the report on Save, and the form says so. A contact that fails is named and tried again alone. |
| 10 | /reports/[id]/edit | F2, Save disabled without a reason | fixed | |
| 11 | /reports/[id]/edit | F3, no runs, Generate, Delete | fixed | The last five runs, each a link to the run. |
| 12 | /reports/templates | F1, Alert Summary severity | was fixed already | `ReportTemplates.builderCopy.test.tsx`: "stores its severity where the report reads it". |
| 13 | /reports/templates | F2, saved options not used | fixed | Also the options that no dialog shows. Schedule details and recipients are not copied; sites stay with their organization. |
| 14 | /reports/templates | F3, "Create custom template" | was fixed already | The button reads "New report" (`reports.reportTemplates.newReport`), with a test in `builderCopy`. |
| 15 | /reports/templates | F4, two cards promise too much | was fixed already | Card texts in `ReportTemplates.tsx`, test "promise only what the report holds". |
| 16 | /reports/templates | F5, Executive Summary made at once | fixed | It asks when it runs and who gets it, like the others. |
| 17 | /reports/templates | F6, blank template gone | fixed | Saved reports have their own section. |
| 18 | /reports/templates | F7, only 50 shown | fixed | "Showing 50 of N" and Load more. |
| 19 | /reports/templates | F8, no search and filter | fixed | Search and type, over the templates and the loaded saved reports. Not in the address. |
| 20 | /reports/templates | F9, card without actions | fixed | The menu of the reports list. |
| 21 | /reports/templates | F11, template not in the address | left | Stopped at the size limit. |
| 22 | /reports/templates | F12, dialogs by hand | fixed | Shared `Dialog`; Escape and Cancel ask when something was changed. |
| 23 | /reports/adhoc | F4, "Save as template" | was fixed already | Neither the control nor its text is in `ReportBuilder.tsx`. |
| 24 | /reports/adhoc | F5, result without search, sort, filter | left | Stopped at the size limit. All rows are in the browser, so it needs no API. |
| 25 | /reports/adhoc | F7, buttons without a name | fixed | |
| 26 | /reports/builder | F1, "Compliance" checks no policy | was fixed already | The description says "No policy is checked." (W1/W2, on main). |
| 27 | /reports/builder | F2, "Save as template" does nothing | was fixed already | The control is gone (W1/W2). |
| 28 | /reports/builder | F3, several formats | was fixed already | `ReportBuilder.tsx` holds one `format`. |
| 29 | /reports/builder | F4, preview does not say of how many | was fixed already | `ReportLivePreview.tsx`: "First 5 of 37 rows." |
| 30 | /reports/builder | F5, time zone of the run time | fixed | It says whose time zone counts, not its name. See "Needs the API". |
| 31 | /reports/builder | F6, no Cancel | fixed | Cancel leads to the reports; on the ad-hoc page nothing is saved, so there is none. |
| 32 | /reports/builder | F7, contacts only after saving | fixed | If a contact fails, the page of the new report opens, so that no second one is made. |
| 33 | /reports/builder | F9, last day of the month | fixed | Stored as day 31, which the scheduler already moves to the last day of a shorter month. |
| 34 | /reports/builder | F10, one form at two addresses | fixed | `/reports/builder` redirects to `/reports/new`; its entry in `palettePages.ts` is merged. |
| 35 | /reports/builder | SF8, "Patches" and "Activity" | was fixed already | `BUILDER_REPORT_TYPES` in `builderReportConfig.ts` has neither. |
| 36 | /reports/builder | SF9, unsaved edits lost | fixed | The form was fixed already; the template dialogs are new. Leaving by browser Back or reload with a template dialog open does not ask. |

## Round 2
The reviewer's verdict, as given: "merge after fixes". Points 13 and 14 came later, from the browser.

| # | point | result |
|---|---|---|
| 1 | Contacts changed while a save runs | fixed: the whole form is locked while a save runs, also the options above it and the template dialogs. |
| 2 | Second report after a lost answer | fixed: the page says that the report may have been created and links to the list (new tab). The button stays off until the person says that the report is not there. Also for multi-org reports and the templates. |
| 3 | Creation from a template | fixed: it uses the code and the messages of the form. "Saved" comes after the contacts; a failed contact is named with the reason. |
| 4 | More than 50 contacts | fixed: pages of 100, one after the other, up to 1,000; at the limit the page says so. Everyone who already receives the report is always shown in the report form, also when the contacts cannot be read. |
| 5 | Lost answer to the PUT of the targets | fixed: after a failed or lost answer the organizations are sent in any case. The same fault existed for a single contact and is fixed too. |
| 6 | A stored day as a number | fixed: numbers and texts are read on both edit pages. An unknown day or time is shown and saved as it was. |
| 7 | Load more after a failed filter | fixed: a failed filter leaves no rows of the former one and no Load more; the error and the filter stay. |
| 8 | Series rows | fixed: Edit, Pause, Transfer and Delete follow the permissions of the routes, with the reason. Also the buttons per organization, and Save on the page of the multi-org report. |
| 9 | Copy of a posture report | fixed: the dialog says to how many sites the copy is limited. A performance report without a period says "Last 30 days". |
| 10 | Time zone sentence | fixed: organization, then your company, then UTC. |
| 11 | Missing tests | added: the redirect, and at least one for each point. A repeat after a failed contact was there already (`ReportBuilder.delivery.test.tsx`, "names the contact that failed, and tries only that one again"); new is the repeat after a lost answer. |
| 12 | Two messages after a 403 | fixed: one translated sentence each for the preview, Generate now and the ad-hoc report. On the edit page a refused preview and a refused Generate now are two requests, so each still has its own message. |
| 13 | Two styles of heads | fixed: normal letters, as in the shared `ListTable`. Also in Recent runs. |
| 14 | Colour of the fixed head, "Last Generated" centred | fixed: the fixed head has the colour of its row, opaque. "Last Generated" was centred because it broke into two lines; it is on the left now. |

No point was left unchanged.

**Not covered**
- **Point 2 follows the brief: only an answer without an HTTP status counts as lost.** After a 504 from a proxy the report may exist too, but the page treats it as an ordinary error.
- **The recipients of one organization's copy of a multi-org report** (`SeriesChildRecipients.tsx`) are now read up to 1,000 as well, but that list does not say when the limit is reached.

## Needs the API
- **Time zone by name (30):** `GET /reports/:id` does not return the zone a schedule runs in.
- **A key for a repeated creation (round 2, point 2):** `POST /reports` has none, so the page can only warn.
- **Portal reports (1):** the server refuses a change only while the organization's portal shows reports. The answers do not say whether it does, so the menus disable the actions for every portal report. The edit page leaves Save to the server.
- **Search and sort over all reports (2):** `GET /reports` has no search or sort parameter.

## Decisions for the owner
- **Size.** The brief stops at about 2,500 changed lines. The branch has about 4,240 without locale files (3,150 added, 1,090 removed), tests and docs included. The first round went past the limit to finish the templates page, then left 21 and 24; round 2 added the rest.
- **Should a copy of a saved report also copy its recipients?** Now it does not. I recommend keeping it so: a copy should not send to customers unasked.
- **Should the ad-hoc result get column filters, or only search and sorting (24)?** I recommend search and sorting.
- `/reports/builder` answers with a permanent redirect (301).

## Pull request text

Title: `fix(web): report pages say what happens, keep what was typed, and can be searched`

```
Refs #14998, #14905

Second pass over the report pages. Web only.

- **Reports list:** search, filters by type and schedule, sortable columns, a row menu, and Delete with the shared question. The list stays on screen after an action. An action that is not available says why.
- **Multi-org report:** actions follow the permissions and say why one is not available. "Saved" comes after the report and its organizations are saved. The page lists the organizations, with Run now.
- **Report form:** contacts are saved with the report, also a new one, and all of them can be chosen (up to 1,000). Nothing can change while a save runs. When the answer to a creation is lost, the page says that the report may exist. A stored day or time that the form does not know is kept. A failed contact is named and tried again alone. The form says whose time zone counts, offers the last day of the month, and says why Save is disabled.
- **Edit page:** the last runs, Generate now and Delete.
- **Templates:** saved reports have their own section with "Showing N of M", search, a type filter and a menu. A copy has the options the report was saved with. Executive Summary asks when it runs and who gets it. The dialogs ask before they discard changes.
- **Ad-hoc report:** the back link and the page buttons have names.
- `/reports/builder` redirects to `/reports/new`.

Left out: a link to an opened template, and search and sorting in the ad-hoc result.

## Evidence
- `npx vitest run src/components/reports`: 999 passed
- `npx vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/lib/palette src/components/devices/pageFilterFieldLabels.test.tsx`: 3756 passed, 1 todo
- `pnpm pre-pr`: 62 passed, 0 failed (includes lint and `astro check` for the web app)

## Not verified
- After the last changes no page was looked at in a browser.
- The Playwright page object and two specs were adapted to the row menus and not run.
- The whole web suite and the API suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFkeY58pSR4RzaMLhs
```

## Review summary
Round 1. Review run: in-session reviewer subagent. It read the diff and ran nothing. It gave 11 findings:
- **Fixed, with a test seen red first:** an option taken back in a copied SLA report came back (ticket subjects included); an action that ended after a filter change read the list with the old filter; Save was offered on a report that cannot be changed; a copy made in the form kept the sites of another organization; Load more could skip a report after a delete; an ended session could lead to a second report; contact ticks were stored for a one-time report; Back did not lead to the Recent runs tab; old builder keys were copied.
- **Fixed without a test of its own:** Load more during a refresh (the button is now disabled then).
- **Not fixed:** the lock of portal reports, see "Needs the API".

## Checks
All on the last commit, which contains the newest `origin/main`.

| check | result |
|---|---|
| `src/components/reports` | 122 files, 999 passed |
| `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `src/lib/palette*`, `pageFilterFieldLabels` | 216 files, 3756 passed, 1 todo |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped; with lint and `astro check` of the web app |
| Docs search for changed controls | `features/reports.mdx` changed: row menus, search and filters, day 31, contacts saved with the report |

**Seen red first:** series (4), form and contacts (15), reports list (9), templates (9), ad-hoc names (2), review findings (8, after mistakes in two of the tests were corrected; those two were then seen red with the fix taken out).
**Seen red first in round 2:** 28 cases, each before its fix. `readOrgContacts.test.ts` failed only because its module did not exist yet. The redirect test was seen red by changing the target for a moment. **Not seen red:** the ad-hoc refusal (point 12), written after the fix.
**Not seen red on their own (round 1):** `reportActions.test.tsx` and the first tests of `ReportEditPage.actions.test.tsx` were written together with the code.

**Refused calls:** none.

## NOT verified
- No page was opened in a browser here. For points 13 and 14 only the row of heads was drawn in Chromium with the compiled styles (1280 px, light and dark): one style, and the fixed head differs from its row by at most one step of colour.
- No second review of the changes of round 2.
- Playwright specs adapted, not run: `business-reports.spec.ts`, `report-series.spec.ts`, `pages/ReportsPage.ts`.
- Translations were written in the session, not read by a native speaker.
- API and whole web suites: left to CI. No contract test reads anything changed here.

## Pages to look at in a browser (390, 1024, 1280 px)
1. `/reports` with more than 50 reports: search, sort, both filters; the note under the list; the menu column while the table scrolls sideways.
2. `/reports` with a report visible in the customer portal: the reason in the row and in the menu.
3. `/reports#runs`, then Saved Reports, then Back.
4. `/reports/series/[id]`: the organizations below the form.
5. `/reports/[id]/edit`: the run card, Generate now while the name has unsaved text, Delete in the menu.
6. `/reports/new`, Monthly: last day of the month, the time zone line, the contacts.
7. `/reports/templates` with a saved report named like a template; "Use template" on it; Escape after a change; Executive Summary.
8. `/reports/builder` leads to `/reports/new`.
9. Round 2, `/reports` at 1280 px: the row of heads, light and dark.
10. Round 2, `/reports/new` with the network cut before Save: the warning above the buttons, the link and "It isn't there, continue".
11. Round 2, a slow network: the form while Save runs.
12. Round 2, "Use template" on a posture report that is limited to sites.

## Release note
Reports can be searched, filtered and sorted, multi-org reports show their organizations, and contacts can be chosen while a report is made.
