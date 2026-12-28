# Handoff: recovery plan pages (`/dr`)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/dr` editor | F1 half-saved new plan | was fixed already | plan and groups are one request; `DRPlanEditor.save.test.tsx` |
| 2 | `/dr` editor | F2 emptied fields not saved | was fixed already | sent as `null`; `DRPlanEditor.save.test.tsx` |
| 3 | `/dr` execution | F3 groups that were not part of the run | was fixed already | recorded groups; `DRExecutionView.recorded.test.tsx` |
| 4 | `/dr` execution | F4 aborted group keeps "running" | was fixed already | reads "Stopped"; same test file |
| 5 | `/dr` execution | F5 second execution shows the first | was fixed already | same test file; a test for overlapping answers added now |
| 6 | `/dr` plans | F8 unread plan shows 0 groups | was fixed already | `DRDashboard.reads.test.tsx`; now also right after a failed refresh |
| 7 | `/dr` start | F9 failover starts like a rehearsal | was fixed already | `DRDashboard.start.test.tsx`; the question now also says how many devices are offline |
| 8 | `/dr` plans | F10 Execute on an archived plan | was fixed already | disabled with its reason in the row; `DRDashboard.start.test.tsx` |
| 9 | `/dr` execution | F11 cancelling a recovery asks nothing | was fixed already | `DRExecutionView.test.tsx`; the question now names plan and type |
| 10 | `/dr` executions | F12 only the newest 100 | was fixed already | `DRDashboard.reads.test.tsx`; a "Load more" that a refresh could drop is fixed now |
| 11 | `/dr` executions | F13 failed refresh says nothing | was fixed already | `DRDashboard.reads.test.tsx` |
| 12 | `/dr` executions | F14 piece of an id as "Initiated by" | fixed | name with link, "You", "System", "Another user", "Unknown user" |
| 13 | `/dr` plans | F15 archive only in the form | fixed | Archive in the row menu, with a question |
| 14 | `/dr` both lists | F16 no search or filter | fixed | search and status on plans; plan and status on executions, filtered by the server; in the address |
| 15 | `/dr` start and abort | F18 reason behind the dialog | fixed | start: was fixed already; abort: now in the open question |
| 16 | `/dr` | F19 the server's words, archived in red | fixed | words in 8 languages, archived is grey |

Nothing was left for size. The change for part 2 is about 1,600 added lines without locale files.

## Round 2

All eight points held. Tests are in `apps/web/src/components/dr/` unless a path is given.

| Point | Result | Where | Test |
|---|---|---|---|
| 1. "Not run" for a restore a device has | fixed: the recorded dispatches are looked at first. Sent, or its group was being sent: "Unknown, may have started", with a note to check the devices | `drExecutionProgress.ts` (`unsettledDevice`), `DRExecutionView.tsx` | `DRExecutionView.recorded.test.tsx`: "says of a stopped run that a device may have started unless it is certain" (6 cases) |
| 2. A run that may no longer be seen | fixed: a 403 or 404 clears devices, actions, codes, open questions and the second-factor prompt; answers under way are not shown any more | `DRExecutionView.tsx` (`dropExecution`) | `DRExecutionView.actions.test.tsx`: "an execution that may no longer be seen" |
| 3. A lost answer to a start | fixed: the runs of the plan are read and the one that is there is opened; start is offered again only when there is none; if that read fails, only "Check again". The same for abort and archive. What is sent did not change | `DRExecuteDialog.tsx`, `DRExecutionView.tsx`, `DRArchivePlanDialog.tsx`, `drAnswer.ts` | `DRDashboard.start.test.tsx`: "a start that got no answer"; `DRExecutionView.actions.test.tsx`: "an abort that got no answer"; `DRDashboard.lists.test.tsx`: "without an answer" |
| 4. Two groups that wait for each other | fixed in `POST /dr/plans`, both group routes and `manage_dr_plan`: `400` `group_dependency_runs_later`; also moving a group behind its dependent, and circles among equal numbers. A stored plan stays readable, can be renamed, and the editor names the two groups | `apps/api/src/services/drPlanWrites.ts` (`assertDependencyOrder`), `routes/dr.ts`, `services/aiToolsDR.ts`; web `drPlanOrder.ts`, `DRPlanEditor.tsx`, `DRPlanGroupCard.tsx` | `drPlanWrites.test.ts`, `routes/dr.test.ts`, `aiToolsDR.test.ts`, `drPlanWriteLock.integration.test.ts`; web `DRPlanEditor.save.test.tsx`: "a group that depends on a group that runs later", `drPlanOrder.test.ts` |
| 5. Saved, but still executable | fixed: after a save without an answer the stored plan is read before comparing, typed text stays, a group that was made all the same is not made twice; if the read fails nothing is sent | `DRPlanEditor.tsx` (`readStoredPlan`, `matchStoredGroups`) | `DRPlanEditor.save.test.tsx`: "a save that got no answer" |
| 6. The question before a failover | fixed: each group with its step and what it does, 8 languages; the sentence about aborting depends on the steps | `DRExecuteDialog.tsx`, `locales/*/backup.json` | `DRDashboard.start.test.tsx`: "the question says what each group does" (mixed steps, only rebuilds) |
| 7. Runs that stay "running" | fixed: such a run is read on its own, or taken out, and the list then goes on from the fresh position | `drExecutionList.ts` (`settleRows`), `useDrDashboardData.ts` | `drExecutionList.test.ts`; `DRDashboard.reads.test.tsx`: "a running execution that a refresh no longer returns" |
| 8. Cancel of a bare-metal recovery | fixed: sends `{}`. The fault is on `main` too, said in the pull request. Reissuing a code reads no body and was not affected | `DRExecutionView.tsx` | `DRExecutionView.actions.test.tsx`: "cancels a recovery with a body the server accepts" |
| Missing: older server that ignores `groups` | fixed: the editor says that the groups were not saved and goes on with that plan | `DRPlanEditor.tsx` | `DRPlanEditor.save.test.tsx`: "a server that saves the plan but not its groups" |

