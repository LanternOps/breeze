# Handoff: AI agent and task pages say more

PR: #15421, https://github.com/LanternOps/breeze/pull/15421
Branch: `fix/ai-agent-pages-say-more`, base `main`. Not merged, no issue closed.

## Points

Diff without locales and tests: 1,652 changed lines (950 after point 6), below the 2,500 limit, so all nine points were done.

| Point | Held on main | What changed | Test | Seen red |
|---|---|---|---|---|
| 1 Fix memory | Yes, except: a fix that is a playbook has no page to link to, so it stays text | Failed "Load more" keeps rows and retries from there; steps cut at 100 said; steps dialog has its own words; script fixes link (`scripts:read`) | `FixMemoryPage.test.tsx`, `fixMemory.test.ts` | web 4, API 2 |
| 2 Fleet design | Yes, except: the sites of another organization were already kept out on main (test kept) | Applied count from the ledger for every design; failed run said; Roll back asks; device of a corrected role named; sites error said; buttons off while loading; links carry the organization; rows are links; cut at 100 said | `FleetDesignPage.test.tsx`, `fleetDesign.test.ts`, `listing.test.ts` | web 18, API 6 |
| 3 Impact | Yes | Organization column in the helpdesk tables; parts with their own read survive a failed report | `ImpactHelpdeskBand.test.tsx`, `ImpactPage.test.tsx` | 3 |
| 4 Runs | Yes | Status and agent in the address; failed update and unreadable agents said; trigger names alert or ticket | `RunsListPage.test.tsx`, `aiAgents.test.ts` | web 7, API red too |
| 5 Run record | Yes | Trigger named and linked; "Open report" opens the report of this run; category name shown | `RunDetailPage.test.tsx`, `ReportsList.openRun.test.tsx`, `aiAgents.test.ts` | 7 |
| 6 Tasks | Yes | 10 s refresh while unfinished, visible tab only; age of the data on failure; device or person, agent and wait reason in the row; links; "Reveal" goes to the approvals | `OperatorTaskList.test.tsx`, `OperatorTaskDetail.test.tsx` | 8 |
| 7 Chat | Yes | Cut list and search said; device names (`devices:read`); ticket message has "Open ticket"; closed tab says so | `useAiConversationSource.test.ts`, `workspaceStore*.test.ts`, `ai.sessionDeviceNames.test.ts` | web 13, API 7 |
| 8 AI settings | Yes | Linked agent disabled or gone said; "Open run" after "Run now"; organization named on script authoring and usage; usage cut at 50 said; tool source scope named; discovery survives a failed read and says when it goes on | `AiAgentsPage.test.tsx`, `AiUsagePage*.test.tsx`, `ScriptAuthoringPage.test.tsx`, `ToolSourceForm.test.tsx`, `ToolSourceDetail.test.tsx` | 11 |
| 9 All pages | Yes | `PageHeader` and `OverflowTabs` in place of own headers and tab strips; device links in patch plan and apply preview; fix memory, fleet design and AI tasks in the header search; raw states and chat errors into the locales | `paletteIndex.test.ts`, `CommandPalette.maturity.test.tsx`, `no-handwritten-tablist.test.ts`, page tests | 16 (two were first red through a mistake in the test, corrected) |

## Left as it is, and why

- The chat's own tab bar stays hand-written: its tabs close and rename, which the shared strip cannot do.
- Run, task and tool source records use the shared header but not `RecordPage`. That is a layout migration of its own; they stay in that guard's baseline.
- The Settings → AI hub is not a search result itself; every card on it is.
- The chat list is shared with the side panel's History, which now also says where it ends and names devices.
- The Reports page got one additive address, `#run/<report>/<run>`, because a report run has no page of its own.

## Decisions for the owner

1. "Reveal" opens the approvals tab of the AI risk page, not the one entry: that page has no address per entry and was not to be changed. Should it get one?
2. A task does not store the ticket it was started from, so the ticket linked is the task's ticket target. Storing the origin needs a schema change.
3. A category suggested by an agent is not named for partner users limited to some organizations, the same rule as `GET /ticket-categories`.
4. Should playbooks get a page, so that a playbook fix can link to it?

One private note for the orchestrator: `apps/api/src/routes/fixMemory.ts`.

## Review

One in-session reviewer subagent read the diff: no tenant or permission leak found; 2 important and 9 minor findings. All 11 were fixed, each web behaviour with a test that failed first:
stale Applied count after a rollback; a slow task update dropped at every tick; a task that is gone kept being read; the chat list said "cut" at exactly 20; the search claimed more conversations than it knew; a lost chat without a reason; failed updates of a live run not said; updates behind the Library tab; an opened report run outside the rows read; an organization shown by its id; two API tests that did not pin their conditions (test only).

## Checks

- Whole web suite, 4 shards (`vitest --run --shard=N/4`): 46,939 passed, 1 todo, 0 failed.
- Whole API suite, 8 shards (`vitest run --shard=N/8`): 152,992 passed, 485 failed. 480 of the failures come from the local run configuration and pass without it. The other 5 fail in the same way on unmodified `origin/main` and are in files this branch does not touch: `ipAllowlistMode.config` (2), `logForwarding.socket` (1), `quotePdf.classicRegression` (1), `discovery-report` (1).
- After merging the current `origin/main`: affected web directories, locale suites and guards 14,545 passed, 1 todo; changed API test files 469 passed.
- Integration: `aiSessionList` and `topologyAiSessionHistory` 7 of 7.
- `astro check`: 0 errors. API runtime typecheck (`tsconfig.src.json`), shared typecheck and eslint on the changed files: clean.
- `pnpm pre-pr`: all contract scripts and eslint passed, 2 typechecks failed. The web one found a missing property, since fixed. The API test-file typecheck ran out of memory, see "Not verified".

Comments on the PR: the review summary, and after the last push the request for the security review.

## Not verified

- The pages were not opened in a browser, and no E2E test was run.
- The whole API test-file typecheck does not fit in the memory available; the runtime half passed whole, and of the test half only the 184 files that import a changed module were checked. CI checks all.
- The translations are machine-drafted.
- CI had only just started when this was written; its result was not awaited.
- The whole suites ran before the last merge of `origin/main` (no file in common with this branch); after it only the affected suites ran again.

## Refused calls

No GitHub write was refused.
