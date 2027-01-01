| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/` | P1 names are plain text | fixed | Recent activity: the person opens their row in Users, the target opens its page (`RecentActivity.tsx`). Organization names in alerts, offline devices, device groups and recently viewed are links only for who may open them |
| 2 | `/logs` | P1 names are plain text | fixed | Device and site were links already (`LogSearch.tsx`, column `device`). The organization is now text for a person who may not open it |
| 3 | `/partner` | P1 names are plain text | fixed | Cards and billing table were links already (`PartnerDashboard.tsx:249`, `:308`). Organization and site in the device list are now text for a person who may not open them (`devices/list/deviceColumnCells.tsx`, `OwnerName`) |
| 4 | `/devices/posture` | P1 names are plain text | fixed | Section titles and the remote-access note were right (`FleetPostureReport.tsx:470`, `:483`). Its opened lists use the same device list as row 3 |
| 5 | `/devices/time`, list and "By domain" | P1 names are plain text | fixed | List and domain view were right (`TimeDeviceList.tsx:71`, `:77`; `DomainGroupView.tsx:70`). The organization named in the filter bar is now a link too |
| 6 | `/analytics` | P1 names are plain text | fixed | Storage runway: the site is now a link; organization and site are text for a person who may not open them |
| 7 | `/`, recent activity | P2 does not say whose it is | needs the API | The answer of `GET /audit-logs/logs` has no organization id (`apps/api/src/routes/auditLogs.ts`, `toFullEntry`) |
| 8 | `/audit`, audit trail | P2 does not say whose it is | needs the API | Same file: none of the list answers carries the id. Line to add in `toFullEntry` and `flattenEntry`: `orgId: log.orgId` |
| 9 | `/`, recently viewed | P2 does not say whose it is | fixed for devices | Tickets, alerts and sites are remembered in the browser without an organization: left |
| 10 | `/`, alerts, offline devices, device groups | P2 does not say whose it is | was fixed already | `AlertsFeed.tsx:277`, `FleetStatusCard.tsx:150`, `DashboardGroupsCard.tsx:199` |
| 11 | `/logs` | P2 does not say whose it is | fixed | Rows and the site filter were right. New: saved searches are named with their organization, and the CSV file has an Organization column |
| 12 | `/partner` | P2 does not say whose it is | was fixed already | Every card, billing row and device row names the organization |
| 13 | `/devices/posture` | P2 does not say whose it is | was fixed already | One section per organization (`FleetPostureReport.tsx:483`) |
| 14 | `/devices/time` | P2 does not say whose it is | fixed | Rows were right (`TimeDeviceList.tsx:71`). New: the site filter says "Site · Organization" |
| 15 | `/analytics` | P2 does not say whose it is | fixed | The SLA card names the organization. Storage runway and the agreement picker did already |
| 16 | `/` | P3 header by hand | was fixed already | `DashboardPage.tsx:209` |
| 17 | `/logs` | P3 header by hand | was fixed already | `LogSearch.tsx:465` |
| 18 | `/partner` | P3 header by hand | was fixed already | `PartnerDashboard.tsx:151` |
| 19 | `/devices/posture` | P3 header by hand | was fixed already | `FleetPostureReport.tsx:289` |
| 20 | `/devices/time` | P3 header by hand | was fixed already | `FleetTimeSyncReport.tsx:350` |
| 21 | `/analytics` | P3 header by hand | was fixed already | `AnalyticsPage.tsx:1344` |
| 22 | `/` | P4 English words | fixed | The title and reason of a card that did not load were English in every language (`lib/errorMessages.ts`, used only by the dashboard) |
| 23 | `/logs` | P4 English words | fixed, one part needs the API | Level, category and file headers were right (`LogSearch.tsx:359`, `:360`, `exportCsv`). New: no browser text such as "Failed to fetch" in an error. A reason that the server sends is still shown in English |
| 24 | `/partner` | P4 English words | fixed | No browser text in the error |
| 25 | `/devices/posture` | P4 English words | fixed, one part left | Categories and file headers were right (`FleetPostureReport.tsx:236`, `:238`). New: the error of the report. Left: the file exported from an opened device list holds raw status codes, as every device list export does |
| 26 | `/devices/time` | P4 English words | needs the API | The page was right. The evidence files are written by the server with fixed English headers (`apps/api/src/services/timeSync/exports.ts`) |
| 27 | `/analytics` | P4 English words | fixed, one part needs the API | The sources in an error were right (`AnalyticsPage.tsx:991`). New: the title of the weekly trend card and the errors of the query builder. A reason that the server sends to the query builder is still shown in English |
| 28 | `/reports/**` | all | left | report pages are changed elsewhere |

# Handoff: fix/insight-pages-rest

- Branch `fix/insight-pages-rest`, on `origin/fix/shared-parts-joined-7` (`8e49eda164`).
- No pull request was opened, as the brief says. Text below under "Pull request text".
- Nothing was changed under `apps/api`, `packages/` or `components/shared`.

## What was asked and where it stands

1. Names are links for who may open them: done on all six pages.
2. A row says whose it is: done where the browser has the id; the audit entries need the API.
3. `PageHeader`: nothing was left to do.
4. English words: done for what the web app writes itself; what the server writes is left.

## Readers of the files

No program in this repository reads `fleet-logs-*.csv` or `fleet-posture-*.csv`. The new Organization column of the log file stands last and only while all organizations are in view, so the order of the other columns did not change.

## Deviations

- The organization and site cells are part of the device list that every page uses (`components/devices/list/deviceColumnCells.tsx`). The change therefore reaches `/devices` and every other page with that list.
- `GET /analytics/executive-summary` sends its one title in English. The page translates exactly that title and shows any other as sent.
- Long names in Recent activity are now cut short with the full name in the title, because a link does not wrap.

## What the shared parts lack

`components/shared/list/DeviceCell.tsx` can draw the organization only as a link or not at all. Line to change there: `id={opens.org ? device.orgId! : ''}` with `const opens = useOpensRecords();`. Until then `LogSearch.tsx` writes the name itself for a person who may not open it, and can drop that afterwards.

## What to look at in a browser

Data for all steps: two organizations with a site and a device each. "Restricted person": a partner user with the permission to read devices, alerts and audit, but not organizations, sites or users.

1. `/` with all organizations: in Recent activity press the person, then a device. Needs one change made by a person and one made by an agent; the agent's name is no link.
2. `/` at 390 px: an activity entry about an alert with a long title. The table scrolls inside its own box, the page does not.
3. `/` with all organizations, after opening a device: "Pick up where you left off" names the organization below the device. Choose one organization: the line is gone.
4. `/` in German with the API stopped: the cards give their reason in German.
5. `/logs` with all organizations and a saved search in each: the list says "Name · Organization". Export the CSV: the last column is Organization. Choose one organization: both are gone.
6. `/devices/time#orgId=<id>` with all organizations: the organization in the filter bar is a link.
7. `/devices/time` at 390 px with long site and organization names: the site filter does not push the page sideways.
8. `/analytics#sla` with one agreement: the card names its organization. With two agreements of two organizations: change the agreement and watch that the name and the figures change together.
9. `/analytics#capacity` with a volume that fills up: organization and site open their pages.
10. `/analytics` in another language: the title of the weekly trend card is translated.
11. `/devices/posture` in another language with the API stopped: the error is translated and Retry works.
12. Steps 1, 3, 5, 9 and the device list on `/partner` or `/devices` as the restricted person: the same names, as text.

## Checks

| check | result |
|---|---|
| Web tests: `components/{dashboard,logs,partner,analytics,devices,shared}`, `stores`, `lib`, `locales`, every test that reads the source from disk, and every test that draws a device list | 1,177 of 1,178 files passed; 20,524 tests passed, 1 todo, 1 failed |
| The one that failed: `CustomFieldValueImportStep.selection.test.tsx`, "sends every row with a found device when nothing was changed" | ran about 5 seconds in the full run, then failed; passed 3 of 3 times on its own (22 tests). This branch does not change the file or the component. The cause was not looked into |
| `pnpm pre-pr`, after the last code change | 65 passed, 0 failed, 0 skipped. It includes lint and `astro check` for the web app |
| Documentation search for changed controls | no text that is wrong now |
| Playwright specs | none uses a control that changed; none was run |
| API tests | not run, nothing changed there |

An earlier `pre-pr` failed on one type in a new test file; it was fixed and the run repeated.

Seen red first: the new tests for names on the dashboard, the error texts, saved searches, the log file, the time filter, storage runway, the SLA card and the device list cells. Other new tests passed at once and only guard what was right already, such as a deleted device, an activity entry by an agent, the organization links that already worked, a reason that the server sends, and a late failure of a replaced search. The `max-w-72` on the site filter has no test.

## Review

Review run: in-session reviewer subagent. It reported nine findings.

- Fixed: long names widened the activity table; the SLA card could name the next organization beside the former figures; the site filter had no largest width; site links in the device list for a person who may not open them; the Spanish texts used the informal form; the Portuguese trend title was ambiguous; two missing tests.
- Left: audit entries without an organization (needs the API); storage runway and the agreement picker also name the organization while only one is in view (it was so before).

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px comes from the classes only.
- The translations were not read by native speakers.
- The full web and API suites are left to CI.

Refused calls: none.

## What the next waves must know

- A test that draws the device list and expects organization or site links must sign a person in with a partner token, otherwise the names are text.
- `getErrorMessage` and `getErrorTitle` now answer in the language of the page.

## Decisions for the owner

1. Should the audit answers carry the organization id? **Recommend yes**: one field in `routes/auditLogs.ts`; the web part is then small, and it closes point 2 for the audit trail and recent activity.
2. Should the evidence files of `/devices/time` stay in English? **Recommend yes**: evidence is compared over time and between people, so a fixed header is an advantage.
3. Should exported device lists hold words instead of codes? **Recommend a separate package**: it changes the file of every device list.

## Release note

Names of people, devices, organizations and sites on the dashboard, log search, analytics, posture, time and partner pages now open their records for everyone who may open them. With all organizations in view, saved log searches, exported logs, the SLA card, recently viewed devices and the site filter of the time page also say which organization they belong to.

## Pull request text

fix(web): names, organizations and translated errors on the dashboard, log, posture, time, analytics and partner pages

```
## Summary

Finishes four points on `/`, `/logs`, `/partner`, `/devices/posture`, `/devices/time` and `/analytics`. Web only.

- **Names open their records.** In Recent activity the person opens their row in Users and the target its page. In the storage runway the site opens its page, and so does the organization in the filter bar of the time report. Organization and site names are links for a person who may open them, and text otherwise. This is also in the cells of the shared device list, so it reaches every page with that list.
- **Rows say whose they are while all organizations are in view:** saved log searches, the exported log file (new last column), the SLA card, recently viewed devices and the site filter of the time report. Entries of the audit trail and of recent activity are not part of this: the API does not send their organization.
- **Texts in the language of the page.** Dashboard cards, the posture report, the log search, the partner page and the query builder no longer show the web app's fixed English or the browser's own error text. The title of the weekly trend card is translated. New texts are in all 8 locales.

`PageHeader` was already used on all six pages.

## Linked Issues

Refs #14998, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the six pages above, and the organization and site cells of every device list

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- Web tests of the changed folders, `components/shared`, `stores`, `lib`, `locales`, every test that reads the source from disk and every test that draws a device list: 1,177 of 1,178 files, 20,524 tests passed. One test in `CustomFieldValueImportStep.selection.test.tsx`, which this branch does not touch, failed in the full run and passed 3 of 3 times on its own.
- `pnpm pre-pr`: 65 passed, 0 failed, 0 skipped.

**Not verified**
- Not looked at in a browser. Playwright specs were not run; none uses a control that changed.
- Translations were not read by native speakers.
- The full web and API suites are left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: no new page, list or overlay. Shared parts used: `EntityLink`, `UserLink`, `useOpensRecords`, `nameWithOrg`, `LoadErrorState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXEnKU2JrHmBdT2MuiD
```

## Each point in one word

1. Names are plain text: **closed**
2. A row does not say whose it is: **open**, entries of the audit trail and of recent activity need the organization id from the API, and recently viewed tickets, alerts and sites are remembered without one.
3. Page header by hand: **closed**
4. English words: **open**, what the server writes is still English (reasons in errors on `/logs` and `/analytics`, the evidence files of `/devices/time`), and the file exported from an opened list on `/devices/posture` holds raw status codes.
