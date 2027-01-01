| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Backup, SLA tab | 1: "Active breaches" opened nothing | fixed | `GET /backup/sla/events` takes `state`; the tile and the list share one reader and one condition |
| 2 | Backup, Overview | 2: the parts of the health bars opened nothing | fixed | `lastStatus` and `recency` on `GET /backup/health/devices`, links on the parts, removable chips |
| 3 | Backup, Overview | 3: the Snapshots tile and the snapshot list counted by two rules | fixed | the tile counts what the list shows; list and "protected devices" unchanged |
| 4 | Backup, Overview | 4: "Needs attention" named a device without a link | fixed | `deviceId` and `deviceName` on each entry about one device |
| 5 | Device, Verification tab and Backup tab | 5: English sentences of the server | fixed where a code exists | numbers stand only in the sentences, see "What the server would have to send" |

None of the five was fixed on `main` (checked on the files of `origin/main`: `routes/backup/sla.ts` has no `state`, `routes/backup/health.ts` no `lastStatus`, `backupRestorePoints.ts` still leaves out every `seed_checkpoint`, the attention entries carry no `deviceId`, `BackupVerificationTab.tsx` prints `rf.message`).

Branch: `fix/backup-numbers-open-their-rows`, from `origin/fix/shared-parts-joined-11`. Pull request: no PR.

## Pull request text

fix(backup): each number on the backup pages opens the rows it counts

~~~markdown
Refs #14986, #14905

Numbers on the backup pages now open the list they count: as many rows as the number says, for the same person, at the same moment.

**SLA.** `GET /backup/sla/events` takes `state` (`open` or `resolved`; absent: both, as before; another value: 400). "Active breaches" and the list use one reader and one condition. The event list has the state as a filter (`events.filters` in the address), and the tile opens it.

**Overview, health bars.** `GET /backup/health/devices` takes `lastStatus` and `recency`, several values each, judged by the same derived row that fills the summary. A cursor made under another `lastStatus` or `recency` is refused with `cursor_order_mismatch`; cursors without these filters are byte for byte what they were. Each part of a bar that counts something links to the list. The filter is a chip that can be removed, survives a reload, and is a step that Back takes back. A filtered list that ended exactly with a full batch gave a cursor without a next page; it gives none now.

**Overview, Snapshots.** The tile counts the restore points that the Snapshots tab lists, and opens that tab. That includes the parts of an unfinished first backup, whose files can be restored. Such a part still does not make a device "protected".

**Overview, Needs attention.** An entry about one device carries `deviceId` and `deviceName`; the name opens the device for a person who may open devices. Entries about a destination are unchanged.

**Sentences of the server.** Risk factors on the Verification tab and the refusal for a device that is not online are shown in the language of the person, from their code. An unknown code shows the sentence of the server.

**Web and API of different versions.** The page sends the new parameters only from a link or a filter of this change. The health answer to a request with `sort` carries `barFilters: true`; without it the bars have no links, and an address with such a filter shows an error instead of unfiltered rows. The SLA list does the same when it gets events of another state.

Settings (rule 9): no setting is added.

### Evidence
- `apps/api`: `npx vitest run src/routes/backup src/services/backup`: 159 files, 5271 passed, 1 skipped.
- `apps/api`: `npx vitest run contract`: 296 files, 9716 passed, 3 skipped.
- `apps/api`, integration with a test database: the 12 files that call `/backup/sla`, `/backup/health`, `/backup/dashboard` or the services behind them: 272 passed. They compare number and list for two organizations and for a person who is limited to one site.
- `apps/web`: the tests of `components/backup`, `components/c2c`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 430 of 430 files, 8967 passed, 1 todo.
- API type check in two halves (`tsconfig.src.json`, `tsconfig.tests.json`), `astro check` (0 errors) and the web lint: clean.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped.
- New tests were seen to fail first.

### Not verified
- Nothing was looked at in a browser; layout at 390, 1024 and 1280 px is by the classes only.
- The whole API unit suite, the whole web suite, the other integration suites and the Playwright suite were left to CI. No Playwright spec uses a changed control.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mk7VZ8j6JHAXLkZgSZ
~~~

## Release note

