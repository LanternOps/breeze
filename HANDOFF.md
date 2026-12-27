# Handoff: correct the start and end of a time entry on the timesheet

- **PR:** #15320, https://github.com/LanternOps/breeze/pull/15320 (branch `feat/timesheet-edit-times`, base `main`, tip `f3f2dd5075` after round 1, `fd800882a6` after round 2, `b6240454c0` after round 3, `ed4f10f1ca` after round 4). Not merged; no issue closed.
- **Premise:** holds. `PATCH /time-entries/:id` accepts `startedAt` and `endedAt`; the inline edit did not send them.

## Answers the brief asks for

- **Stop request:** `POST /time-entries/stop` takes only `description` and `isBillable`, no end. So the popover is unchanged, and the message after a run of more than 8 hours links to the entry: `/timesheet#week=<Monday>&entry=<id>`. The message stays until it is dismissed.
- **Time zone of the timesheet's days:** UTC. The form reads and writes UTC, says so, and names the times in the browser's own zone where that differs.
- **Limits:** `timeEntryStartProblem` and `timeEntryChangeProblem` in `packages/shared/src/constants/timeEntryLimits.ts`, which the shared validator and the API service use. An end in the future is not refused by the server, so the form does not refuse it either.
- **Seconds:** a time that was not changed keeps them, also when its day was changed. A typed time has none.

## Release note line

