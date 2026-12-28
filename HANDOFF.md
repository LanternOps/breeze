# Handoff: AI agent and operator pages

PR: #15566, https://github.com/LanternOps/breeze/pull/15566 (branch `fix/ai-agent-and-operator-pages-open-what-they-count`, base `main`)

## Round 2

Reviewed head: `50e286baae`. All nine points hold and are fixed; `apps/api` was not touched. Paths are under `apps/web/src/`.

| Point | Result | Test |
|---|---|---|
| 1. `/operator` contradicts its filter | Fixed. `lib/routeScope.ts` classifies `/operator` as `org-or-all`, so the line above the page says that all organizations are shown. The Library tab handles "no organization chosen" itself already ("Select an organization to see which recipes it can run.") and asks the server nothing; not changed. | `routeScope.test.ts` "the AI tasks work with all orgs selected"; `OperatorWorkspace.test.tsx` "with all organizations in view, lists the tasks of all, and the Library asks for one" (green from the start: it proves the check) |
| 2. A copied link shows another organization's rows | Fixed on both pages with a notice (`aiAgents/LinkOrganization.tsx`): whose link it is, who is shown, "Switch to …" if the person can see that organization, and "Stay with …", which takes it out of the address. The switch keeps the link's other filters (runs: agent and status; AI tasks: tab and state). PR body corrected. | `RunsListPage.test.tsx` "a link for another organization than the one of the header" (3); `OperatorTaskList.test.tsx` "says whose tasks are shown when the link is for another organization, and switches to that one" |
| 3. Live refresh of the AI tasks | Test added. | `OperatorTaskList.test.tsx` "a live update asks for the same organization" |
| 4. Organization that the person may not see, or malformed | Fixed on both pages: "This organization cannot be shown." with "Show all organizations", which keeps the other filters. No Retry, no server sentence. A 403 for an organization that the person does know keeps its former message. The test with the 200 is replaced. | both test files: "says that the organization of the address cannot be shown, and clears it" with 403 and 400, and "a refusal that is not about the organization keeps its own message" |
| 5. Reading goes on after the page is left | Fixed. `lib/readWholeList.ts` also asked for all ends of the pages without looking whether anyone still waits; it now looks between each four. | `FixMemoryPage.test.tsx` "stops between two pages when the page is left", "stops reading when the page is left"; `readWholeList.test.ts` "stops the check of the page ends too, once nobody waits for it" |
| 6. Header looks unpressed while reading | Fixed: the chosen direction shows while it reads, and a second press shows the other one. | "shows the chosen direction while the fixes are read, so a second press is no surprise" |
| 7. Rows disappear when the read for sorting fails | Fixed: the rows stay in their former order, the message above them says that they are not sorted, and the header is unpressed. The next press reads again. Rows of other filters do not stay. | "a failed read for sorting keeps the rows in their order, and the next press reads again", "after a failed read, a press on another column reads for that one", "a failed read for other filters leaves no row of the filters before" |
| 8. Lines without a red test | Tests added; each line was taken out or changed once and a test failed. `activeSort` reads differently now because of points 6 and 7. | see the next table |
| 9. German "löschen" | Fixed: "Ändern Sie die Filter oder setzen Sie sie zurück." | `RunsListPage.test.tsx` "in German, the hint for an empty list names the clear button by its word" |

Point 8, line by line:

| Line | Test that fails without it |
|---|---|
| `FixMemoryPage.tsx` `activeSort` | "a failed read for sorting keeps the rows …" and "shows the chosen direction …" |
| `setWhole(null)` | "sorted again after the sorting was ended, the first page alone is not shown as the sorted list" |
| `!sorted &&` before Load more | "says it when there are more fixes than it sorted" |
| `asRetired` in `fetchPage` | "a fix retired while a filtered page is read stays retired too" |
| `RunsListPage.tsx` organization kept when the agent changes; agent and state kept when the organization changes | "keeps the organization when the agent changes, and agent and status when the organization changes" |
| organization kept when a stale agent is dropped | "keeps the organization when an agent that is gone is dropped" |
| organization read again on `hashchange` | "follows the organization of the address" |
| `OperatorTaskList.tsx` "none match" with only the organization filter | "says that no task matches when the organization is the only filter" |

Not done in Round 2: no second reviewer subagent, no browser. Look at in a browser: `/ai-agents/runs#org=<A>` and `/operator#org=<A>` with organization B in the header (notice, also at 390 px), then "Switch to …".