The numbers on the backup pages open the rows they count: active SLA breaches, each part of the backup health bars, and the Snapshots tile. Entries under "Needs attention" link to their device, and backup risk factors appear in your language.

## Decisions for the owner

1. **The Snapshots number can go up.** The tile now also counts the parts of an unfinished first backup, because the list shows them. The comment beside the old rule speaks of a *complete* restore point; that concerns "protected devices", which I left alone. Recommendation: keep it.
2. **A person who reads English still gets the sentence of the server for a risk factor.** It holds a number ("45 day(s) old") that exists nowhere else in the answer. The other languages get a translated sentence without the number. Recommendation: keep it until the server sends the numbers.
3. **The chip uses the words of the part**, for example "Status: No recent backup", although this is two filters (completed, and older than 48 hours). Removing it removes both. Recommendation: keep it.
4. **A part narrows the filters that are chosen already**, because the bars count within them. A part that is everything on screen has no link. Recommendation: keep it.

## What was asked and where it stands

All five points are done. Not touched: `RestoreWizard.tsx`, `components/dr`, `components/shared/**`, the other backup routes, `packages/`, `docsIndex.json`.

### Deviations

- The brief says that a cursor of another filter is refused "as it is today". Today only a cursor of another *order* is refused. I added the refusal for `lastStatus` and `recency`; `health`, `status`, `source` and `search` behave as before.
- `barFilters: true` is a new field of the health answer, sent only with `sort`. It is not in the shared type `BackupHealthDevicesPage`, because `packages/` was not mine. The line to add there: `barFilters?: true;`
- `health.test.ts` pinned the answer for a list too long to sort as identical to the one without `sort`. It now says: identical, plus `barFilters`.
- The endless cursor in `listBackupHealthRows` was there before; the new filters make it easier to meet, so I fixed it.
- An entry of an outside provider names the device as the provider does, since its title begins with that name.
- The existing web test "no link on the Snapshots tile" was replaced by one that wants the link.

### What the server would have to send (point 5)

- `routes/backup/readinessCalculator.ts`: `recent_verification_failure` (how many), `stale_verification` (days), `rto_above_target` (minutes) have their number only in the sentence.
- `services/bareMetalReadinessEvidence.ts`: the same for `bare_metal_recovery_failed` (how many earlier ones), `bare_metal_rehearsal_stale` (days), `bare_metal_rto_above_target` (minutes). `bare_metal_recovery_failed` is one code for two cases; the page tells them apart by the severity.
- `services/aiToolsBackup.ts`: "Device is …, cannot execute backup" has no code there. It is an answer to the AI tool, not a page.
- Entries of an outside provider under "Needs attention" have only an English title and description.

One private note for the orchestrator: `apps/api/src/routes/backup/sla.ts`.

## What to look at in a browser

1. SLA tab, an organization with open and resolved breach events: choose the number under "Active breaches". The list below shows as many events, with the filter "Active". Reload, then Back.
2. Overview, an organization with failed, overdue and never backed up devices: choose "Unsuccessful", then "Never" in the second bar group. Compare number and rows each time; remove the chips one by one; reload; Back.
3. The same with a person who is limited to one site, and in all-organizations mode.
4. Overview with a device whose first large backup is not finished: the Snapshots number equals the rows of the Snapshots tab.
5. "Needs attention" with a failing device, a failing destination, a large backup in parts, and a failed device of an outside provider linked to a device: the device names are links, the destination is not. Again with a role without `devices:read`: names without links.
6. The language set to German: Verification tab of a device with risk factors; "Run backup now" on a device that goes offline in the meantime.
7. 390, 1024 and 1280 px: bars, chips (with the long text of several statuses) and titles under "Needs attention".

## What the next waves must know

- `narrowToPart`, `statusPartOf` (`backupHealthAddress.ts`) and `partOfStatusBucket` (`backupHealthBuckets.ts`) are the one place that turns a part of a bar into filters.
- `readRestorePoints().count` is the number of rows of `GET /backup/snapshots`. Change both together; `backupOverdueDevices.integration.test.ts` compares them.
- `docsIndex.json` needs the rebuild: `backup/sla.mdx`, `backup/monitoring.mdx`, `backup/backup-providers.mdx` and `backup/api-reference.mdx` changed.