Timesheet: you can correct the start and end of your own time entries until they are approved or invoiced, so a forgotten timer no longer has to be deleted and logged again. After stopping a timer that ran for more than 8 hours, the message links to the entry. (Not seen in a browser: the layout of the new fields, the browser's date and time pickers, the marked entry behind the link, the long-timer message.)

## Review

Review run: in-session reviewer subagent. 13 points; the summary is a comment on the PR. All were acted on except one: "too long" stands beside the end also when only the start was moved, because it is about the pair.

## Checks

| Check | Result |
|---|---|
| web: `src/components/time`, `src/lib/timerActions*`, `src/components/tickets`, `src/components/layout/Header*`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 171 files, 3614 passed, 1 todo |
| API: `npx vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `astro check`, on the first commit | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change (ESLint web, typecheck web and docs, Node contracts) | 58 passed, 0 failed, 0 skipped |

**Seen red:** 56 of the first 64 new tests (missing fields, wrong message, placeholder values of the new module); the other 8 pin what must stay. Then 9 tests for the review points, before their fixes.

**Refused calls:** none.

## Not verified

- Nothing was seen in a browser.
- Translations were not read by native speakers.
- Full API unit suite, full web suite and integration suites: left to CI. CI results were not awaited. No API code changed, and `pre-pr` ran no API typecheck.

## Decisions for the owner

1. **UTC in the form.** The brief asks for the zone of the timesheet's days, which is UTC. Log time on the same page takes the start on the person's own clock. A person west or east of Greenwich therefore types local time in one form and UTC in the other. The form names both, but one zone for both would be clearer.
2. **Prepaid hours.** An entry taken from a block of prepaid hours still offers start and end, because the timesheet read does not say that it was. The server refuses, and the form shows that in words. Hiding the fields needs a new field in the API answer.
3. **Another week.** After a save the timesheet stays on the week on screen and the message says where the entry went. It could also go there, as Log time does.
4. **Small additions beyond the brief:** the edit form is off while it saves; the message for an invoiced entry on Edit no longer says "can't be deleted"; a link to an entry that is not in its week says so.

## Round 2

Start and end are now on the person's own clock, as in Log time. Where the text above speaks of UTC in the form, this section replaces it: under "Answers", the point about the time zone; under "Decisions for the owner", points 1 to 3 are decided. No conflict with the code was found.

**What changed**

- `entryTimes.ts` fills the fields with `localDayOf` and `clockTimeOf`. `instantAt(day, clock)` in `timeEntryDay.ts` is the one place that turns a day and a time into an instant; `entrySpan` uses it too.
- The text about UTC and the second line with the browser's zone are gone, with their keys in all 8 locales.
- Where the start falls on another timesheet day than the day typed, the form says so beside the start with Log time's own sentence and key (`tickets:ticketTimeBilling.timesheetDay`: "The timesheet lists this entry under …").
- The message after a save names the timesheet day when the entry left the week on screen, or when that day is not the day typed. In every other case it is "Entry updated", as before.
- A day and time that were not changed stand for the exact instant, seconds included, also in the second of the two hours when summer time ends.
- A typed time in the skipped hour is refused beside its field. This also holds when only the day was changed and the unchanged time does not exist on the new day.
- A typed time that comes twice is the first of the two. The duration is the difference of the instants.
- The docs page, the pull request's text and the comment at the top of `entryTimes.ts` are corrected.

**Time zone in the tests:** the zone can be changed inside one run (`process.env.TZ` per test, as `timeEntryDay.test.ts` does), so no helper with an offset function was needed.

**Seen red first (18):** 14 in `entryTimes.test.ts` (fields and typed times in Denver, Auckland and Kathmandu; Denver in the evening; Auckland in the morning; over local midnight; both nights of the change; the second of the two hours) and 4 in `TimesheetPage.times.test.tsx` (18:00 in Denver; the timesheet day west and east of UTC, in the form and in the message; the skipped hour). The new page test for a changed description in the second hour was green before too, because nothing was sent then either; it pins that.

**One consequence to know:** because a typed time that comes twice is the first, a person cannot type a new time in the second of the two hours. If an entry starts in that hour, a new end in the same hour is refused as "The end must be after the start".

**Checks, after the last code change**

| Check | Result |
|---|---|
| web, the same folders as in round 1 | 171 files, 3614 passed, 1 todo |
| API: `npx vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, complete (with ESLint and `astro check` for web) | 58 passed, 0 failed, 0 skipped |

`origin/main` had not moved. Refused calls: none.

**Not verified:** nothing was seen in a browser; the translations were not read by native speakers; the full API and web suites and the integration suites are left to CI, which was not awaited; no second reviewer read this round.

## Round 3

The points of the independent review of `fd800882a6`. All of them hold in the code; none was left. This section replaces "One consequence to know" of round 2, and the point under "Answers" that the form does not refuse an end in the future.

| Point | What changed | Red first |
|---|---|---|
| 1. Second of the two hours | `entryTimes.ts`: where the field's stored instant was the later one, a typed time that also comes twice is the later one. Start and end each go by their own instant. Everything else that comes twice stays the first. | yes, 4 tests |
| 2. Approved while the form was open | `saveEdit`: times are to be sent and the row that was read again is approved: nothing is sent, and the form shows "Approved entries can only be changed by an admin." With the times put back, the rest is saved as before. The comment there is corrected. | yes, 1 test |
| 3. End in the future | A changed end later than now is refused beside the end with Log time's sentence and key (`tickets:ticketTimeBilling.startInFuture`). Log time allows no tolerance for the end, so neither does the form. The five minutes for the start are as before. An unchanged end is never refused. | yes, 2 tests |
| 4. No answer after a move to another week | The message names the day and the week (new key `entryMovedNotKnown`, 8 locales). Also: if the person is on the new week by then, that week is read again, as after a save. | yes, 2 tests |
| 5. Docs | A sentence under "Correcting the start and end": a draft invoice that already holds the entry keeps its old quantity; edit the line or make the draft again. The section also says points 1 and 3. | no test |
| 6. Tests | See below. | no: green at once |

**Tests of point 6** (all pin behaviour that already held, so no code changed for them):

- Too long, only shorter and start too early stand beside their field, both when the form refuses and when the server does.
- A refusal after the page was left is still said.
- Times sent and answered `APPROVED_IMMUTABLE`: said in the form, and what was typed stays.
- The link of the long timer, pressed while the timesheet shows another person and another week, with the real `navigateTo`: it opens the person's own sheet in the entry's week, with the entry marked and focused.
- Zones: Santiago (the change is at midnight) and Lord Howe Island (30 minutes), both nights. The tests for the second hour in these zones belong to point 1 and were red.

24 new tests: 9 red first, 15 green at once.

**For the owner to know**

- Point 1 goes by the field's own instant, as asked. If a forgotten timer ended after the doubled hour, a new end typed inside that hour is the first of the two. An entry that starts in the second hour can then not get an end in that same hour in one step.
- The sentence of point 2 speaks of an admin. A person who may approve reads it too; they can take the approval back first and then correct the times.
- Point 2 covers new times, as asked. An edit without times on an entry approved meanwhile is saved as before, and by the service's own rule every saved edit asks for a new approval, also from a person who may approve.

**Checks, after the last code change**

| Check | Result |
|---|---|
| web, the same folders as in round 1 | 171 files, 3638 passed, 1 todo |
| API: `npx vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, complete | 58 passed, 0 failed, 0 skipped |

`origin/main` had not moved. Refused calls: none.

**Not verified:** nothing was seen in a browser; the new message was not read by native speakers in the 7 translations; the full API and web suites and the integration suites are left to CI, which was not awaited; no second reviewer read this round.

## Round 4: the removed approval is said

Commit: `ed4f10f1ca`. The point holds in the code: every edit clears the approval by the service's own rule, and a page that has not read the approval yet showed only "Entry updated". The rule is unchanged.

| Point | What changed |
|---|---|
| Answer of the update | `updateTimeEntry` adds `approvalReset: true`, only when the entry was approved before; otherwise the field is absent. `PATCH /time-entries/:id` passes it on in `data`. |
| Timesheet | The message after a save adds "Its approval was removed, so it has to be approved again.", also after the messages that name another day or week, and also when only the description was changed. New key `toasts.approvalRemoved` in 8 locales. |
| Refusal of round 3 | Stays: once the page has read the approval, new times are refused in the form. |
| Docs | One sentence in the timesheet section. |
| Pull request's text | The point "Approved while the form was open" now says who is refused and whose change is saved, and the new field is named. |

**Other places that update an entry**

- Web: none. The ticket's time list reads, adds and deletes entries, and does not edit them.
- Mobile app, `apps/mobile/src/screens/time/TimesheetScreen.tsx` (`applyEdit`): shows a plain "Time entry updated". It shares no code with the web here, so it was left. The answer it gets now has the field.
- AI assistant, `update_time_entry`: gives the model the whole answer, so the field is in it without a change.

**Red first:** 4 of 5 new tests (1 API, 3 web), because the field and the sentence were missing. The fifth pins that the field is absent for an entry that was not approved.

**Checks on `ed4f10f1ca`**

| Check | Result |
|---|---|
| web: `src/components/time`, `src/lib/timerActions`, `src/components/tickets`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 170 files, 3619 passed, 1 todo |
| API: `npx vitest run timeEntr aiToolsTicketing contract` | 309 files, 10254 passed, 3 skipped |
| ESLint API and web, typecheck web and docs | passed (in `pre-pr`) |
| Type check API, source half | passed |
| Type check API, tests half | not completed here (out of memory). The 14 test files that use `updateTimeEntry` passed on their own, and the CI job "Type Check" passed on this commit |
| `pnpm pre-pr` | 59 passed, 1 failed: the API type check, killed for lack of memory, not for a type error |

`origin/main` had not moved.

**Not verified**

- The new message was not seen in a browser, and its 7 translations were not read by native speakers.
- If no answer came to a save that removed an approval, the page says that the result is not known; the next save then finds no approval to remove and does not mention it.
- No test against a real database was added for the new field.
