# Handoff: the device record, filters stay and empty lists answer the question

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 2 | Device Overview, state card, tickets | rules 5, 6: "3 open tickets" opened every ticket | fixed | `DeviceOverviewState.tsx` opens `#tickets&ticketStatus=group-open`, the statuses that were counted |
| 2 | Device Overview, state card, alerts | rules 5, 6: "2 open alerts" opens the whole history | needs the API | left, needs the API: the number counts active and acknowledged together, and `GET /devices/:id/alerts` takes one status |
| 2 | Devices list and cards, attention pill, tickets | rules 5, 6: same as above | fixed | `deviceAttentionCounts.tsx`, only the address of the ticket number |
| 2 | Devices list and cards, attention pill, alerts | rules 5, 6: "2 critical" opens the whole history | needs the API | left, needs the API: the number is one severity over two statuses; `alertSeverity=critical` alone would add the closed ones |
| 2 | Device Overview, activity feed | rule 6: another alert number than the tab, at most 50 | fixed | `DeviceActivityFeed.tsx` reads `GET /devices/:id/tab-counts`, the number on the Alerts tab, and says "open alerts"; its link stays `#alerts` for the reason above |
| 2 | Device record, Alerts tab | rule 6: `suppressed` is not offered | fixed | offered with `alerts:read`, because only `GET /alerts` takes that status |
| 2 | Device record, Alerts tab | rule 6: one choice "open" | needs the API | `GET /devices/:id/alerts` takes one status at a time |
| 18 | Device record, Activities | rule 12: filters lost on reload | fixed | search, category, source, result and page stand in the address |
| 18 | Device record, Activities, categories "Policy" and "Monitoring" | rule 12, found on the way: the request is refused | needs the API | not new. The page sends `config_policy` and `monitor`; `routes/devices/events.ts` accepts `policy` and `monitoring`, which would match other actions. The filters now stay on the page beside the error, so the choice can be taken back |
| 18 | Device record, Change history | rule 12: filters lost on reload | fixed | type and action stand in the address |
| 18 | Device record, Event log | rule 12: filters lost on reload | fixed | level, category, source, both times and page stand in the address; a link with source and time goes on working |
| 18 | Device record, all three tabs, changing the tab | rule 12: the keys leave the address with the tab | left | needs three lines in `DeviceDetails.tsx`, which is not part of this package; see "What the next waves must know" |
| 24 | Device record, Anomalies | rule 15: "No open anomalies" under every filter | fixed | one sentence for each filter; "within baseline" only under "Open" |
| 24 | Device record, Anomalies | rule 15: 25 (3 on the small card) without saying so | fixed | says "The newest 25 anomalies are shown. There are more." |
| 24 | Device record, Playbook history | rule 15: 50 without saying so | fixed | same kind of line |
| 24 | Device record, AI Tasks | rule 15: 50 without saying so | fixed | same kind of line, from `nextCursor` |

Nothing was fixed already: every named place was still as described at `edf514efbf`.

Branch: `fix/device-record-filters`, from `origin/fix/shared-parts-joined-15` at `edf514efbf`. No pull request was opened, as asked; its text is below.

## What was asked and where it stands

- Finding 2, web part: done. Alert numbers keep their address, as decided.
- Finding 18: done in the three tabs. The record's own list of keys for each tab is for the owner of `DeviceDetails.tsx`.
- Finding 24: done.
- No pull request, no comment, no change under `apps/api`, `packages/` or `components/shared`.

## Deviations

1. `components/devices/list/deviceColumns.ported.test.tsx` is not under "Yours". It asserts the address of the ticket number, so its one expectation changed with it.
2. In the Event log the two times are now sent as moments (ISO), not as the bare local text of the field. Otherwise an address would mean other rows for a colleague in another time zone.
3. The source field of the Event log is the shared `SearchBox`: it waits a moment after the last key instead of reading on every key. The source is still matched whole, because that is what the route does.
4. An error no longer replaces the whole tab in Activities and Event log. The filters stay, because an address can name one that the server refuses.
5. The selects of Activities got names for screen readers ("Category", "Source").
6. In the anomalies list a resolved row is replaced by the next older one when the list was cut.
7. The first commit ("WIP: …") has no attribution lines. It was already pushed, and its history was not rewritten.

## What to look at in a browser

Not done here. Widths to check for each filter bar: 390, 1024 and 1280 px.