Point 4, by reading only: in the present code the reconcile ends such a run as failed ("No eligible DR group could be dispatched") and does not wait for ever. The plan could not run either way.

**Seen red in round 2:** 11 API cases before the API change; 38 of 211 web tests of the page before the web change. `drPlanOrder.test.ts` was written after its code; with either of its two ordering rules taken out, 2 of its 4 tests fail.

## Needs the API

- **A request key for a start** (`POST /dr/plans/:id/execute`): the page can only guess from the runs of the plan which one is its own. If someone else starts and finishes a run of the same type meanwhile, that one is opened as if it were this one.
- **A request key for creating a plan** (`POST /dr/plans`): after a lost answer the editor can only point to the list; saving again may make a second plan.
- Saving a whole plan in one request: changes to an existing plan are still one request per group.

## Pull request

https://github.com/LanternOps/breeze/pull/15007, branch `fix/dr-true-states`, tip `4f692a58261aee0216b2f991edc9fb6cf8daec6a`. Not merged, no issue closed.

## Conflicts resolved

`main` was merged with merge commits, no rebase. For starting, claiming and checking, `main` was kept everywhere.

| File | Kept |
|---|---|
| `apps/api/src/routes/dr.ts` | `main`: device checks, start, abort. Branch on top: paging, recorded groups, `updatedAt`, `groups` in `POST /dr/plans`, each through the shared check with the whole group |
| `apps/api/src/services/drPlanWrites.ts` | the branch's one insert for a group, with `main`'s recovered-device rule, for both routes |
| `apps/api/src/services/aiToolsDR.ts` | `main`'s checks and answer view; the branch's recorded groups |
| `apps/api/src/services/drExecutionService.ts` | `main`'s rehearsal check; the branch's revision check beside it |
| `apps/api/src/services/drExecutionView.ts` | both; a helper that the merge doubled was removed |
| `apps/api/src/services/drExecutionView.test.ts` | the tests of both sides |
| `apps/api/src/services/aiToolsDR.siteScope.test.ts` | the branch's order of reads, `main`'s ids |
| `apps/web/src/components/dr/DRDashboard.tsx` | the branch's page, `main`'s Back handling and rehearsal rule |
| `apps/web/src/components/dr/DRPlanEditor.tsx` | the branch's save; `main`'s "send only changed fields" and hidden-host check |
| `apps/web/src/locales/*/backup.json` (8 files) | the keys of both sides |
| `docs/release-notes/next-release-draft.md` | `main` (also not to be edited) |

## Checks

| Check | Result |
|---|---|
| API unit: `routes/dr`, `services/dr*`, `aiToolsDR*`, `encryptedColumnCoverage`, two docs-index suites | 15 files, 656 passed |
| API integration on a real database, files with `dr` in the name | 10 files, 136 passed, on the last commit. The first run had 1 failure: an older test relied on a dependent group without an order number; it names one now, the refusal is a case of its own. Stack and docker stopped |
| API `vitest run contract` | 291 files, 9,684 passed, 3 skipped |
| Web `components/dr` | 13 files, 215 passed |
| Web `components/shared` | 103 files, 1,531 passed (3 shards) |
| Web `src/lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels.test.tsx` | 108 files, 1,996 passed, 1 todo. First run: 1 failed, the guard for changing requests (a helper around `runAction` in the editor); fixed in the code, no exemption added and all of it run again on the last commit |
| `astro check` | passes inside `pre-pr`, on the last commit |
| `pnpm pre-pr` | run complete on the last commit, **not green: 62 of 63 checks pass**. ESLint, the contracts and the typechecks of web (0 errors) and docs pass. The API typecheck did not complete: its test half ran out of memory. Its source half (`tsc --build tsconfig.src.json`) passes, and so does a typecheck of the 12 changed API test files. The full one is left to CI. |
| Browser, mocked API answers, 390 / 1024 / 1280 px | no sideways push in the lists, the question with six different steps and the editor with a wrong dependency; start button in view. In a narrow window the list of groups scrolls inside the question |
| Docs | `backup/disaster-recovery.mdx` and `backup/api-reference.mdx` follow the new controls and the order rule; their two entries in the assistant's `docsIndex.json` were brought up to date, other stale entries there were left |
| Playwright specs | none uses `/dr`; none adapted, none run |

