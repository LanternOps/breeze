# Handoff, round 2: tickets, time and pages

- **PR:** #15127, https://github.com/LanternOps/breeze/pull/15127
- **Branch:** `fix/tickets-time-and-pages`, base `main`, tip `eedfdeb8d6`
- No application code under `apps/api` or `packages/` changed. One API test changed, as asked in the addition.

## Each point

| Point | State | Note |
|---|---|---|
| 1, a long entry is billed in the next period | done | start and end both stay on the day; too long is refused with the longest length |
| 2, a day typed by hand | done | one year ago up to today; judged when the field is left, or on Save |
| 3, Select all while a page loads | done | page, page size, tab, filter, search (also while it is being typed) and sort; also the key x |
| 4, the form open over midnight | done | an open form shows the new day within half a minute, and Save uses the present moment |
| 5, the time of an earlier day | done | shown, and the start can be changed |
| 6, more than 24 hours | done | for today too |
| 7, the ticket search | done | marks closed and resolved tickets; says when more than the first 10 match |
| 8, filters clear the selection | done | all five |
| 9, tick of an edited entry; no answer | done | the day is still opened and read again, but not marked |
| 10, tests | done | each named break was made on purpose and turned at least one test red |
| Addition, exact comparisons in API tests | done | see below |

## Start and end of an entry for an earlier day

Local time, with UTC in brackets. January and July 2026.

| Zone | Month | 30 min | 4 h | 8 h | 12 h | Longest |
|---|---|---|---|---|---|---|
| America/Los_Angeles | January | 12:00–12:30 (20:00–20:30Z) | 11:45–15:45 (19:45–23:45Z) | 07:45–15:45 (15:45–23:45Z) | 03:45–15:45 (11:45–23:45Z) | 15 h 59 min |
| America/Los_Angeles | July | 12:00–12:30 (19:00–19:30Z) | 12:00–16:00 (19:00–23:00Z) | 08:45–16:45 (15:45–23:45Z) | 04:45–16:45 (11:45–23:45Z) | 16 h 59 min |
| America/New_York | January | 12:00–12:30 (17:00–17:30Z) | 12:00–16:00 (17:00–21:00Z) | 10:45–18:45 (15:45–23:45Z) | 06:45–18:45 (11:45–23:45Z) | 18 h 59 min |
| America/New_York | July | 12:00–12:30 (16:00–16:30Z) | 12:00–16:00 (16:00–20:00Z) | 11:45–19:45 (15:45–23:45Z) | 07:45–19:45 (11:45–23:45Z) | 19 h 59 min |
| Europe/London | January | 12:00–12:30 (12:00–12:30Z) | 12:00–16:00 (12:00–16:00Z) | 12:00–20:00 (12:00–20:00Z) | 11:45–23:45 (11:45–23:45Z) | 23 h 59 min |
| Europe/London | July | 12:00–12:30 (11:00–11:30Z) | 12:00–16:00 (11:00–15:00Z) | 12:00–20:00 (11:00–19:00Z) | 11:45–23:45 (10:45–22:45Z) | 22 h 59 min |
| Europe/Berlin | January | 12:00–12:30 (11:00–11:30Z) | 12:00–16:00 (11:00–15:00Z) | 12:00–20:00 (11:00–19:00Z) | 11:45–23:45 (10:45–22:45Z) | 22 h 59 min |
| Europe/Berlin | July | 12:00–12:30 (10:00–10:30Z) | 12:00–16:00 (10:00–14:00Z) | 12:00–20:00 (10:00–18:00Z) | 11:45–23:45 (09:45–21:45Z) | 21 h 59 min |
| Pacific/Auckland | January | 13:00–13:30 (00:00–00:30Z) | 13:00–17:00 (00:00–04:00Z) | 13:00–21:00 (00:00–08:00Z) | refused | 10 h 59 min |
| Pacific/Auckland | July | 12:00–12:30 (00:00–00:30Z) | 12:00–16:00 (00:00–04:00Z) | 12:00–20:00 (00:00–08:00Z) | refused | 11 h 59 min |