## Every finding

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/operator/tasks/[taskId]` | F2: "Reveal" opens AI governance in general | left | The feed (`components/ai-risk`) reads no address for one entry and keeps the open entry in memory; those files are outside this brief. The link text already says where it goes. See the decisions. |
| 2 | `/ai-agents/fix-memory` | F3: name of a fix is plain text | was fixed already (script); needs the API (playbook) | Seen in `FixMemoryPage.tsx`, on `main` with #15549: a fix with a `scriptId` links to its script. The route sends no playbook id, and the web app has no page of a playbook. |
| 3 | `/ai-agents/fix-memory` | F4: no column sorts | fixed | Fix, Success rate and Last verified sort, over all fixes. |
| 4 | `/ai-agents/fleet-design` | F10: device number of a role cannot be opened | needs the API | Built and taken out again, see below. |
| 5 | `/ai-agents/impact` | F1: figures cannot be opened | needs the API | No list can be filtered to the same rows and days. |
| 6 | `/ai-agents/impact` | F5: tiles are not the shared ones | left | They have nothing to open until finding 5 is done, and the shared card has no place for the explanation of the weights. |
| 7 | `/operator/tasks/[taskId]` | F3: a running task cannot be stopped or paused | needs the API | There is no route to stop or pause a task. |
| 8 | `/ai-agents/runs` | F4: no filter by organization, trigger, verdict, device, date | fixed (organization); needs the API (the rest) | The route takes `agentId`, `status`, `orgId` and `ids`. |
| 9 | `/operator` | F2: tasks cannot be filtered or searched | fixed (organization); was fixed already (state); needs the API (wait reason, search) | State filter seen in `OperatorTaskList.tsx`, on `main` with #15549. |

### Fixed

- 3: sorting in fix memory.
- 8, in part: runs of one organization.
- 9, in part: tasks of one organization.

### Was fixed already

- 2, in part: the script behind a fix.
- 9, in part: the state of a task.

### Needs the API

- 2: the id of the playbook behind a fix in `GET /fix-memory`, and a page that shows it.
- 4: names for the devices of the functions in `deviceNames` of `GET /ai/fleet-design/:reportRunId` (today it names those of role corrections and unreachable devices), or a device id filter for the device list.
- 5: for each figure, a list that takes the same days and the same rows: judged alerts, noise, triaged tickets, sent drafts, executed fixes.
- 7: routes to pause, resume and cancel a task.
- 8: `trigger`, `verdict`, `deviceId` and a date range on `GET /ai/agents/runs`.
- 9: the wait reason and a search text on `GET /ai/operator/tasks`. The route takes `deviceId`; the web app has no light device picker for a filter, so it was not used.
- 3 works without it, but a sort parameter on `GET /fix-memory` would spare reading the whole list.

### Left

- 1: needs a change in `components/ai-risk`.
- 6: goes with finding 5.

## Finding 4 was built and reverted

A list of devices under each role worked, but it read every device of the organization with `fetchAllDevices` to name a few. `src/lib/__tests__/no-new-fetch-all-devices.test.ts` allows that call in one file only. The allowlist was not changed and the guard was not gone around; the commit was reverted. The PR's history has both commits.

## Look at these in a browser

| Page | State that shows the change |
|---|---|
| `/ai-agents/fix-memory` | More than 50 fixes. Press Success rate once, twice, three times. Reload with `#sort=rate.asc`. Look at the table header too: it is in sentence case now, no longer in capitals. |
| `/ai-agents/runs` | "All organizations" in the header: the organization select beside agent and status. Then select one organization: the select goes. At 390 px the header has one control more. |
| `/operator` | The same, beside the state. |

## Review summary

Review run: in-session reviewer subagent. One important finding (a fix retired during a sorted read could turn back to active) and four nits. The important one and two nits were fixed, each with a test that failed first. One nit went with the reverted part. One was left on purpose, and is fixed in Round 2: a link that names an organization gave way to the one selected in the header without a word. Round 2 had no reviewer of its own.

## Checks, on the merged tree after the last code change of Round 2 (head `3d0155be97`)

| Check | Result |
|---|---|
| Web tests: `aiAgents`, `aiOperator`, `fleetDesign`, `automations`, `layout`, all of `lib`, `hooks` | 462 files passed, 7302 tests passed, 1 todo |
| Web tests: `shared`, `locales` | 132 files passed, 2141 tests passed |
| `npx eslint src` in `apps/web` | passed |
| `npx astro check` | 0 errors, 0 warnings, 496 hints |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (includes the typecheck of `@breeze/web`) |
| Docs (`apps/docs/src/content/docs`) | searched `ai-tasks.mdx`, `ai-agents.mdx` and `breeze-ai.mdx`: no text about the changed controls, nothing to change |

Left to CI: the rest of the web suite, the API unit suite, the contract and integration suites. No file that they read changed.

### Seen red first

- Fix memory: 6 of the 8 new sorting tests failed because no column sorted. The other two describe what already held (an unknown column in the address, a failed read) and were green from the start. 3 more failed after the review: retired during a read, third press, show without sorting.
- Runs: 3 of 4 new tests failed because the select and the parameter were missing. The one for a selected organization was green from the start.
- `/operator`: 2 of 3 failed for the same reason, and 1 more after the review.
- `no-new-fetch-all-devices` failed on the fleet design part, which led to the revert.

## Refused calls

None. The pull request and both comments (review summary, `@strix-security review`) were accepted.

## NOT verified

- No page was opened in a browser; the three widths were not looked at.
- The Playwright specs were not run. `FixMemoryPage.ts` uses test ids that did not change.
- Translations were not read by native speakers.
- CI's result was not waited for.

## Decisions for the owner

1. Finding 1: may the AI activity feed take an address for one entry (for example `#approvals&intent=<id>`)? The reveal link can then open the account's own entry. Taken: left as it is.
2. A link with an organization filter, opened while another organization is selected in the header: the header still wins, and since Round 2 the page says so and offers the switch.
3. A sorted fix memory reads at most 2,000 fixes and says so beyond that. Taken: 2,000, until the route can sort.

## Release note

Fix memory can be sorted by name, success rate and last check, and agent runs and AI tasks can be filtered by organization when all organizations are in view.