## Seen red (round 1)

- `POST /dr/plans` with groups: with only the devices given to the shared check, 4 of 15 cases failed (host at another site, host of another organization, host without a device, allowed groups).
- All 31 new web tests on the code before part 2. Most list tests stopped at the first missing piece (no such table or tab), and the server-render test at its time limit, so guards behind them were checked by taking them out: address after a switch, archived in red, foreign rows in the offline count, cancel without the permission. Each failed.
- Taking out the late-answer guard of a filter failed no test at first. The test was made stricter and then failed.
- Fixes after the review: 5 tests red. Both guards for overlapping reads of the lists were seen red with the guard out; the same guard of the execution view was not tried.

## Review (round 1)

Review run: in-session reviewer subagent. No critical finding, 9 in all: 3 medium, 6 low. Fixed: dropped "Load more", unknown device count not said, missing tests for overlapping reads, status sent though not changed, group counts lost after a failed refresh, a failed name read shown as "Unknown user", a Back test that did not go back. Not fixed: the two under "Decisions for the owner", 1 and 2.

Round 2 had no further reviewer: the points came from the independent review.

## Refused calls

None. The body of the `@strix-security review` comment got the "Generated by Claude Code" footer added on the way, so it is not only that line: check that the review started, and post the line again if it did not.

## Not verified

- No rehearsal, failover, failback or abort ran against a real API or an agent; the browser run used mocked answers.
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

1. A group sent to `POST /dr/plans/:id/groups` without a `sequence` has 0, as before. With a dependency on a group of a higher number it is now refused; a script that relied on it has to send the order.
2. When a run is taken out of the list, the older part is read again from the fresh position with "Load more", which may show less than before for a moment. Of rows beyond the newest 500 only those under way are read again.
3. The plan editor still closes on Escape without asking about typed text. It was no finding, so it was left; some of its messages are still English only.
4. A run without a recorded person reads "System".
5. When the number of devices cannot be read, a rehearsal can still be started; the dialog says that the number is not known.
6. The session also named a branch of its own; the branches of the brief were used instead.

7. When the runs before a start could not be read and only ended runs are there afterwards, none is taken for this one: the dialog says that it is not known.
8. The step "Bare-metal recover (boot media)" is described in the docs as booting recovery media, while the run sends it to the device as a command. The question says what it does to the device; whether step and docs agree is worth a look.

## Look at in a browser

Only `/dr`:

- Plans: one active and one archived plan. The archived one is grey and says why Execute is off. Row menu: Edit, Show executions, Archive.
- Execute on the active plan: a rehearsal names plan and devices. Failover, then Continue: groups, offline devices, name to type.
- Executions with a running and an aborted run: filter by plan and status, open one, press Back.
- A plan with different steps, Failover, then Continue: every group says what it does.
- An open running execution: Abort execution, with its question.
- A user with read access only: no Create Plan, Execute, Edit, Archive or Abort.

## Release note

**Disaster recovery: a plan saves what was typed, an execution shows what ran** (#14917). A new plan and its recovery groups are saved together or not at all, and an emptied description, target, dependency or duration is cleared. An execution shows the groups and devices recorded for it, not the plan's groups of today; after an abort, the group under way reads "Stopped". Failed reads say so instead of showing an empty list, and older executions can be loaded. A failover or failback now asks first and is confirmed by typing the plan's name; it shows the plan's groups and how many devices are offline, and is refused if the plan changes before it starts. Plans can be searched, executions filtered by plan and status, and a plan archived from its row. An execution names who started it. The AI assistant answers the recorded groups too. API: `POST /dr/plans/:id/execute` takes the plan's `updatedAt` and answers `dr_plan_changed` when it differs; `GET /dr/executions/:id` answers the recorded `groups` plus `groupsRecorded`; `GET /dr/executions` takes `cursor` and answers `page`; `POST /dr/plans` takes `groups`. A group can only depend on a group that runs before it (`400` `group_dependency_runs_later`). A start, an abort or a save without an answer is checked before it is offered again, the question before a failover says what each group does, and a stopped execution says where a device may have started.
