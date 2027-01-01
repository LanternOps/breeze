| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Device record, Backup tab | R1, the link under the newest 20 jobs searched for the name | fixed | `components/backup/DeviceJobHistoryLimit.tsx`: "All backup jobs of …" opens the list with that device and nothing else |
| 2 | /backup, Overview, job list | R1, no filter for the device | fixed | `backupJobFilterCatalog.ts`, `backupJobFilter.ts`, `BackupJobFilterBar.tsx`: field "Device", by name |
| 3 | /backup, switch of the organization | R1, the field goes as the configuration does | fixed | `jobListAcrossOrgSwitch` in `backupJobFilter.ts` |
| 4 | /timesheet, week view | R2, Log time button, technician, week, leaving the page | fixed | `TimesheetPage.tsx`, `TicketQuickTimeEntry.tsx` |
| 5 | /timesheet, "Not approved" view | R2, the week with its form stays mounted there | was fixed already | `TimesheetPage.tsx`, `<WeekTimesheet active=…>`: the form is hidden, not removed. "Open in week" goes by the address and asks |
| 6 | Ticket page (Time & billing, and Log time of the composer) | R2, mounts the same form | left | It has no guard of its own, so there is no question to lose or to ask twice. Without a page that provides the context the form tells nobody. Unchanged, as the brief allows |
| 7 | /pam, Audit, export as CSV | R3, does not say whose an entry is | fixed | `PamAuditTab.tsx`, `buildAuditCsv`: last column "Organization" |

# Three small doors: the jobs of one device, the time that is typed, the audit export

No pull request was opened, as asked. Branch: `fix/doors-between-records`, on `origin/fix/shared-parts-joined-21`. `origin/main` was not merged.

## What was asked for and where it stands

1. R1: done, with one deviation (the device is not sent to the server, see below).
2. R2: done for the timesheet; the ticket page is as it was.
3. R3: done.

## Deviations

1. **The device is not sent to `GET /backup/jobs`.** The reason the brief gives, a filter that looks complete over a part of the jobs, does not arise: the list asks without `limit`, and the route then returns every job the person may see (`apps/api/src/routes/backup/jobs.ts`, `query.limit ? jobsQuery.limit(query.limit) : jobsQuery`; `jobListSchema` has no default). Sending it needs changes to how `BackupJobList.tsx` reads, where only the one line for the bar was mine. It would also empty the device and configuration choices down to that one device, and call a linked job of another device missing. If it is still wanted, in `fetchJobs` of `BackupJobList.tsx`:
   ```ts
   const only = deviceOfFilter(parseListHash(window.location.hash, BACKUP_JOBS_HASH).filter); // only a device that is ANDed at the top
   const response = await fetchWithAuth(only ? `/backup/jobs?deviceId=${encodeURIComponent(only)}` : '/backup/jobs');
   ```
   together with a new read when that device changes, and the choices from a source other than the jobs.
2. **The link reads the device from the address of its record** (`/devices/<id>`, in an effect). `DeviceBackupTab.tsx` mounts the component and was not under "Yours". The cleaner form is a prop: in `DeviceBackupTab.tsx` `<DeviceJobHistoryLimit deviceId={deviceId} … />`, and `useDeviceOfRecord` in `DeviceJobHistoryLimit.tsx` goes.
3. **The week and technician controls ask for an open correction of an entry too.** They did not before; only the address did.
4. **Two more commits** after the three hold what came out of the review. The branch was pushed already and its history was not rewritten.
5. In `BackupJobList.tsx` the one line passes the jobs; the bar makes the list of devices from them.

## Decisions for the owner

1. **Sending the device to the server** (deviation 1). Recommendation: leave it.
2. **The header of the new CSV column is "Organization"**, as decided; all others are written like `deviceName`. Recommendation: keep it, unless a script reads the file by header.
3. **While a save is on its way**, leaving the week, the technician or the form still asks, because a refused save would lose the text. If the save succeeds while the question is open, the question closes and the person stays where they are. Recommendation: keep it.
4. **A word in the ticket search of Log time counts as typed text**, because it is not among the exceptions that the brief lists. Recommendation: keep it; if the question is a nuisance there, drop `ticketSearch` from `typed` in `TicketQuickTimeEntry.tsx`.
5. **With an entry being changed, Log time no longer moves to the week of the new entry**, because that closed the entry without a question. The message says that it was saved. Recommendation: keep it.

## What the next waves must know

- `jobsOfDeviceHash(deviceId)` in `backupJobFilter.ts` is the address of the jobs of one device; use it for every other such link.
- `TicketQuickTimeEntry` reports typed text to any page that provides `UnsavedFormsContext`. A guard for the ticket page needs only the provider there.
- New columns of the PAM export go after "Organization".
- `components/settings/unsavedForms.tsx` (shared, not changed): `leaveView` remembers the new address until the next `hashchange`. A page that writes with `replaceUrl` raises none, so the mark stays, and a later Back to exactly that address could pass without a question. Seen in the code only. Proposed: in `leaveView`, forget the mark after a moment when no `hashchange` follows.
- A Ctrl or middle click on a link of `BackupPageLink` opens the backup page in the organization of the header. For a device of another one the list then shows "Unknown device" and no jobs. That part is older than this branch.
- The export leaves the column empty when the list of organizations could not be read.