## Review

Review run: in-session reviewer subagent. Six findings and two gaps in the tests.

- Fixed: the sign of an older server was wrong (`byStatusBucket` is older than the filters), for the SLA list too; the endless cursor; the focus was lost when a part was opened; risk factors lost their number in English; the chip contradicted the part; Back is now really tested; a test for the order of the two site limits.
- Left: one finding about existing behaviour, see the private note.

## Checks

- API `src/routes/backup` and `src/services/backup*`: 159 files of 159, 5271 passed, 1 skipped.
- API contract tests: 296 files of 296, 9716 passed, 3 skipped.
- API integration: 12 files of 12, 272 passed. After the review `backupHealthOrder`, `backupHealthReadModel` and `backupOverdueDevices` ran again (30 passed); the other nine did not run again after the two small API edits of the review.
- API type check: both halves clean, with the heap size that CI sets (with the default size of Node the first half runs out of memory).
- Web: 430 files of 430 (the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads the source from disk), 8967 passed, 1 todo. The first run had one failure: the fields of the new SLA filter were not registered in `components/devices/pageFilterFieldLabels.test.tsx`. Registered, then all ran again.
- Web lint clean; `astro check` 0 errors, 0 warnings.
- `pnpm pre-pr` after the last code change: 67 passed, 0 failed, 0 skipped.
- The test database was taken down.

### Seen red first

- `sla.test.ts` 9, `SLADashboard.test.tsx` 3 and 1 after the review.
- `health.test.ts` and `backupHealthReadModel.test.ts` 11 for point 2 (run with the sources put aside, since the code was written first), 1 for the provider entry, 2 after the review.
- `dashboard.test.ts` 2 (and 1 existing test that got the new fields).
- `backupOverdueDevices.integration.test.ts` 2 (the tile said 3 where the list had 5; the entries had no device).
- `BackupHealthOverview.test.tsx` 10, and 4 after the review. `BackupDashboard.test.tsx` 3, `BackupVerificationTab.test.tsx` 2 and 1 after the review, `DeviceBackupTab.accuracy.test.tsx` 1.
- Green from the start: the test for the order of the two site limits.

### Refused calls

None.

## Not verified

- No browser was used. No Playwright spec names a changed control (searched in `e2e-tests`), none was run.
- The translations were not read by native speakers.
- Left to CI: the whole API unit suite, the whole web suite, all other integration suites.

## Round 2

The points of the independent review, on the same branch, test first, one commit per point. The numbers of "Checks" above are those of round 1; the ones below replace them.

| point | result | what was done |
|---|---|---|
| 1. A device that matches can look absent | fixed | With a cursor and no row yet the page goes on reading and says "Still looking for matching devices. The list is long." "No devices match" comes only without a cursor. A read that fails on the way keeps the rows and the counts that were there, and Retry goes on at that place. "Load more" goes on in the same way until it brings a row. Another filter, or leaving the page, ends the reading. |
| 2. A count of a list that was cut off | fixed | `summary.incomplete: true`, sent only when one source reached the limit of one read. The bars then say "at least 3", a line above them says that each number is a lower limit, and the parts keep their links. |
| 3. An older server and the state of SLA events | fixed | The answer of `GET /backup/sla/events` names the `state` that was applied, only when one was sent. The list compares it with the one it asked for. |
| 4. Risk factors keep their numbers | fixed | `count`, `days` and `minutes` beside the sentence; texts with plural forms in 8 languages; English goes the same way. Without the number everybody gets the sentence of the server. |
| 5. Words of the ages | fixed | "24 to 48 hours" in 8 languages. A part that is opened within "Never" keeps its words: "Status: No recent backup" and "Last successful backup: Never". |
| 6. Opening "Active breaches" | fixed | The keys of the list of configurations stay in the address, the list of events starts at its first page, and the focus goes to the heading "Breach Events". |
| 7. One snapshot beside "Nothing is backed up yet" | fixed | The text says "The first backup is not finished yet." |
| 8. Tests | done | See "Tests of point 8". |

### Who reads the risk factors (point 4)

