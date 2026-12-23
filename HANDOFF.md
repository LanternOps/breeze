# Handoff: tickets, time and pages

- **PR:** #15127, https://github.com/LanternOps/breeze/pull/15127
- **Branch:** `fix/tickets-time-and-pages`, base `main`
- **Premise:** both hold. `GET /tickets` takes `page` and `limit` and answers a total; `POST /time-entries` takes a start and an end.
- **Findings:** every finding the brief names was still present on fresh `origin/main`.

## Each point

| Point | State | Note |
|---|---|---|
| Ticket F1, date in Log time | done | see "Start time" |
| Timesheet F2, Log time in the header | done | own sheet only: the API logs only for the caller |
| Ticket F6, what is missing | done | an empty part price now counts as missing; before, it was saved as 0 |
| Ticket F10, number of entries and the rest | done | newest 5, then 20 more per press |
| Ticket F4, "Set rate" opens week and technician | done | the answer gained `day` and `technicianId`, both optional |
| Timesheet F3, ticket and organization | done | the answer gained `orgName`; tested for a person who may not see that ticket |
| Timesheet F5, Select all for a day and the week | done | approvers only; at most 200 at once, which the page says |
| Timesheet F6, Edit on an approved entry | done | off, with the reason, for a person whose Save would be refused |
| Timesheet F7, reasons in words | done | |
| Timesheet F8, dates and labels | done | one entry left the `no-locale-date-time` baseline |
| Queue F1, pages | done | the page is not in the URL, see "Decisions" |
| Queue F6, Select all and the selection | done | the selection stays over pages |
| Queue F12, open checklist steps | done | counts selected tickets on other pages too |
| Queue F13, Dismiss asks | done | |
| Queue F14, Apply says what is missing | done | also over 100 tickets, and while a change runs |
| Ticket F7, one way to delete | done | the time entry had it already; the part and the step now have it |
| Ticket F8, unassign | done | More, "Unassign" with the person's name |
| Ticket F9, move says where to | done | |

## Start time of an entry for an earlier day

The timesheet decides the day of an entry by the UTC day of its start. The form uses that rule and the person's own day together:

- The entry starts at **noon in the person's time zone**.
- Where noon falls on another UTC day (for example Auckland in summer), it starts at the first moment that the person's day and the timesheet's day share.
- A long entry starts earlier, so that it ends by the person's midnight and not in the future, as far as the shared day allows.
- An entry for **today** ends now, as before. When the timesheet lists it under another day, the form says so.

The rules are tested for every day of about two years, with both clock changes, in UTC, Denver, Auckland, Kiritimati and Pago Pago.

## Requests of the queue

| Action | Before | After |
|---|---|---|
| Opening | 1 list, 1 counts | 1 list, 1 counts |
| Turning a page | not possible | 1 list |
| Changing the page size | not possible | 1 list |
| Filter, search, sort or tab | 1 list | 1 list, for page 1 |
| Live update | 1 list, 1 counts | 1 list, 1 counts, for the page shown |

List counts after the change are asserted in `TicketsPage.pages.test.tsx`; the rest was read from the code. If a live update finds that the page no longer exists, one more list request reads the last page. The page size on opening is still 100.

## What a person sees differently

- Log time has a date, and is also on the timesheet with a choice of ticket.
- The queue has a pager with the total. "3 of 9" on an open ticket now counts the whole list.
- At the end of a page, Next on an open ticket is off and says that this is the last ticket on the page.
- "Select all" names how many tickets it takes. The bulk bar says how many selected tickets are not on this page.
- Questions before: closing tickets with open steps, dismissing an email, deleting a part or a step.
- The assignee's name is no longer a button where people cannot be chosen.
- When no answer came, the message says that the result is not known.

## Release note

**Tickets and time.** You can log time for an earlier day, and log it from the timesheet as well as from a ticket. The ticket queue now has pages, so every ticket can be reached, and a selection stays while you turn pages. Approvers can select a whole day or week on the timesheet, where each entry now names its ticket and organization. Closing several tickets warns about open checklist steps, and dismissing an email or deleting a part or checklist step asks first.

## Review

One in-session reviewer subagent, which ran no tests. It found 13 points, none critical. 12 were fixed as proposed or close to it, with tests for most. For the thirteenth (day tests in several time zones only ran locally) no CI step was added; the test itself now sets each zone.

Not changed: a checklist step whose delete is answered by a page that is not from the API is still reported as failed, not as "not known".

## Checks

| Check | Result |
|---|---|
| Tickets and time components (`src/components/tickets`, `src/components/time`) | 57 files, 1,338 passed |
| Timesheet and Log time tests under `TZ=America/Denver`, `Pacific/Auckland`, `UTC` (before the review fixes) | 109 passed in each |
| Day rules, in five time zones in every run | passed (part of the first row) |
| Guards (`src/lib/__tests__`) | 51 files, 833 passed, 1 todo |
| `src/locales`, `src/lib/i18n` | 975 passed |
| API services and routes touched | 14 files, 816 passed |
| API contract suites (`npx vitest run contract`) | 284 files, 9,467 passed, 3 skipped |
| Integration on real Postgres: `ticketTimeReadPermission`, `time-entries-rls` | 2 files, 14 passed |
| ESLint, API and web | passed |
| `astro check` | 5,473 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory on this machine, twice |
| API typecheck in parts | source and the four changed test files pass; **the other API tests are left to CI** |

The unit suites for the wider set of invoice and time services, run after group 1, gave 24 files and 1,107 passed.

## Seen red

- Every new behaviour test failed first for its own reason, with these exceptions: "Log time is not offered without the right" and "closing tickets without open steps does not ask" describe what already held; the integration test for the organization name was not seen red on a real database (its unit counterpart was); the tests that the workbench reports its step counts and that the queue uses them were written with or after the fix.
- Before the change, two quick presses on Log time really sent two requests.
- The first version of the page tests used wrong test ids. They were corrected and seen red again before the code was written.

## Refused calls

None was refused. One was changed on the way: the comment `@strix-security review` was sent as exactly that text, but GitHub shows it with the standard "Generated by Claude Code" footer below it. **Check that the review started**; if not, post the comment again by hand.

## Not verified

- No browser run on a real stack; nobody looked at the layout.
- The whole API unit suite, the whole web suite, the other integration suites and E2E: left to CI.
- Translations were not read by native speakers.
- The integration tests ran after group 1, before `main` was merged. The API code of this branch did not change after them.
- The full API typecheck; CI runs it.

## Decisions for the owner

1. **The page is not in the URL.** Rule 12 asks for it. But the tab and most filters are not in the URL either and were to be left alone, so page 3 in a link would open page 3 of another list. It should come together with queue F3 to F5.
2. **The page size on opening stays 100** and is not remembered. Offered: 10, 25, 50, 100.
3. **j and k stay on the page shown**; they do not turn the page.
4. **An empty part price is refused**; zero has to be typed.
5. **The timesheet requires a ticket.** Time without a ticket never reaches an invoice.
6. **Edit on an approved entry is shown but off, with the reason**, as rule 9 and the finding ask, instead of hidden.

## For the orchestrator

- One private note for the orchestrator: `apps/api/src/services/timeEntryService.ts`
- One private note for the orchestrator: `packages/shared/src/validators/timeEntries.ts`