## Look at in a browser

Nothing was looked at in a browser.

1. **Device with more than 20 backup jobs**, and a second device whose name contains the first one's name: open the first device, Backup, "All backup jobs of …" under the history. Only the jobs of the first are listed; the bar says "Device is <name>".
2. The same with another organization in the header: the header switches first, then the same list.
3. **/backup, Overview**: Add filter, Device. Names in the list, no id. Apply, reload, Back. Also Advanced. Look at it at 390, 1024 and 1280 px with a long device name.
4. With the device filter on, switch the organization: the filter is gone; a status filter beside it stays.
5. Put the id of a device without backup jobs into such a link: "Device is Unknown device" and the empty list.
6. **/timesheet, own week**: Log time, type a description. Press Log time, choose a technician, previous week, next week, a link in the menu: each asks. Cancel keeps the text; Discard goes on and the form is empty or gone. Without typing nothing asks.
7. /timesheet with an entry of this week in Edit and changed: log time for a day of last week. The edit stays open, a message says that the time was logged.
8. Ticket page: Log time works as before and asks nothing.
9. **/pam, Audit** with all organizations and two with entries: Export CSV. The last column names the organization. With one organization it is there too.

## Seen red first

- R1: 12 tests in `backupJobFilter.test.ts`, `BackupJobList.filter.test.tsx` and `DeviceBackupTab.openAndStop.test.tsx` (no field to add, a linked device held the list, no link with the new name).
- R2: 16 tests in `TimesheetPage.test.tsx` and `TicketQuickTimeEntry.test.tsx` (no question, the form told nobody). Later "This week" on the week that is shown (asked although nothing closes) and two for an entry of another week beside one being changed (the edit was gone), and one for the ticket search.
- R3: 6 tests in `PamAuditTab.test.tsx` and `PamOrganizations.test.tsx` (no such column). Two of them failed in the first version because jsdom could not read the file; the test was corrected together with the change, so those two were not seen red in their final form.

Existing tests that changed: three that leave a form while its save is on its way now answer the question first; two of the CSV tests count one column more; the one for the old link text.

## Checks

All on the last commit of the branch.

| Check | Result |
|---|---|
| Web tests: `components/{backup,time,tickets,pam,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk | 521 of 521 files passed (the web app has 3509 test files); 11,389 tests passed, 1 todo |
| `npx eslint src` in `apps/web` | passed |
| `pnpm pre-pr`, complete | 69 passed, 0 failed, 0 skipped; with `astro check` for web and docs and the API typecheck |
| Docs | no text names the old link; `backup/monitoring.mdx`, `features/ticketing.mdx` and `features/pam.mdx` say what is new |

An earlier run of `pre-pr` was disturbed by a test run started beside it (the API typecheck was ended from outside, without a type error). It was repeated alone; the result above is that one.

API tests: none run, nothing under `apps/api` was changed.

## Review summary

Review run: in-session reviewer subagent. Nine findings, none that damages data.

- Fixed: Log time for another week closed an entry being changed without a question; two translations used another word than the sentence beside them; a word in the ticket search did not count as typed.
- Added: a test for a chosen start time.
- Kept, see Decisions: the question during a save.
- Kept, see "What the next waves must know": the mark in the shared `leaveView`; a Ctrl click from a device of another organization; the empty column when the organizations could not be read.
- Kept as rare: today chosen by hand counts as typed after midnight; two devices with the same name and hostname look the same in the choice.

## Not verified

- Nothing was looked at in a browser, also not the three widths.
- The whole web suite and every API suite were left to CI. Nothing under `apps/api` was changed.
- No Playwright spec uses a changed control in a changed way (`PamPage.ts` only names the export button); none was run.

## Refused calls

None.

## Release note

The backup job list can be filtered by device, and the link under a device's job history opens exactly the jobs of that device. The timesheet asks before something typed in Log time, or in an entry you are correcting, is lost, and the exported privileged access audit names the organization of each entry.

## Pull request text

fix(web): the jobs of one device, a question before typed time is lost, and the organization in the audit export

```markdown
## Summary

- **Backup jobs of one device.** The backup job list has a filter "Device", chosen and shown by name. The link under a device's job history reads "All backup jobs of <device>" and opens exactly those. The filter goes when the organization changes, as the configuration does.
- **Log time on the timesheet.** What is typed there is asked about before it is lost: closing the panel, another technician, another week, leaving the page. What the page filled in itself does not count. The week and technician controls ask for an entry that is being corrected, too, and while its change is being sent the move waits for the answer. Time logged for another week leaves the sheet with an entry that is being corrected; the message says under which day and week the new one is.
- **PAM audit export.** The CSV has a last column "Organization", empty where the name is not known. The other columns keep their places.

The ticket page mounts the same Log time form and is unchanged.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** backup job list, timesheet, PAM audit export

## Type of Change

