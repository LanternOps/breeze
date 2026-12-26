# Handoff: correct the start and end of a time entry on the timesheet

- **PR:** #15320, https://github.com/LanternOps/breeze/pull/15320 (branch `feat/timesheet-edit-times`, base `main`, tip `f3f2dd5075`). Not merged; no issue closed.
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
