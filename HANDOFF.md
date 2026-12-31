| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/ai-agents/runs` | F4: runs cannot be filtered by trigger, verdict, device or date | fixed | shared `FilterBar`; the route takes the same filters |
| 2 | `/ai-agents/impact` | F1: the figures at the top cannot be opened | fixed | "Tickets triaged" opens its runs. Weekly reports and fleet designs have no tile on the page (PDF rows only); the runs page already reads their links |
| 3 | `/ai-agents/impact` | F5: such a figure uses the shared card's link | fixed | `href` of the shared stat card |

None of the three was fixed already on `main`. Nothing was left.

# AI agent runs: filters, and the impact figure that opens its runs

- Branch: `fix/agent-run-filters`, pushed, `origin/main` merged in. **No pull request**, as ordered.
- About 2,150 changed lines without locale files, tests included. That is slightly over the limit of 2,000; the last part is the reviewer's findings and their tests.

## Pull request text

Title: `feat: filter AI agent runs by trigger, verdict, device and date, and open the runs an impact figure counts`

```markdown
## Summary

- `GET /ai/agents/runs` takes optional filters, joined with AND after the access conditions: `triggerKind`, `verdict` (with `none`), `deviceId`, `queuedFrom` / `queuedTo`, and `counted` with `fromDay` / `toDay`. An unknown value is a 400 that names the parameter. Without them the answer is the same as before.
- The impact rollup and the runs list share one SQL condition per counter (`services/aiAgents/countedRuns.ts`), so a figure and its list describe the same runs. The rollup's tests are not changed.
- `/ai-agents/runs` uses the shared `FilterBar`: agent, status, organization (all organizations only), trigger, verdict, device by name, and time queued (24 hours, 7 days, 30 days, or a range of days). `?agentId=`, `#agent=`, `#status=` and `#org=` still open. A filter that cannot be asked for loads nothing and says so.
- "Tickets triaged" on `/ai-agents/impact` opens the runs it counts, with the days and organization of the page's own answer. A person limited to certain sites gets the figure without a link.

## Linked Issues

Refs #15008, #14905

## Merge Danger

**Door:** two-way (no migration; revert the PR)

**Blast radius:** the AI agent runs list and the AI impact page

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests

- API unit: `src/services/aiAgents` and `src/routes/aiAgents*`, 6034 passed. Contract tests: 9669 passed; the one that failed asked for the new file to be classified, and passes now.
- Real database: 157 passed in 16 files, among them a new one that seeds runs and near misses, rebuilds the rollup and compares each counter with the rows of the list; `aiAgents.routes` passed too.
- Web: `components/aiAgents`, `components/shared`, `components/aiOperator`, 2816 passed; all 196 test files that read the source, 4286 passed.
- `pnpm pre-pr`: 64 passed, 1 not finished (see below).

UI (`docs/agents/ui-coherence.md`, section 6): list page and dashboard. Shared parts: `FilterBar`, `UnreadableFilterState`, `StateRegion`, `DeviceConditionPicker`, `SecurityStatCard`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. The three hand-written filter selects of the page are gone.

**Not verified**
- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is not checked.
- The typecheck of the API test files (`tsconfig.tests.json`) ran out of memory and is left to CI. The source half passed, and the three changed API test files pass when checked alone.
- The whole API and web unit suites, the other integration files and Playwright are left to CI. No Playwright spec uses a control changed here.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDoZc9FcjYL8XkjtAh
```

## Release note

AI agent runs can be filtered by trigger, verdict, device and date, and the filter is part of the link. "Tickets triaged" on the AI impact page opens the runs it counts.

## Decisions for the owner

1. **Time filter.** It is called "Queued", because the list is sorted and filtered by the time a run was queued, not started. A range of days means whole days in the reader's own time zone, both included. The days of an impact link are UTC days, as the figure counts them.
2. **Device.** The bar has a device picker, so a device is chosen by name; `#device=<id>` works too. The filter needs `devices:read` to be offered. A run stays with its organization when a device moves, so the list shows the runs of a device only where the person may see both the run and the device.
3. **The note beside the figure is always shown with the link.** The answer names only its oldest count, and older days are not counted again every night, so the page cannot tell whether the last day was counted. A flag in the answer would allow the note only when it is needed (see below).
4. **The figure can also be higher than the list.** A run counted while it waits for approval and stopped more than 7 days later leaves the list, but its day is not counted again. Found by reading, not reproduced.
5. **"No verdict" also finds runs that are still going**; their rows say "Pending".
6. A filtered list with no live run is not read again in the background, as before with agent and status. So "Last 24 hours" does not pick up a new run until the page is read again.
7. An agent of a link that is not among the agents is still dropped from the filter, as before.

