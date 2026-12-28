# Handoff: AI agent pages say more

PR: #15549, https://github.com/LanternOps/breeze/pull/15549 (branch `fix/ai-agent-pages-say-more`, tip `3abdeeb6a6`, open, not merged). `main` was merged before the last push and had not moved since.

## Review summary

Review run: in-session reviewer subagent. Seven findings, all fixed in `3abdeeb6a6`; the list is in a comment on the PR. One is fixed only in words: a run of an AI task still has "Run again" (see "Needs the API").

## Checks (after the last code change)

| Check | Result |
|---|---|
| Tests of `components/aiAgents`, `fleetDesign`, `aiOperator` | 924 passed (38 files) |
| Tests of `components/shared` | 1525 passed (103 files) |
| Tests of `components/tickets`, `lib/__tests__`, `lib/i18n`, `locales` | 3589 passed, 1 todo (167 files) |
| `eslint src` | clean |
| `astro check` | 0 errors, 0 warnings, 496 hints before the review fixes; run again after them as the web typecheck of `pre-pr`, passed |
| `pnpm pre-pr` | 59 passed, 0 failed, 0 skipped |
| Docs search | no sentence became wrong; no docs change |
| Playwright search | no spec uses a changed control; specs not run |
| API contract tests | not run: nothing they read was changed |

## Seen red first

- Fix memory: 5 (rows, links, address, OS names).
- Runs list: 1 (organization link). Run detail: 10 (organization, clock time, priority, approval links, run again).
- Impact: 5 (menu, organization link, kinds of work, freshness date, chart day).
- Fleet design: 4 (blockers, drift, roles, refused rollback items). The last one stayed red after the words were in, which showed that the page removed the refusals.
- Operator: 7 for the list (organization, state filter, slower update), 1 for the recipe card, 2 for the task.
- Review fixes: 10.

## Refused calls

None.

## Not verified

- No page was looked at in a browser; the layout at 390, 1024 and 1280 px was only read in the code.
- Playwright specs were not run. Whole web, API, agent and integration suites are left to CI, whose result was not awaited.
- The texts in the seven other languages are machine-drafted, pending native review.

## Findings (42)

| # | Page | Result | Evidence or reason |
|---|---|---|---|
| 1 | several | needs the API | Devices that come with an id and a name are links now; the runs list and the ticket triage band send no device name (or no id). |
| 2 | several | fixed | Fix memory keeps tab, search and filters in the hash (runs did already, see 13); operator tasks keep the state filter. |
| 3 | fix-memory F1 | was fixed already | A failed next page keeps the rows (`moreError`), Retry asks for the same page. |
| 4 | fix-memory F2 | was fixed already | Note `fix-steps-truncated`. |
| 5 | fleet-design F4 | was fixed already | The list reads `appliedCount` of each design. |
| 6 | fleet-design F5 | was fixed already | Notice `fleet-design-run-failed`. |
| 7 | fleet-design F6 | was fixed already | `ConfirmDialog` before a rollback, page and drawer. |
| 8 | fleet-design F7 | was fixed already | The correction names and links its device; its roles are words since this PR. |
| 9 | fleet-design F8 | was fixed already | `fleet-design-sites-error` with Retry. |
| 10 | fleet-design F9 | was fixed already | The link carries `&orgId=`. The page still has its own choice, see "Decisions". |
| 11 | fleet-design F13 | was fixed already | The design is disabled while another one loads. |
| 12 | impact F2 | was fixed already | The organization has a column; it is a link since this PR. |
| 13 | runs F3 | was fixed already | Status and agent are in the hash. |
| 14 | runs/[id] F3 | was fixed already | `RunTrigger` names and links the record. |
| 15 | runs/[id] F4 | was fixed already | `reportRunHref` opens this run's report. |
| 16 | operator F1 | was fixed already | The row shows device or person, agent and wait reason. |
| 17 | operator F3 | fixed | It updated only while a task was unfinished; now it also looks for new tasks, more slowly, when all are finished or there are none. |
| 18 | operator/tasks F1 | was fixed already | Updates every 10 s while unfinished and says how old it is when an update fails. |
| 19 | operator/tasks F2 | left | The entry in `components/ai-risk/**` has no address, and that folder is not to be touched. |
| 20 | operator/tasks F4 | was fixed already | Agent and ticket are links. |
| 21 | several | fixed | Fix memory, runs, run detail, impact, operator list and task name the organization as a link. |
| 22 | fix-memory F3 | needs the API | Script fixes link already; a playbook fix comes without the playbook's id. |
| 23 | fix-memory F4 | needs the API | The rows are paged by the server, which has no sort parameter. |
| 24 | fleet-design F10 | needs the API | The device list has no filter by a set of ids. |
| 25 | impact F1 | needs the API | No list can be asked for the rows that these counters count. |
| 26 | runs/[id] F5 | fixed | "Run again", for failed full runs on a device. |
| 27 | several | was fixed already | `PageHeader` and `OverflowTabs` on all seven pages. |
| 28 | several | fixed | Roles, functions, compared fields, blocker and refusal reasons, priority, OS names, step names, kinds of work, dates. Built-in fix names are English text from the API. |
| 29 | fix-memory F5 | was fixed already | The dialog has its own text for steps. |
| 30 | fleet-design F11 | was fixed already | The design is a `HashLink`. |
| 31 | fleet-design F12 | was fixed already | Note that the list is cut at 100. |
| 32 | impact F3 | was fixed already | The other bands render when the main report fails. |
| 33 | impact F4 | fixed | Shared `ActionMenu`. |
| 34 | impact F5 | left | A tile that opens what it counts depends on 25. |
| 35 | runs F5 | was fixed already | The page says that the update failed and how old the rows are. |
| 36 | runs F6 | was fixed already | The failed read is said, with Retry. |
| 37 | runs F7 | was fixed already | `RunTrigger` in the list. |
| 38 | runs/[id] F6 | fixed | Each change links to `/approvals#intent-<id>`. |
| 39 | runs/[id] F7 | was fixed already | The category's name is shown. |
| 40 | operator F4 | fixed | The recipe card links to devices and alerts, by the reader's permission. |
| 41 | runs F4 | needs the API | The list accepts agent, status and organization only; the organization follows the switcher in the header. |
| 42 | operator F2 | fixed in part, rest needs the API | Filter by state. Search and "waits for a person" need the API. |

