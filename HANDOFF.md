# Handoff: AI agent and operator pages

PR: #15566, https://github.com/LanternOps/breeze/pull/15566 (branch `fix/ai-agent-and-operator-pages-open-what-they-count`, base `main`)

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

Review run: in-session reviewer subagent. One important finding (a fix retired during a sorted read could turn back to active) and four nits. The important one and two nits were fixed, each with a test that failed first. One nit went with the reverted part. One was left on purpose: a link that names an organization gives way to the one selected in the header.

## Checks, on the merged tree after the last code change

| Check | Result |
|---|---|
| Web tests: `aiAgents`, `aiOperator`, `fleetDesign`, `shared`, `lib/__tests__`, `lib/i18n`, `locales` | 248 files passed, 4357 tests passed, 1 todo |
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

None. The pull request and both comments were accepted. One difference from the brief: the comment `@strix-security review` was sent with that text alone, but the cloud session's GitHub access added its own footer below it. If the review did not start, post the comment again by hand.

This branch has two commits, not one: the second adds this paragraph.

## NOT verified

- No page was opened in a browser; the three widths were not looked at.
- The Playwright specs were not run. `FixMemoryPage.ts` uses test ids that did not change.
- Translations were not read by native speakers.
- CI's result was not waited for.

## Decisions for the owner

1. Finding 1: may the AI activity feed take an address for one entry (for example `#approvals&intent=<id>`)? The reveal link can then open the account's own entry. Taken: left as it is.
2. A link with an organization filter, opened while another organization is selected in the header: the header wins without a message. Taken: this, as for the rest of the app's scope.
3. A sorted fix memory reads at most 2,000 fixes and says so beyond that. Taken: 2,000, until the route can sort.

## Release note

Fix memory can be sorted by name, success rate and last check, and agent runs and AI tasks can be filtered by organization when all organizations are in view.