- The Verification tab of a device (`BackupVerificationTab.tsx`): gets the numbers and uses them. `BackupVerificationOverview.tsx` shows only how many factors there are.
- The assistant's tool (`aiToolsBackupVerification.ts`) names code, severity and message one by one. Its answer is unchanged; a test holds that.
- The event `backup.recovery_readiness_low` (webhooks, automations) passed the factors on as they are. It now names the same three fields, so its content is unchanged; a test holds that.
- The tenant export leaves the column `risk_factors` out. Reports, the customer portal, the SLA worker and the metrics read the score and the times only.

### Decided otherwise, and why

1. **Point 2: no percentage where the numbers are lower limits.** A share of the rows that were read says nothing about all of them. A part with "at least 0" has a link as well, because there can be rows behind the limit.
2. **Point 2: only the answer to a request with `sort` carries `incomplete`.** The page always sends `sort`. The answer without it is pinned byte for byte, and the assistant's tools and the reports, which use the same count, stay as they were.
3. **Point 5: removing the chip of the age** goes back to the whole part that was opened ("No recent backup"), and not to every completed run, which would hold devices without a backup again under the word "Completed".
4. **Point 7 needed a sign from the server.** The page cannot tell a part of a first backup from another snapshot that makes no device protected, such as one of a device that is gone. The overview answer has `coverage.firstBackupUnfinished: true`, only then. Without it the text is the one from before. The link to set up a backup is left out there, because one is set up.
5. **Point 1: a server that gives the same cursor twice** ends the reading with an error and Retry, so that the page never asks for the same place without end.

### Lines for shared files that were not mine

- `packages/shared/src/types/backupHealth.ts`, `BackupHealthSummary`: `incomplete?: true;`
- `apps/api/src/routes/backup/types.ts`, `RecoveryRiskFactor`: `count?: number; days?: number; minutes?: number;` (until then `NumberedRiskFactor` in `bareMetalReadinessEvidence.ts`).
- `packages/shared/src/reportPdf/backupStatusReport.ts`, the same words in the report: `under_48h: '24 to 48 hours',`

"Decisions for the owner" 2 and the first two entries of "What the server would have to send" above are settled by point 4.

### Tests of point 8

- The list and the number where the limits are reached: `backupHealthReadModel.test.ts`, one fleet past both limits (one read of the numbers, and the batches of one page of the list). The number says at least 1, the list gives all 3 rows, with answers without a row on the way.
- A page of an older server on which all events are of the state that was asked for, and the kept keys of the address: `SLADashboard.test.tsx`.
- `BackupDashboard.test.tsx`: the Snapshots tile now opens two rows, and the test looks at them. "Rows" are the entries of the picker on that tab.

### Seen red first

- Point 1: `BackupHealthOverview.order.test.tsx` 8.
- Point 2: `backupHealthReadModel.test.ts` 3, `BackupHealthOverview.test.tsx` 1.
- Point 3: `sla.test.ts` 4, `SLADashboard.test.tsx` 1.
- Point 4: `readinessCalculator.test.ts` 1, `bareMetalReadinessEvidence.test.ts` 3, `BackupVerificationTab.test.tsx` 8.
- Point 5: `BackupHealthOverview.test.tsx` 4.
- Point 6: `SLADashboard.test.tsx` 2.
- Point 7: `dashboard.test.ts` 1, `backupRestorePoints.integration.test.ts` 4 (three of them because the answer has one more field), `BackupDashboard.test.tsx` 1.
- Green from the start: the test that another tab gets the link, the one for the assistant's tool, the route test for the cut-off list (the route passes the summary on), and the one for the rows behind the Snapshots tile.
- A last small change, that a read changes nothing after the page was left, has no test of its own.

### Checks

After the last code change, unless a line says otherwise:

- API integration, all files on a fresh database: 12 files of 12, 273 passed. After that run only `BackupHealthOverview.tsx` and one web test changed (types only).
- API `src/routes/backup` and `src/services/backup*`: 159 files of 159, 5276 passed, 1 skipped.
- The tests of the assistant's backup tools and of `bareMetalReadinessEvidence`: 14 files of 14, 211 passed.
- API contract tests: 296 files of 296, 9716 passed, 3 skipped.
- API type check: both halves clean. They ran before that last change, which touches no API file.
- Web, the same selection as in round 1: 430 files of 430, 8989 passed, 1 todo.
- `astro check`: 0 errors, 0 warnings. The first run found 9 errors in this round's code (an untyped variable, a type in a test); corrected, then it ran again. Web lint clean.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped.
- The test database was taken down.
- No browser was used in this round either. To look at: the line "Still looking" and "at least" need a very long list, so they were seen in tests only. The opened "Active breaches" and the risk factors in German can be looked at as in "What to look at in a browser". For a device with only a part of its first backup, compare the Snapshots number with the text below it.
- `docsIndex.json` needs the rebuild named above: `backup/api-reference.mdx` and `backup/monitoring.mdx` changed once more.

### Corrected pull request text

These paragraphs replace the ones with the same heading; the others stay.

~~~markdown
**SLA.** `GET /backup/sla/events` takes `state` (`open` or `resolved`; absent: both, as before; another value: 400) and names it in the answer. "Active breaches" and the list use one reader and one condition. The event list has the state as a filter (`events.filters` in the address). The tile opens it, keeps what else the address holds, and moves the focus to the heading of the events.

**Overview, health bars.** `GET /backup/health/devices` takes `lastStatus` and `recency`, several values each, judged by the same derived row that fills the summary. A cursor made under another `lastStatus` or `recency` is refused with `cursor_order_mismatch`; cursors without these filters are byte for byte what they were. Each part of a bar that counts something links to the list. The filter is a chip that can be removed, survives a reload, and is a step that Back takes back. A filtered list that ended exactly with a full batch gave a cursor without a next page; it gives none now. The ages are named as the ranges they are ("24 to 48 hours").

**Overview, very long lists.** While an answer has a cursor and no row yet, the page goes on reading and says that it is still looking; "No devices match" comes only at the end of the list. A read that fails on the way keeps what was found and offers Retry. Where not every backup could be counted, the answer to a request with `sort` carries `summary.incomplete: true`, and the page says "at least" for the numbers of the bars.

**Overview, Snapshots.** The tile counts the restore points that the Snapshots tab lists, and opens that tab. That includes the parts of an unfinished first backup, whose files can be restored. Such a part still does not make a device "protected". When there is nothing but such parts, the overview says that the first backup is not finished yet (`coverage.firstBackupUnfinished`, sent only then).

**Sentences of the server.** Risk factors on the Verification tab and the refusal for a device that is not online are shown in the language of the person, from their code. Risk factors with a number carry it in a field of its own (`count`, `days` or `minutes`) beside `code`, `severity` and `message`. An unknown code, and a stored factor without its number, show the sentence of the server. The assistant's tool and the `backup.recovery_readiness_low` event keep their fields.

**Web and API of different versions.** The page sends the new parameters only from a link or a filter of this change. The health answer to a request with `sort` carries `barFilters: true`; without it the bars have no links, and an address with such a filter shows an error instead of unfiltered rows. The SLA list does the same when the answer does not name the state that was asked for.

### Evidence
- `apps/api`: `npx vitest run src/routes/backup src/services/backup`: 159 files of 159, 5276 passed, 1 skipped.
- `apps/api`: `npx vitest run contract`: 296 files of 296, 9716 passed, 3 skipped.
- `apps/api`, integration with a fresh test database: the 12 files that call `/backup/sla`, `/backup/health`, `/backup/dashboard` or the services behind them: 273 passed. They compare number and list for two organizations and for a person who is limited to one site.
- `apps/web`: the tests of `components/backup`, `components/c2c`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 430 files of 430, 8989 passed, 1 todo.
- API type check in two halves (`tsconfig.src.json`, `tsconfig.tests.json`), `astro check` (0 errors) and the web lint: clean.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped.
- New tests were seen to fail first, apart from a few that hold what was right already.
~~~

Corrected release note:

The numbers on the backup pages open the rows they count: active SLA breaches, each part of the backup health bars, and the Snapshots tile. Entries under "Needs attention" link to their device, and backup risk factors appear in your language with their numbers.