1. Device with open and closed tickets: on the Overview press "N open tickets". The Tickets tab stands on "Open" and lists N.
2. Same device on the Devices list (table and cards): press the ticket number. Same result.
3. Device with one active and one acknowledged alert: the Overview card, the activity feed and the Alerts tab all say 2.
4. Device with a suppressed alert, as a user who may read alerts: Alerts tab, status "Suppressed" lists it. As a user without `alerts:read`: the choice is missing, and the address `#alerts&alertStatus=suppressed` shows a sentence.
5. Activities, device with more than 50 entries: set category, source, result and a search, reload, and send the address to another window. The same rows stand there. Page 2 survives a reload; another filter goes back to page 1.
6. Activities, category "Policy": an error stands under the filters, and "All" brings the rows back.
7. Change history: set both filters, reload.
8. Event log: set level, source and both times, reload. Type a year slowly in the time field; nothing typed is lost.
9. Event log from a reliability factor with two sources: the banner names both. Change the level: the banner goes, both sources and the window stay, also after a reload. Back shows the link again.
10. Anomalies, device without any: "Open", "Recently closed" and "All" each say something else. Device with more than 25: the line at the end.
11. Playbook history and AI Tasks with more than 50 entries: the line at the end.

## What the next waves must know

- `useTabFilters` has three new tabs. In `DeviceDetails.tsx` (not changed) the record should know their keys, so that they leave the address with the tab:
  - entry `eventlog`: `hashKeys: ["from", "to", "source", ...TAB_FILTER_KEYS.eventlog],`
  - entry `activities`: `hashKeys: TAB_FILTER_KEYS.activities,`
  - entry `change-history`: `hashKeys: TAB_FILTER_KEYS["change-history"],`

  Until then the keys stay behind another tab's name, a link copied there carries them, and pressing the open tab does not clear its filters. Add a test that changes the tab.
- `DeviceOverviewState` calls `onOpenTab` only with `"alerts"` now; the ticket number is a `HashLink`. The caller needs no change.
- `tabPageWanted` in `useTabFilters.ts` reads a page number from an address.
- The Event log keeps several sources in one value (`logSource`), parted by a line break.
- For the API: an "open" choice for alerts (active and acknowledged) on `GET /devices/:id/alerts`, and the two category names of `GET /devices/:id/events`.
- `CustomFieldValueImportStep.selection.test.tsx` is unstable when the machine is busy, on the base branch too.
- Not changed, seen on the way: editing the text of a link with several sources searches for that whole text as one source. Activities with category "Maintenance" looks for actions that start with `maintenance.`.

## Decisions for the owner

1. **Open alerts.** `GET /alerts` already takes several statuses and a device, but asks for `alerts:read`. Recommendation: let `GET /devices/:id/alerts` take `open`, so that the numbers open their rows for everybody who sees them.
2. **Categories of Activities.** Recommendation: accept `config_policy` and `monitor` in the route. Renaming them in the page would find other rows.
3. **Times in the Event log.** The fields are in the time of the browser, the rows in the time of the device, as before. Recommendation: a later package reads the fields in the time of the device, as the Alerts tab does.

## Release note

On a device, the filters of Activities, Change history and Event log now stay after a reload and travel with a copied link. Ticket numbers open exactly the open tickets, suppressed alerts can be filtered, and shortened lists say that there are more entries.

## Pull request text

Title: `Keep the filters of the device record in the address, and let each list answer its filter`