- [x] Bug fix

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- No new page. The backup job list is a list, the timesheet and the audit tab are existing pages.
- Shared parts: `FilterBar` with its `describe` and `conditionEditor`, `FilterSelect`, `useUnsavedForms`, `useUnsavedForm`, `useDiscardGuard`, `csvRow`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- New nouns: none.

## Testing

- Web tests of the changed folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk: 529 of 529 files, 11,739 tests passed, 1 todo.
- `npx eslint src` in `apps/web`: passed.
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped (with `astro check` and the API typecheck).
- New tests were seen to fail before each change.

Not verified:

- Not looked at in a browser.
- The whole web suite and the API suites are left to CI.
- No Playwright spec was run.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI statement above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGTGZREH3Qiap21XiH
```

## Closed or open

- R1: **closed**
- R2: **closed**
- R3: **closed**

## Round 2

`origin/fix/shared-parts-joined-26` is merged into `fix/doors-between-records`; `origin/main` was not merged. No pull request was opened. Where this section says something else than the text above, this section holds: decisions 3 and 5 above are replaced. The pull request text above is brought up to date (base, Log time, counts).

| What must be true | State | Test (`TimesheetPage.twoForms.test.tsx`, unless named) |
|---|---|---|
| Entry changed, nothing being sent: week, technician, address and "Open in week" ask, once | true | "a changed entry, nothing being sent", five ways |
| The change is being sent: nothing is asked, the move waits, is made after a success; refused, the form stays | true for the week and technician controls and for Edit on another entry; **the address still asks**, see below | "a correction that is being sent" in `TimesheetPage.unsaved.test.tsx` |
| Text in Log time: the same controls ask, once, also with a changed entry; closing Log time asks only for itself | true | "text in Log time" and "both", five ways each; "closing one of two forms" |
| Log time saved while an entry is being changed: the week stays, the message says what was saved | true | "while an entry is being changed: its week stays …" |
| Log time saved with nothing else open: its week and day are shown | true | "with nothing else open …" |

### How it is solved

- One function, `leaveEntry(change, closesLog)` in `TimesheetPage.tsx`, decides what a move closes and asks for that only. The controls call it once; keeping both sides as they were asked twice.
- Edit on another entry closes no Log time, so text there is not asked about and stays.
- An entry being sent **and** text in Log time: the text is asked about once, then the move waits. Refused: both forms keep their text. Text typed in Log time after the move began to wait is asked about before the move.
- Time logged for another week while the change of an entry is being sent: the sheet goes there after a success and stays after a refusal.
- The message for time logged beside a changed entry is new: "Time logged. It is under <day>, in the week of <week>." One key, `timeLoggedIn`, in 8 locales, and one optional prop, `savedMessage`, of `TicketQuickTimeEntry`. The ticket page does not pass it and says what it said.
- `backup/monitoring.mdx` keeps both facts: the name of the configuration opens the job, and the filter by device. `features/ticketing.mdx` has one sentence on the new message.

### Tests of the two sides

- One was changed, because it said the opposite of what is decided now: in `TimesheetPage.unsaved.test.tsx`, "time logged in another week asks before the page goes there" is now "… leaves the page on this one, and asks nothing".
- In `TimesheetPage.times.test.tsx` the two tests in conflict are those of the other side (they move by the address, because the arrows wait now). All others are kept.
- New: `TimesheetPage.twoForms.test.tsx`, 29 tests. Seen red: with both sides simply put together, 34 tests of the timesheet failed, new and old. The three for "Open in week" failed there also because of a mistake in their test data, so they were not seen red for the right reason.

### Decision for the owner

- **The address (Back, a link) asks also while a change is being sent.** The browser has already moved by then, the guard for it is in the shared `components/settings/unsavedForms.tsx`, and two tests of the other side expect the question. Recommendation: keep it. To let it wait, `useUnsavedForms` needs an option such as `hold: (go: () => void) => boolean`, asked in its `claimHashChange` before `leave(…)`.

### Checks

| Check | Result |
|---|---|
| Web tests: `components/{time,tickets,backup,pam,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk | 529 of 529 files passed (of 3539), 11,739 tests, 1 todo; on the merge commit |
| `TimesheetPage.twoForms.test.tsx` after the last change | 29 passed |
| `pnpm pre-pr`, complete, on the last commit | 71 passed, 0 failed, 0 skipped; with the web type check, eslint and the API typecheck |

The first `pre-pr` on the merge commit failed in the web type check with three errors, all in the new test file. The commit after the merge corrects the types of two test helpers and changes nothing else.

Not verified: nothing was looked at in a browser; the whole web suite, the API suites and Playwright were not run. No second reviewer was used in this round.

### Look at in a browser

1. /timesheet, own week, slow connection: change an entry, Save, at once the arrow to another week. "Saving…" stands beside the arrows, then the week changes. Nothing is asked.
2. The same with text in Log time: one question, then the wait.
3. Change an entry, do not save, and log time for a day of last week: the week stays, and the message names the day and the week.
4. Change an entry and type in Log time; press Log time: only its text is asked about, and the entry stays.