"Refused" is what the form proposes by itself. In Auckland a person can still log 12 hours by choosing the start; the form then says on which days the timesheet and the invoices have the entry.

## The addition: exact comparisons in API tests

- Case (f) of `assemblyBlockedByCurrency.integration.test.ts` now names `day` and `technicianId`, with the start and the technician that the test itself created.
- The search under `apps/api/src` found no other test that compares real `missingRate` rows, time entry rows or the timesheet answer exactly. The others compare ids, counts or a part of the row, or use rows they made up themselves.
- The test stack started. That file passed with four related ones: 5 files, 32 tests.

## What a person sees differently, compared with round 1

- Log time shows the day in words, a start for an earlier day, and "Will be saved as 8:00 to 12:00".
- It says so when a length does not fit on the day, and when the start or the end puts the entry on another day.
- While the queue loads another page or filter, the boxes, Select all, Apply and Delete are off, with the reason.
- Delete and the question on closing say how many tickets are not on this page.

## Release note

Replaces the time part of the first round's note:

**Tickets and time.** You can log time for a day up to one year back, from a ticket or from the timesheet. The form shows the time it will save, and you can change the start. An entry for an earlier day stays on that day on the timesheet and on the invoice.

## Review

One in-session reviewer subagent read the new web commits and ran no tests. It found 9 points, 2 medium and 7 low, and 4 gaps in the tests. All 9 points were fixed. The 4 gaps are closed: the empty day, today picked by hand and zones with part hours are tested, and so are years of five digits.

## Checks

| Check | Result |
|---|---|
| Tickets and time components (`src/components/tickets`, `src/components/time`) | 57 files, 1,408 passed |
| Time components and Log time under `TZ=America/Denver`, `Pacific/Auckland`, `UTC` | 208 passed in each |
| Day rules: start and end, every day of about two years, 15 min / 4 / 8 / 12 h | passed in the five time zones and two more with part hours (in the first row) |
| Guards (`src/lib/__tests__`) | 51 files, 834 passed, 1 todo |
| `src/locales`, `src/lib/i18n` | 50 files, 966 passed |
| Integration on real Postgres: `assemblyBlockedByCurrency`, `hourBlockAssemblyHold`, `ticketApproval.readers`, `ticketTimeReadPermission`, `time-entries-rls` | 5 files, 32 passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory on this machine. The same check passes in CI (`Type Check`) |
| CI on the last commit | all jobs that ran passed: 79 passed, 29 skipped, none failed; with the full typecheck, all 4 web, 8 API and 16 integration shards |

## Seen red

- 60 tests failed before the first fixes and 7 before the review fixes, each for its own reason.
- Case (f) was reported red in CI for the first round. It was not run here before the change.
- Tests that guard what already worked were not red first. For those of point 10, each break was made on purpose instead.

## Refused calls

None. The comment `@strix-security review` was sent as exactly that text; GitHub again shows it with the "Generated by Claude Code" footer below it. **Check that the review started.**

## Not verified

- No browser run on a real stack; nobody looked at the layout. How real browsers report a half-typed time or date is assumed, not tried.
- The whole API and web suites, the full API typecheck and the other integration suites ran only in CI, where they passed. Playwright E2E was not run here.
- The API contract suites were not run again, because no API code changed.
- Translations were not read by native speakers.
- `main` moved again after the last push. It merges without conflict, but that newer state was not tested.

## Decisions for the owner

1. **A chosen start may leave the day.** It is said, not refused, as the brief asks. An end in the future is refused.
2. **A long entry starts on a quarter of an hour**, for example 7:45 in Los Angeles instead of 7:59. So up to 15 minutes at the end of the shared part stay free.
3. **An entry of today is still not moved.** It ends when it is saved. In the evening west of Greenwich it can stand on the next day of the timesheet and of the invoices; the form says both.
4. **Closing several tickets without open steps still does not ask**, also when some are on another page.
5. **Resolved tickets are marked in the search too**, with their own word.