Found on the way and fixed: after a rollback the fleet design page read the design again and removed the list of refused items at once.

## Needs the API

- 1: device name and id in the runs list and in the ticket triage band.
- 22: the playbook's id and name in a fix.
- 23: a sort parameter for the fixes (failure rate first).
- 24: an id set or a device function as a filter of the device list.
- 25 (and 34): a list that returns exactly the rows behind each impact counter.
- 28: built-in fix names as keys instead of English text.
- 41: trigger, verdict, device and date as filters of the runs.
- 42: search, and the wait reason as a filter of the tasks.
- 26: the task a run belongs to, so that "Run again" can be hidden for it; and whether the device is online, so that the question can say so.

## Decisions for the owner

- 10: should Fleet design drop its own organization choice and follow the header? It was left as it is.
- 26: "Run again" always starts a new full manual run with the agent's current settings. It is offered for failed runs of the full profile on a device, started by hand, an alert or an anomaly. A run that belongs to an AI task gets it too, since the run does not name its task; the question says that nothing is carried over.
- 17: with nothing unfinished the task list is read every 30 seconds while its tab is visible. Is that pace right?

## Docs text for pages that were not to be touched

None is wrong now. Optional, for `features/ai-agents.mdx`, section Runs: "A failed run on a device has **Run again**, for people with `ai_agents:write`. It starts a new run of the same agent on the same device with the agent's current settings; the alert, anomaly or AI task that started the failed run is not carried over."

## Look at in a browser (390, 1024 and 1280 px)

| Page | State that shows the change |
|---|---|
| `/ai-agents/fix-memory` | Choose filters and reload; a filter with no rows; organization in a row |
| `/ai-agents/runs` | Organization link in the table and in the cards at 390 px |
| `/ai-agents/runs/[id]` | A failed alert or manual run on a device: "Run again" and its question; a ticket triage run with proposed changes |
| `/ai-agents/impact` | The page menu at 390 px; helpdesk tables with several organizations; the chart's days |
| `/ai-agents/fleet-design` | A design with drift; a preview with blockers; a rollback with refused items |
| `/operator` | State filter, a state without tasks, the Library with a recipe that starts from a device |
| `/operator/tasks/[taskId]` | Organization in the summary, the Events tab of a service recovery |

## Release note

AI agent runs, fleet design, impact, fix memory and AI tasks: organizations are links, filters stay in the address, AI tasks can be filtered by state, a failed run can be started again, and codes are shown as words.

## Private

One private note for the orchestrator: `apps/web/src/components/aiAgents/FixMemoryPage.tsx`.