```markdown
## Summary

- The filters of Activities, Change history and Event log on a device stand in the address, so a reload and a sent link show the same rows. A link that comes with a source and a time goes on working, and Back returns to it.
- Ticket numbers on the device Overview and in the device lists open the open tickets. The activity feed shows the number of the Alerts tab. The Alerts tab offers the status "Suppressed" to people who may read alerts.
- Each filter of the anomalies list has its own sentence when it is empty, and the lists of anomalies, playbook runs and AI tasks say when there are more.

## Linked Issues

Refs #14905

Shipped here: the web part. Not shipped: the numbers of open alerts still open every alert, because the device route takes one status at a time; and `DeviceDetails.tsx` does not yet take the new keys out of the address when the tab changes.

## Merge Danger

**Door:** two-way

**Blast radius:** the device record and the ticket number in the device lists

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests. 35 were seen failing before the fix, and two more before the fixes that came out of the review. The test for Back was seen failing with the history entry taken out.
- [x] `npx vitest run --shard=1/2` and `--shard=2/2` over the named set (`src/components/devices`, `src/components/aiOperator`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every web test that reads source from disk, and the tests that name `useTabFilters`, `tab-counts` or `deviceEventLogLink`): 809 of 809 files ran; 14,395 tests passed, 1 failed, 1 todo. The failure, "leaves out a row whose tick was taken away…" in `CustomFieldValueImportStep.selection.test.tsx`, is an unstable test outside this change: the file passes on this branch alone and four times at once, and the same test fails on the base branch too (2 of 4 runs at once had a failure)
- [x] `astro check`: 0 errors
- [x] `pnpm pre-pr`: 67 passed, 1 failed. The failure is the typecheck of `@breeze/api`, which was ended for lack of memory in its tests half. No file of the API is changed here.

Left to CI: the API typecheck, the API suites, the rest of the web suite, integration and E2E suites.

### Not verified

- Nothing was looked at in a browser, neither the widths of 390, 1024 and 1280 px nor the layout of the two search fields.
- No Playwright spec names a control that changed; none was run.
- The translations were not read by native speakers.

## UI coherence (section 6)

- Page type: record page, existing tabs. No new page.
- Shared parts: `useTabFilters`, `SearchBox`, `HashLink`, `EntityLink`, `LoadErrorState`, `HistoryTable`.
- Hand-written parts added: 0 tables, 0 overlays, 0 tab strips, 0 search boxes, 0 formatters. Two hand-written search fields became `SearchBox`.
- New nouns: none.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] This PR changes lists and filters in `apps/web`: the statement is above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbusZUM4tQRoEjrEidtK
```

## Review

Review run: in-session reviewer subagent. It read `git diff origin/fix/shared-parts-joined-15...HEAD` and ran nothing.

- Fixed: an Activities page past the end is left in one step; the activity feed stays when the count of alerts cannot be reached; a test for "Back returns to the link".
- Recorded above, not fixed: the two refused categories (API), the three lines in `DeviceDetails.tsx`, and editing the text of a link with several sources.
- No further findings that it considered real.

## Checks

| check | result |
|---|---|
| named web test set, final code, two shards | 809 of 809 files ran; 14,395 tests passed, 1 failed, 1 todo. The failure, "leaves out a row whose tick was taken away…" in `CustomFieldValueImportStep.selection.test.tsx`, is an unstable test outside this change: the file passes on this branch alone and four times at once, and the same test fails on the base branch too (2 of 4 runs at once had a failure) |
| the same set before the last fixes | 809 files: 806 passed, 3 failed; 9 tests failed. 8 were old expectations of the Event log link and Change history tests, adapted since. 1 was `CustomFieldValueImportStep.selection.test.tsx` ("after a change of the mapping, Import is off…"), which this package does not touch; it passed when run with five other files |
| `npx astro check`, before the review fixes | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 67 passed, 1 failed: `typecheck @breeze/api` was ended for lack of memory in its tests half (`tsconfig.tests.json`). Left to CI. It includes eslint and the web typecheck, both passed |
| API tests | not run, nothing under `apps/api` changed |
| docs search (`apps/docs/src/content/docs`) | no text names a changed control; nothing changed |
| Playwright specs (`e2e-tests`) | none names a changed control; none was run |

Of 3482 web test files, 809 are in the named set.

**Seen red:** 35 tests in 10 files before the implementation (each new test for its own missing behaviour; in the anomalies file also older tests, because the list now asks for one row more). After the review: "keeps the feed when the number of open alerts cannot be reached" and "goes back from a page past the end to the last one". "returns to the link by one step back after several edits" passed at once; it failed when the history entry was taken out on purpose, which was undone.

**Refused calls:** none.

**Not verified:** everything in "What to look at in a browser"; the API typecheck; the translations by native speakers; the whole web suite, the API, integration and E2E suites.

## Closed or open

- **2**: **open**. The numbers of open alerts (Overview card, attention pill, activity feed) still open all alerts, and the Alerts tab has no choice "open"; both need the API.
- **18**: **open**. The filters stay after a reload and in a sent link on all three tabs; the three lines in `DeviceDetails.tsx` that take the keys out of the address with the tab are missing, and two categories of Activities are refused by the API.
- **24**: **closed**.
