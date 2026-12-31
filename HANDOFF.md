# Handoff: page leftovers

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/settings/connected-apps` | F2: who authorized an app | fixed | Column "Authorized by", the question before Revoke and the message after it |
| 2 | `/reports/templates` | F11: opened template not in the address | fixed | `#template=<id>` |
| 3 | `/reports` | SF3: active tab lost | was fixed already | `reports/ReportsList.tsx`, `useHashState(parseReportsListHash)` and `usePageHistory()` |
| 3 | `/devices/posture` | SF3: window and opened product | was fixed already | `devices/FleetPostureReport.tsx`, the window and the open list are read from and written to the hash |
| 4 | `/devices/time` | SF4: organization and site are text | was fixed already | Links in `devices/time/TimeDeviceList.tsx` and `DomainGroupView.tsx`. Changed here: a link only for a reader who may open the record |
| 4 | `/logs` | SF4: names are text | fixed | Site is a link now; device and organization were links already (`DeviceCell`). The page shows no user |
| 4 | `/devices/posture` | SF4: names are text | was fixed already | Links in `FleetPostureReport.tsx` (section and remote-access finding). Changed here: a link only for a reader who may open the record |
| 4 | `/reports` | SF4: names are text | fixed | The organization under Covers, on both tabs (`reports/CoversCell.tsx`) |
| 4 | `/reports/templates` | SF4: names are text | left | Nothing to link: names appear only as choices in form fields |
| 5 | `/settings/connected-apps` | SF5: header by hand | was fixed already | `PageHeader` in `pages/settings/connected-apps.astro` |
| 5 | `/reports` | SF5 | was fixed already | `PageHeader` in `ReportsList.tsx` |
| 5 | `/reports/templates` | SF5 | was fixed already | `PageHeader` in `ReportTemplates.tsx` |
| 5 | `/devices/posture` | SF5 | was fixed already | `PageHeader` in `FleetPostureReport.tsx` |
| 5 | `/devices/time` | SF5 | was fixed already | `PageHeader` in `FleetTimeSyncReport.tsx` |
| 5 | `/logs` | SF5 | was fixed already | `PageHeader` in `LogSearch.tsx` |
| 5 | `/audit` | SF5 | was fixed already | `PageHeader` in `AuditLogViewer.tsx` |
| 5 | `/analytics` | SF5 | was fixed already | `PageHeader` in `AnalyticsPage.tsx` |
| 6 | `/analytics` | SF6: sources in the error | fixed | "Unable to load: Service levels" instead of "sla" |
| 6 | `/devices/posture` | SF6: categories, headers of the file | was fixed already | `FleetPostureReport.tsx`, and its test in German |
| 6 | `/logs` | SF6: level, category, headers of the file | fixed | The table was translated already; the file is now too. Column order and ISO times stay |
| 6 | `/reports/templates` | SF6: default range, text of a saved report | fixed | |
| 7 | `/reports/templates` | SF9: Back or reload with changes does not ask | fixed | |

No pull request was opened, as ordered. Branch: `fix/page-leftovers`.

## Release note

Connected apps now shows who authorized each app, and says who loses access before you revoke one. An opened report template has its own link, and leaving it with changed options asks first.

## Decisions for the owner

- `components/logs/**` is not in the brief's list of owned files, but findings 4 to 6 name `/logs`. I changed `LogSearch.tsx`.
- The question before Revoke names up to 5 people. Above that, or when the server did not name everyone, it gives the number.
- Level and category in the log file are translated with the headers. A script that reads "error" from this file in a non-English session must use the new words. I found no test or doc that fixes the old ones.
- Cancel rewrites the address in place, so after open and Cancel one Back step does nothing visible.
- A link to a saved report of another organization does not open while a different one is chosen. The note says that this can be the reason, and the link is kept when the organization is switched.
- A link looks through at most 20 pages of saved reports.

## Needs the API

Nothing.

## Left

- An address that is typed under "Email addresses" of a template dialog but not added is not counted as a change, so leaving does not ask about it. The text lives in `reports/TemplateDeliveryFields.tsx`, outside the brief's files.
- `components/scripts/ScriptScope.tsx` has its own copy of the check in the new `hooks/useOpensRecords.ts`; they could be one.

## Look at in a browser

- `/settings/connected-apps` as a partner admin: an app with more than two people ("+N", opens in place), one nobody uses, Revoke on each. Also at 390 px.
- `/reports/templates`: open Hardware Lifecycle, then Back, Forward. Change an option, then Back (Keep, then Back again; then Discard), and reload.
- `/reports/templates#template=ar_aging` (opens) and `#template=nope` (note above the cards).
- `/reports`, both tabs: the organization under Covers.
- `/logs` with results: the site link, and the CSV in a language other than English.
- `/analytics` with one failing read, in a language other than English.

