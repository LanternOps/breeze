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

## Pull request

https://github.com/LanternOps/breeze/pull/15007, branch `fix/dr-true-states`, tip `30cbd9a5bedb8b8e1e5bd4bdcf3de55685c43632`. Not merged, no issue closed.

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
| API unit: `routes/dr`, `services/dr*`, `aiToolsDR*`, `encryptedColumnCoverage` | 13 files, 588 passed |
| API integration on a real database, files with `dr` in the name | 10 files, 135 passed. Run after the first merge of `main`; no DR or API file of the branch changed since. Stack and docker stopped |
| API `vitest run contract` | 291 files, 9,684 passed, 3 skipped |
| Web `components/dr` | 12 files, 170 passed |
| Web `components/shared` | 103 files, 1,531 passed |
| Web `src/lib/__tests__` + `pageFilterFieldLabels.test.tsx` | 55 files, 1,006 passed, 1 todo |
| Web `lib/i18n` + `locales` | 990 passed |
| `astro check` | 6,217 files, 0 errors, on the last commit |
| `pnpm pre-pr` | run complete once, **not green**: contracts, ESLint (api, web) and docs typecheck pass; web typecheck found one error, fixed since (`astro check`, ESLint of the changed files and the DR page tests run again, not the whole gate); **the API typecheck ran out of memory in its test half**. Its source half and the nine changed API test files type-check. The full one is left to CI |
| Browser, mocked API answers, 390 / 1024 / 1280 px | no sideways push, Execute in view, Back closes the execution, no hydration error |
| Docs | `backup/disaster-recovery.mdx` follows the new controls |
| Playwright specs | none uses `/dr`; none adapted, none run |

## Seen red

- `POST /dr/plans` with groups: with only the devices given to the shared check, 4 of 15 cases failed (host at another site, host of another organization, host without a device, allowed groups).
- All 31 new web tests on the code before part 2. Most list tests stopped at the first missing piece (no such table or tab), and the server-render test at its time limit, so guards behind them were checked by taking them out: address after a switch, archived in red, foreign rows in the offline count, cancel without the permission. Each failed.
- Taking out the late-answer guard of a filter failed no test at first. The test was made stricter and then failed.
- Fixes after the review: 5 tests red. Both guards for overlapping reads of the lists were seen red with the guard out; the same guard of the execution view was not tried.

## Review

Review run: in-session reviewer subagent. No critical finding, 9 in all: 3 medium, 6 low. Fixed: dropped "Load more", unknown device count not said, missing tests for overlapping reads, status sent though not changed, group counts lost after a failed refresh, a failed name read shown as "Unknown user", a Back test that did not go back. Not fixed: the two under "Decisions for the owner", 1 and 2.

## Refused calls

None. The body of the `@strix-security review` comment got the "Generated by Claude Code" footer added on the way, so it is not only that line: check that the review started, and post the line again if it did not.

## Not verified

- No rehearsal, failover, failback or abort ran against a real API or an agent; the browser run used mocked answers.
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

1. **Needs the API:** if the answer to creating a group or plan is lost after the server saved it, saving again makes a second one. It is the same on `main`. A request key on the server would close it.
2. A refresh reads at most the 500 newest executions. Rows loaded beyond that keep their last state until the page is opened again.
3. The plan editor still closes on Escape without asking about typed text. It was no finding, so it was left; some of its messages are still English only.
4. A run without a recorded person reads "System".
5. When the number of devices cannot be read, a rehearsal can still be started; the dialog says that the number is not known.
6. The session also named a branch of its own; the branches of the brief were used instead.

## Look at in a browser

Only `/dr`:

- Plans: one active and one archived plan. The archived one is grey and says why Execute is off. Row menu: Edit, Show executions, Archive.
- Execute on the active plan: a rehearsal names plan and devices. Failover, then Continue: groups, offline devices, name to type.
- Executions with a running and an aborted run: filter by plan and status, open one, press Back.
- An open running execution: Abort execution, with its question.
- A user with read access only: no Create Plan, Execute, Edit, Archive or Abort.

## Release note

**Disaster recovery: a plan saves what was typed, an execution shows what ran** (#14917). A new plan and its recovery groups are saved together or not at all, and an emptied description, target, dependency or duration is cleared. An execution shows the groups and devices recorded for it, not the plan's groups of today; after an abort, the group under way reads "Stopped". Failed reads say so instead of showing an empty list, and older executions can be loaded. A failover or failback now asks first and is confirmed by typing the plan's name; it shows the plan's groups and how many devices are offline, and is refused if the plan changes before it starts. Plans can be searched, executions filtered by plan and status, and a plan archived from its row. An execution names who started it. The AI assistant answers the recorded groups too. API: `POST /dr/plans/:id/execute` takes the plan's `updatedAt` and answers `dr_plan_changed` when it differs; `GET /dr/executions/:id` answers the recorded `groups` plus `groupsRecorded`; `GET /dr/executions` takes `cursor` and answers `page`; `POST /dr/plans` takes `groups`.