## Needs the API

| figure | what it counts | what it would need |
|---|---|---|
| Alerts judged | alert verdicts | a list of verdicts by day |
| Flagged as noise | alert verdicts of the noise kinds | the same list, with a filter by kind |
| Drafts sent | sent ticket drafts | a list of drafts by outcome and day |
| Fixes executed | executed actions | a list of actions by outcome and day |
| The note at "Tickets triaged" | | "every day of this answer is counted" in `GET /ai/agents/impact` |

The "By organization" table has no links in its cells; it was not in the findings.

No filter needed another index for this work; no query plan was measured.

## Look at in a browser

| page | state |
|---|---|
| `/ai-agents/runs`, all organizations | Add filter shows all seven fields; the three time chips; cost switch at the end of the bar; at 390 px nothing goes sideways |
| `/ai-agents/runs`, one organization | no Organization field; add a device by name |
| `/ai-agents/runs#agent=<id>&status=failed` | two chips with names |
| `/ai-agents/runs#counted=ticketsTriaged&from=<day>&to=<day>` | one chip in words; removing it lists all runs |
| `/ai-agents/runs#device=x` | "cannot be applied here", no rows; Clear loads the list |
| `/ai-agents/impact`, no site limit, tickets triaged above 0 | the card is a link, with a line under the cards |
| `/ai-agents/impact`, person with a site limit | the same card without a link or line |

## Checks