## Review

Review run: in-session reviewer subagent. It named no blocker and 8 findings.
- Fixed: Back after Keep left the page; Back closed the form while the report was being sent; the link was lost on an organization switch (two findings); another message on the page stopped the search for a linked report; missing tests.
- Not changed: the Back step after Cancel (see Decisions), the typed address (see Left).

## Checks

After merging the newest `origin/main` (after the last code change):
- Web tests that read the source from disk: 195 of 195 files, run together with `components/reports` and the connected apps tests: 318 files, 5262 passed, 1 todo.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (includes the web and docs typechecks).

Before that merge (since then only one test file changed on this branch):
- `components/reports`, `settings`, `logs`, `analytics`, `audit`, `devices/time`, `devices/FleetPosture*`, `shared`, `lib/__tests__`, `lib/i18n`, `locales`: 670 files, 10140 passed, 1 todo.
- `components/devices`: 416 files, 7098 passed.
- `eslint src`: clean. `astro check`: 0 errors.

Seen red against the old source, for the expected reason: 10 tests for the links, the log file and the analytics sources; 12 for the connected apps; the template link, reload, failed-create and card-text tests. In the first red run of the template file, the tests after the first timeout failed only as a consequence; the reload, failed-create and card-text tests were then run alone and seen red. "Does not ask on the way to the report that was made" passes on the old source too (it guards the new question). Of the tests added after the review, three were seen red against the code before those fixes (link kept on an organization switch, Back while the form is being sent, Back after Keep); the others passed there already and only cover the behaviour.

Browser: Chromium against the dev server with stubbed API answers. Open, Back, Forward, Back with changes, Keep, Back again, Discard, both links, and the connected apps at 390, 1024 and 1280 px (no sideways scroll, Revoke visible).

Docs: `features/mcp-server.mdx` now describes the column. Playwright specs: none uses a changed control; `report-series.spec.ts` and `business-reports.spec.ts` open templates through unchanged test ids and were not run.

Refused calls: none.

## Not verified

- No run against a real API or database; no Playwright suite.
- Safari and Firefox history behaviour.
- The other pages at the three widths (only connected apps was measured).
- The translations were not read by native speakers.
- The full web, API and agent suites (left to CI).

Private notes for the orchestrator: none.

## Pull request text

Title: `fix(web): who authorized a connected app, links to report templates, and names on four pages`

## Summary

- **Connected apps** names who authorized each app (sortable, "+N" for the rest). The question before Revoke says who loses access, the message after it how many people must authorize the app again.
- **Report templates**: the opened template is in the address (`#template=<id>`). Back closes the dialog and stays on the page; Back or a reload with changed options asks first. A link that cannot be opened says so. The default range and the text of a saved report are translated.
- **Names**: the organization on `/reports` and the site on `/logs` lead to their records. On these pages, `/devices/time` and `/devices/posture`, a name is a link for a reader who may open the record.
- **Words**: the log export uses the reader's language for headers, level and category (order and ISO times unchanged); the analytics error names what could not be loaded.

## Linked Issues

Refs #15009, #14998, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** a few web pages (connected apps, reports, logs, analytics)

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [x] Manual testing: Chromium with stubbed API answers (template dialog history, connected apps at 390, 1024 and 1280 px)

After merging the newest `origin/main` (after the last code change):
- Web tests that read the source from disk: 195 of 195 files, run together with `components/reports` and the connected apps tests: 318 files, 5262 passed, 1 todo.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (includes the web and docs typechecks).

Before that merge (since then only one test file changed on this branch):
- `components/reports`, `settings`, `logs`, `analytics`, `audit`, `devices/time`, `devices/FleetPosture*`, `shared`, `lib/__tests__`, `lib/i18n`, `locales`: 670 files, 10140 passed, 1 todo.
- `components/devices`: 416 files, 7098 passed.
- `eslint src`: clean. `astro check`: 0 errors.

UI statement: no new page. Changed: list pages and one settings list. Shared parts used: `SortableTh`, `UserLink`, `EntityLink`, `ConfirmDialog`, `Dialog`, `useDiscardGuard`, `useUnsavedGuard`, `useHashState`, `usePageHistory`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun.

Settings statement: no setting is added; places configured before and after: unchanged.

**Not verified:** no run against a real API, Playwright specs not run, Safari and Firefox not tried. Full web, API and agent suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDaNMQTCMDMmTTMEqC
