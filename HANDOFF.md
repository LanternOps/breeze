# Handoff: recovery plan lists

Branch `fix/recovery-plan-lists`, tip `d5c7ad3119`. No pull request was opened, as asked. PR number: none. Abort reason: none.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Plans | SF5: no sorting, column choice, pages | fixed | `ObjectList`, all plans in the page. Each group count is shown as soon as it is there: "loading" while read, missing value when the read failed, never ordered as 0. |
| 2 | Executions | SF5: the same, within what the parts allow | fixed | An order is offered once everything is read; before that the page says why not, and that an order chosen before comes back. A list read to its end becomes a part again when a refresh knows of more. No total over a part. A page behind the loaded rows reads on. |
| 3 | Plans, Executions | SF7: order, columns, page not kept | fixed | Order, page and size in the address (`plans.*`, `runs.*`); order, columns and size also in the person's settings. Existing address forms are unchanged. An order that has to wait leaves the address meanwhile and comes back into it. A link with a filter opens at its page. |
| 4 | Executions, open execution | SF9: plans and devices as plain text | fixed, one part needs the API | Plan leads to `#plan=<id>`. A device that can be read leads to the device. Archived, gone and not readable each say so. The real name of a gone device needs the API. |
| 5 | Whole page | SF3: English or raw words, `—`, "m" | fixed, one part needs the API | Unknown words, estimate, progress, durations and missing values are words of the page. A time that cannot be there yet says so. Two wrong translations of "Plan" corrected (de-DE, tr-TR). Reasons written by the server stay English. |
| 6a | Dialogs | SF6: actions that skip `runAction` | was fixed already | Seen in `DRExecuteDialog.tsx`, `DRArchivePlanDialog.tsx`, `DRExecutionView.tsx` (`4ba8815d56`, #15007). |
| 6b | Dialogs | SF8: windows by hand | was fixed already | All use the shared `Dialog` / `ConfirmDialog` (`4ba8815d56`). |
| 6c | Open execution | an unknown outcome shown as a failure | fixed | Start, abort and archive did this already. Cancelling a recovery now says it is not known and reads the run again. Reissuing a code says it is not known and that the earlier code may no longer work; it takes that code away. A cancellation counts only with the cancelled recovery in the answer. |
| 7 | Whole page | after an organization switch | fixed | Rows and late answers were dropped already; late messages now too. |
| 8 | Both lists | a list that cannot be read again | fixed | For the list as a whole it was fixed already (`DRDashboard.tsx`). A running row that cannot be read on its own now counts too. The open execution states the time as well. |
| 9 | Executions, open execution | automatic reading | fixed | One read at a time, stops at the end of the run, pauses in a hidden tab, says when it gave up. |

**Why `#plan=<id>`:** `#q=<name>` also matches plans whose name contains that name, and the editor has no address and needs write permission. `#plan=<id>` shows exactly one plan with read permission. The plans tab then shows the plan as a filter that can be cleared. An unknown id shows the whole list.

## What the brief asked and where it stands

- Test first: done, with the exceptions under "Seen red".
- One commit for each list: `a2cb8508cd`, `8cd8819abf`. The rest: `8cfd278707`, `8469f87b17`, `d245ca0496`, round 2 `f9285cd633` and `893f8a80c7`, and two merges of `main`.
- Size: 1,984 lines added and 356 removed without locale files, both rounds.
- Requests and bodies: unchanged. Texts of start, abort and archive: unchanged.
- 8 locales: done. No native speaker read the translations.
- Docs: `backup/disaster-recovery.mdx` changed (order, columns, pages, plan link, automatic refresh).
- `main` merged; nothing newer on it at the last fetch.
- `FilterBar` addition: not needed, neither list has one.

## Deviations

- `DRPlanEditor.save.test.tsx` is not in this scope, but its `stores/auth` mock got `getState` and `updateUser`: it renders the dashboard, whose lists now read the person's settings. No assertion changed.
- The plans are read once more when an execution names a plan that is not in the list, before it is called gone. This is an existing request, sent at one more moment.
- A read of a running execution without an answer counts as failed after 30 seconds.

## Checks

After the last code change of round 2:

| Check | Result |
|---|---|
| `vitest run src/components/dr` | 297 passed (15 files), also after the merge of `main` |
| `vitest run src/components/shared` | 1608 passed (107 files) |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1961 passed, 1 todo (109 files) |
| every web test that reads the source from disk | 190 files, 4141 passed, 1 todo |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped (with eslint and typecheck of web, typecheck of docs) |

The source-reading tests and `pnpm pre-pr` ran after the last merge of `main`. The shared tests, the lib and locale tests and `astro check` (0 errors, 0 warnings) ran on `893f8a80c7`, before that merge, which brought no web code but one test.

Before the merge the source-reading run had one failure, in `TicketWorkbench.test.tsx` ("sends the (edited) draft content via runAction and removes the card"), a file this branch does not touch. `main` has a change to that test's server (`cf732697df`). With it the file passed 3 of 3 alone, and the whole run passed.

Browser, round 1: `/dr` on the dev server with made-up API answers at 390, 1024 and 1280 px, for both lists, one plan by link, and an open execution. The page did not move sideways. In the pictures looked at (390 and 1024 lists, 1280 open execution and single plan) row actions were visible at 1024 and 1280. A first-visit tour covered part of each picture. The minimum width of the plan column was added after that and not looked at again.

**Seen red:**
- plans list 8 of 8; executions list 7 of 15
- links, automatic reading, organization switch, unknown outcome: 23 failed
- review findings: 6 failed
- round 2: 24 failed for the nine points, 8 for its review

Not seen red: "says so as a message when the view was closed meanwhile", the new case in `drExecutionList.test.ts`, "says nothing once another organization is chosen" for an abort (it passed at once). The minimum width has no test.

## Not verified

- The widths 390, 1024 and 1280 px after round 2, which changed texts and lines but no layout.
- Against a real API or a real recovery run.
- The whole web suite and the whole API suite: left to CI. No API file was changed, so the contract tests of the API were not run.
- With a screen reader, or in another browser than Chromium.

## For the orchestrator to look at in a browser

1. `/dr#plans`, more than 50 plans: sort by RTO, hide a column, page 2, reload, Back. One plan whose detail cannot be read: its group count is missing, not 0.
2. `/dr#executions`, more than 100 executions: no order and the sentence why; "Load more" to the end, then sort; page behind the loaded rows.
3. An execution of an active plan, and one of an archived plan: link, and text with "(archived)".
4. An open running execution with the API stopped: after three attempts the notice with the time of the data and that automatic refresh has stopped; Refresh once the API is back.
5. An open execution with a device that was removed.
6. `/dr#executions&runs.sort=duration.desc` with more than 100 executions: newest first with the sentence that the order comes back; "Load more" to the end brings it back, in the list and the address.
7. With another filter shown, paste `#executions&status=failed&runs.page=2` (more than 50 failed): page 2. Then choose a status: page 1.
8. A reissued code: gone after 15 minutes, after closing and opening the view, and once its recovery moves on.
9. 390 px: cards of both lists; 1024 px: a long plan name in the executions.

## Review summary

Review run: in-session reviewer subagent. It read the code and ran nothing. 2 medium and 6 low findings, all fixed:

1. A list read to its end became a part again on refresh and lost its order.
2. A page waiting for older rows could wait for ever.
3. After a failed "Load more" a later page was not tried again.
4. A read that never answers stopped the automatic refresh without a word.
5. A plan newer than the list was called gone.
6. The list did not hear of an abort when the view was closed at once.
7. Rows of the former filter could show for a moment under the new one.
8. "No answer came" was also said when the server had answered with an error.

Items 2 and 7 have no test of their own. The fixes were part of what the review of round 2 read.

## Needs the API

- The name of a device that is gone: only its id is known.
- Reasons for a stopped run, errors of groups and devices, and reasons of recoveries: English sentences without a code.
- A total and an order of executions over parts.
- The number of groups in the list of plans; it is read plan by plan today.

## Left

- Copying a recovery code that fails says nothing (`handleCopyCode` in `DRExecutionView.tsx`). Not among the findings.
- "Reset columns" while an order waits: the saved order is cleared, the waiting one still comes back. The shared list does not tell the page of a reset.

## Decisions for the owner

- Is `#plan=<id>` the right form for a link to a plan, or should the editor get an address of its own?
- Are three failed attempts and 30 seconds without an answer the right limits for the automatic refresh? "Load more" and the detail of a plan now have the same 30 seconds.
- An automatic refresh whose search the server cut short keeps the end of a list (round 2, point 1). Is it right that only Refresh opens it again?

## Refused calls

None.

## Notes

One private note for the orchestrator: `apps/api/src/routes/dr.ts`.

## Release note

Disaster recovery: the lists of plans and executions can be sorted, their columns chosen and paged, and an execution leads to its plan and devices.

## Pull request text

Title: `feat(web): recovery plans and executions with order, columns and pages`

```markdown
## Summary

- The lists of recovery plans and executions use the shared `ObjectList`: order, column choice, pages, cards on a phone. Order, page and size are in the address. Executions come in parts, so an order is offered once all are read, and the page says so until then.
- An execution leads to its plan (`#plan=<id>`) and its devices. An archived or gone plan and a gone device say so.
- A running execution is read one read at a time, not while the browser tab is hidden, and the page says when it gave up.
- A recovery action whose outcome is not known is called neither done nor failed. A recovery code leaves the screen once it may not work any more.
- An order chosen for executions that are not all loaded comes back once they are. A link with a filter opens at its page.
- After an organization switch no message of the former one is shown.
- Units, estimate, progress and unknown status words are translated in all 8 locales.

## Linked Issues

Refs #14986, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the disaster recovery page

## Type of Change

- [x] New feature

## Testing

- [x] Existing tests pass: `src/components/dr` 297, `src/components/shared` 1608, `src/lib/__tests__` + `src/lib/i18n` + `src/locales` 1961, tests that read the source 4141 (190 files), `pnpm pre-pr` 62 of 62
- [x] Added new tests
- [x] Manual testing: `/dr` in Chromium at 390, 1024 and 1280 px with made-up API answers; order, Back and links with a filter and page again after the last larger change

**Not verified:** a real API or recovery run; the whole web and API suites (left to CI); a screen reader; the translations by native speakers.

## UI coherence (section 6)

- Page type: list page with tabs (existing page).
- Shared parts: `ObjectList` (list, order, columns, paging, row actions, cards), `SearchBox`, `FilterSelect`, `Dialog`, `ConfirmDialog`, `EntityLink`, `MissingValue`, `ErrorState`.
- Hand-written tables, overlays, tab strips and search boxes added: 0; both lists went from `ListTable` and `ListCards` to `ObjectList`. Local formatters: `drLabels.tsx` keeps thin wrappers over the shared date format and `Intl` units for minutes.
- New nouns: none.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts and the count of hand-written parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburEx6qQZ7dYowbeYxk
```

## Round 2

| point | what | result |
|---|---|---|
| 1 | a list called complete that is not | Held, fixed. One limit: an automatic refresh that got a short page, where the server stopped searching, keeps the end; else the order of such a viewer would be lost every few seconds. Refresh by hand goes on from the fresh cursor, and so does any full page. |
| 2 | an unreadable answer counted as cancelled | Held, fixed. The answer must hold this recovery, ended; anything else is not known. |
| 3 | a code that may not work is still offered | Held, fixed: unknown or refused (409) cancellation, recovery no longer waiting, end of validity, view closed or on another execution, late answer. "Written to storage, address or log" did not hold; a test now guards it (it passed at once). |
| 4 | a row that stays "Running" | Held, fixed. The list says it could not be refreshed, with the old time, and the read counts as failed. |
| 5 | order and page from the address | Held, both fixed without a change to the shared list. (a) The order leaves the address while it waits, the page says so, and it comes back. (b) A link opens at its page; choosing a filter goes to page 1. The same for plans. |
| 6 | a read that never ends | Held, fixed for "Load more", each plan's detail and each single row: 30 seconds over the whole answer. Each group count is shown when it is there. |
| 7 | "Completed: Not reported" on a running execution | Held, fixed: "Still running". A waiting execution has no such line, and "Not started yet" where it has no start. |
| 8 | test rows with one status | Held, fixed: different statuses and durations. |
| 9 | documentation | Done in `backup/disaster-recovery.mdx`. |

Seen red: a test for every fix of points 1 to 8, and for the review's fixes except the two named here. Not seen red: the guard for the code in storage, the single row whose answer never ends (added after its fix), and the check that the order is never written into the address of another page (no test).

Browser, round 2 (Chromium, 1280 px, made-up answers, on `f9285cd633`): link with an order, open an execution, Back, "Load more", a pasted link with filter and page, Back, a filter chosen in the page. The address and the first row agreed at each step.

Review run: in-session reviewer subagent. It read `f9285cd633` and ran nothing. 2 medium and 6 low findings. Fixed in `893f8a80c7`: a waiting execution said "Still running"; the automatic refresh reopened a finished list; the page stayed when a filter was chosen after a failed read; a refused cancellation left the code; a row no longer in the list could fail the refresh; the address of another page; missing tests. Left: "Reset columns" (see "Left"). These fixes were not reviewed again.
