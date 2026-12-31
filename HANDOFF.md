# Handoff: recovery plan lists

Branch `fix/recovery-plan-lists`, tip `d245ca0496`. No pull request was opened, as asked. PR number: none. Abort reason: none.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Plans | SF5: no sorting, column choice, pages | fixed | `ObjectList`, all plans in the page. Group count: "loading" while read, missing value when the read failed, never ordered as 0. |
| 2 | Executions | SF5: the same, within what the parts allow | fixed | An order is offered once everything is read; before that the page says why not. No total over a part. A page behind the loaded rows reads on. |
| 3 | Plans, Executions | SF7: order, columns, page not kept | fixed | Order, page and size in the address (`plans.*`, `runs.*`); order, columns and size also in the person's settings. Existing address forms are unchanged. |
| 4 | Executions, open execution | SF9: plans and devices as plain text | fixed, one part needs the API | Plan leads to `#plan=<id>`. A device that can be read leads to the device. Archived, gone and not readable each say so. The real name of a gone device needs the API. |
| 5 | Whole page | SF3: English or raw words, `—`, "m" | fixed, one part needs the API | Unknown words, estimate, progress, durations and missing values are words of the page. Two wrong translations of "Plan" corrected (de-DE, tr-TR). Reasons written by the server stay English. |
| 6a | Dialogs | SF6: actions that skip `runAction` | was fixed already | Seen in `DRExecuteDialog.tsx`, `DRArchivePlanDialog.tsx`, `DRExecutionView.tsx` (`4ba8815d56`, #15007). |
| 6b | Dialogs | SF8: windows by hand | was fixed already | All use the shared `Dialog` / `ConfirmDialog` (`4ba8815d56`). |
| 6c | Open execution | an unknown outcome shown as a failure | fixed | Start, abort and archive did this already. Cancelling a recovery now says it is not known and reads the run again. Reissuing a code says it is not known and that the earlier code may no longer work; it takes that code away. |
| 7 | Whole page | after an organization switch | fixed | Rows and late answers were dropped already; late messages now too. |
| 8 | Both lists | a list that cannot be read again | was fixed already | It kept its rows and said how old they are (`DRDashboard.tsx`). The open execution now states the time too. |
| 9 | Executions, open execution | automatic reading | fixed | One read at a time, stops at the end of the run, pauses in a hidden tab, says when it gave up. |

**Why `#plan=<id>`:** `#q=<name>` also matches plans whose name contains that name, and the editor has no address and needs write permission. `#plan=<id>` shows exactly one plan with read permission. The plans tab then shows the plan as a filter that can be cleared. An unknown id shows the whole list.

## What the brief asked and where it stands

- Test first: done, with the exceptions under "Seen red".
- One commit for each list: `a2cb8508cd`, `8cd8819abf`. The rest: `8cfd278707`, `8469f87b17`, `d245ca0496`, and one merge of `main`.
- Size: 1,397 lines added and 305 removed without locale files.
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

After the last code change:

| Check | Result |
|---|---|
| `vitest run src/components/dr` | 264 passed (15 files) |
| `vitest run src/components/shared` | 1608 passed (107 files) |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1961 passed, 1 todo (109 files) |
| every web test that reads the source from disk | 190 files, 4141 passed, 1 todo |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped (with eslint and typecheck of web, typecheck of docs) |

`astro check` (0 errors, 0 warnings) was started before the review fixes. After them, only the web typecheck inside `pnpm pre-pr` covers the code.

Browser: `/dr` on the dev server with made-up API answers at 390, 1024 and 1280 px, for both lists, one plan by link, and an open execution. The page did not move sideways. In the pictures looked at (390 and 1024 lists, 1280 open execution and single plan) row actions were visible at 1024 and 1280. A first-visit tour covered part of each picture. The minimum width of the plan column was added after that and not looked at again.

**Seen red:**
- plans list 8 of 8; executions list 7 of 15
- links, automatic reading, organization switch, unknown outcome: 23 failed
- review findings: 6 failed

Not seen red: "says so as a message when the view was closed meanwhile", the new case in `drExecutionList.test.ts`, "says nothing once another organization is chosen" for an abort (it passed at once). The minimum width has no test.

## Not verified

- Against a real API or a real recovery run.
- The whole web suite and the whole API suite: left to CI. No API file was changed, so the contract tests of the API were not run.
- With a screen reader, or in another browser than Chromium.

## For the orchestrator to look at in a browser

1. `/dr#plans`, more than 50 plans: sort by RTO, hide a column, page 2, reload, Back. One plan whose detail cannot be read: its group count is missing, not 0.
2. `/dr#executions`, more than 100 executions: no order and the sentence why; "Load more" to the end, then sort; page behind the loaded rows.
3. An execution of an active plan, and one of an archived plan: link, and text with "(archived)".
4. An open running execution with the API stopped: after three attempts the notice with the time of the data and that automatic refresh has stopped; Refresh once the API is back.
5. An open execution with a device that was removed.
6. 390 px: cards of both lists; 1024 px: a long plan name in the executions.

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

Items 2 and 7 have no test of their own. The fixes were not reviewed a second time.

## Needs the API

- The name of a device that is gone: only its id is known.
- Reasons for a stopped run, errors of groups and devices, and reasons of recoveries: English sentences without a code.
- A total and an order of executions over parts.
- The number of groups in the list of plans; it is read plan by plan today.

## Left

- Copying a recovery code that fails says nothing (`handleCopyCode` in `DRExecutionView.tsx`). Not among the findings.

## Decisions for the owner

- Is `#plan=<id>` the right form for a link to a plan, or should the editor get an address of its own?
- Are three failed attempts and 30 seconds without an answer the right limits for the automatic refresh?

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
- A recovery action whose outcome is not known is not called failed. After an organization switch no message of the former one is shown.
- Units, estimate, progress and unknown status words are translated in all 8 locales.

## Linked Issues

Refs #14986, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the disaster recovery page

## Type of Change

- [x] New feature

## Testing

- [x] Existing tests pass: `src/components/dr` 264, `src/components/shared` 1608, `src/lib/__tests__` + `src/lib/i18n` + `src/locales` 1961, tests that read the source 4141 (190 files), `pnpm pre-pr` 62 of 62
- [x] Added new tests
- [x] Manual testing: `/dr` in Chromium at 390, 1024 and 1280 px with made-up API answers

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