| check | result |
|---|---|
| `vitest run src/services/aiAgents src/routes/aiAgents` (API) | 204 files, 6034 passed, 1 skipped; `src/routes/aiAgents*`, the impact services and the device-read contract again after the last merge: 13 files, 527 passed |
| `vitest run contract` (API) | 293 files, 9669 passed, 3 skipped, 1 failed: the new file had to be classified in `parkedFanout.contract.test.ts`. Done, and that file then passed (9 of 9); the whole set was not run a second time |
| database: `aiAgents.routes`, `aiAgentRunFilters`, `aiAgentImpact`, `aiAgentRunSiteScope` | 4 files, 39 passed |
| database: all files named `aiAgentRun*` or `*impact*`, and the narrative, fleet design and ticket triage ones | 16 files, 157 passed |
| database: `aiAgentRunFilters` again after the review's fixes | 6 passed |
| `tsc --build tsconfig.src.json` (API) | passed |
| `tsc --build tsconfig.tests.json` (API) | **did not finish: out of memory**, three times. Left to CI. The three API test files that changed were type-checked by themselves: no error |
| web: `components/aiAgents`, `components/shared`, `components/aiOperator`, the filter label test | 148 files, 2816 passed; `components/aiAgents` again after the last merge: 20 files, 695 passed |
| web: `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 112 files, 2016 passed, 1 todo, 1 failed: the label baseline still named two removed keys. Fixed; that file then passed (55 of 55) |
| web tests that read the source from disk, after the last merge | 196 of 196 files, 4286 passed, 1 todo |
| lint (API, web), `astro check` (web, docs), shared typecheck | passed, inside `pnpm pre-pr` |
| `pnpm pre-pr` | 64 passed, 1 failed: the API test typecheck above, out of memory. Run after the last code change; a merge of four unrelated commits from `main` followed |
| docs search | `features/ai-agents.mdx` and `features/ai-impact.mdx` now name the filters and the link; no text was wrong |

### Seen red first

- Route: 15 of the first 18 filter tests, and 5 of the first 6 database tests.
- Runs page: 28 of the first 29 filter tests on the old page. The one that passed ("drops the late answer of the former filter") guards what the page already did.
- Impact page: 8 of the first 9 link tests. The one that passed is "is no link when it is 0".
- After the review: 5 web tests and 2 route tests, each before its fix.
- Two guards failed on the change itself and were brought up to date: the list of files that read devices (`parkedFanout.contract.test.ts`) and the label baseline (two removed keys).

## Review

Review run: in-session reviewer subagent. It found no access defect.

| finding | result |
|---|---|
| the note's condition was true almost always, for the wrong reason | fixed: always beside the link, with words that are always true |
| year 0 or an offset of 16 hours or more passed validation and failed in the database | fixed: 400 |
| a held agent filter was dropped once the agents were read, and all runs were listed | fixed |
| a Stop that settled after the filter changed read the former list | fixed |
| Back had no test | test added |
| a figure can be higher than its list | recorded, decision 4 |

## Not verified

- No browser was used. Layout, focus and the look of the bar were not seen.
- The typecheck of the API test files (`tsconfig.tests.json`) ran out of memory and is left to CI. The source half passed, and the three changed API test files pass when checked alone.
- Playwright was not run. No spec names a control that changed.
- The translations are my own and were not read by a native speaker.
- Of the integration files, those named in the table were run; other files that only mention "impact" or `aiAgentRuns` in their text were left to CI.

Refused calls: none. No private note.

## Round 2

Branch `fix/agent-run-filters`, pushed, with the newest `main` merged in. No pull request. Both points held in the code and are fixed; nothing was refused as wrong.

| point | what changed | test that shows it |
|---|---|---|
| 1. A link to an agent that is not in the list | The effect that dropped the condition is gone. The condition stays in the filter and in the address, and the server is asked with it. The chip reads "Agent is an agent that is not in the list" (8 languages), or has the name that the agent's runs carry. The picker offers the agents that were read, and beside them only the one the filter holds. | `RunsListPage.test.tsx`: "shows the runs of that agent, says in words that it is not in the list, and can be let go"; "takes the name of that agent from its runs"; "keeps an agent that is not in the list beside the status"; "asks for an agent that is not in the list in the organization of the address"; the switch to the organization of a link now keeps the agent too |
| 2. An agent or organization that is no id | Nothing is read, and the page says that the filter cannot be applied, as for a device. With one organization selected in the header, an organization that is no id is a chip that can be removed, not a link to another organization. | `RunsListPage.filters.test.tsx`: "reads nothing for an agent that is no id …", "… beside another filter", "… for an organization that is no id …"; "is shown as the filter that cannot be applied, and taking it away lists the runs" |
| 3. The missing test | No code changed; it was right. | `RunsListPage.filters.test.tsx`: "asks from local midnight to local midnight", to summer time and back (America/Denver), chosen in the bar |

- `#agent=%` (a broken escape) used to list all runs. It is no id, so it now says that the filter cannot be applied; that test was changed.
- The test ids `a1`, `org-1` and the like became real ids, because the page no longer takes the short ones.
- A held filter and a failed read of the agents are as they were. While the agents are being read, the chip says "Unknown agent" unless a run names the agent.

**Seen red first:** 11 tests. Nine failed on the code of round 1. The two for the clocks passed on it, so they were seen red on a copy of the code that counts a day as 24 hours.

**Ran**

| check | result |
|---|---|
| `components/aiAgents`, after the merge | 20 files, 701 passed |
| all web tests that read the source from disk (196 of 196 files), with `src/locales` and `src/lib/i18n`, after the merge | 208 files, 4492 passed, 1 todo |
| the filter label test | passed |
| ESLint on the changed files | passed |
| web type check (`astro check`), before the merge of three unrelated commits from `main` | 0 errors |

**Did not run:** API tests and API type check (no API file changed), `pnpm pre-pr`, Playwright, a browser.

**Sentences that are different now**

- "Pull request text", third bullet of the summary: after "`?agentId=`, `#agent=`, `#status=` and `#org=` still open." add "A link to an agent that is not in the list, for example one that is switched off, shows the runs of that agent."
- "Pull request text", Testing: `components/aiAgents` has 701 tests now.
- "Release note": add "A link to the runs of an agent that is switched off shows that agent's runs."
- "Decisions for the owner", 7: no longer true. The agent stays in the filter.
