| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Tickets, bulk actions | `POST /tickets/bulk`: a failed statement in assign, status or delete undid the other tickets | fixed | Each ticket of every action runs in `withDbTransactionAndItsCommitWork`. Shown by 5 integration cases, seen red first. |
| 2 | Monitor, tab Activity and the device link in the editor | `GET /monitor-definitions/:id/devices`: no order, cut without saying so | fixed | Ordered by name, then id; `{ data, hasMore }`; rows also have `orgId` (round 2 took `siteId` and `status` out again). |
| 3 | Deliverables, window "Reschedule" | The oldest open date behind 100 newer ones was not found | fixed | The list takes `state=live&order=asc`; the window asks for one row per deliverable. |
| 4 | Devices, clock report | One request for each ticked device that left the page | fixed | Groups of 100 through `deviceIds`; no server change. |

# Handoff: four small answers that are cut, or half done

- Work branch: `fix/small-answers-complete`, on top of `fix/shared-parts-joined-11` at `583dbb967e`.
- **There was a second round: see "Round 2" at the end.** What it changes is corrected above it too, in the release note and in the pull request text. The checks and the review up here are those of round 1.
- Pull request: none opened, as the brief says. Title and text are below under "Pull request text".
- None of the four points was fixed already, and none was left out.
- The base branch got one commit after the start (`6d95dd226c`, one API test file). It touches none of these files and merges without a conflict (`git merge-tree`). It is not merged here.

## What was asked and where it stands

1. **Tickets.** Done. Only a ticket whose statement fails is taken back, together with its outbox row, audit, comment and after-commit work. The answer counts the tickets that were really kept.
2. **Monitors.** Done. Every early answer has `hasMore` too. The organization and site conditions of the query are unchanged. `useSiteOrganizations.ts` is kept and is asked only when a server gives no `orgId`, or when the name of an organization is not known in the page.
3. **Deliverables.** Done. The statuses are one exported constant of the service, `RESCHEDULABLE_STATUSES`, used by the move and by the list. An older server **ignores** the unknown parameters (it does not refuse them), so the window falls back to the former way when the answer does not say that it followed them.
4. **Clock report.** Done. A 400 to a group leads to single requests, and this is remembered while the page is open.

## Deviations from the brief

- **`packages/shared` was changed**: the query schema of the occurrence list lives there (`validators/serviceDeliverables.ts`, its test, and one type export in `validators/index.ts`). I read this as "its schemas".
- **The occurrence list answers `applied: { state, order }`** beside `data`, only when one of the two was asked for. Without it the page cannot tell an older server, which ignores the filter, from a newer one.
- **The web keeps its list of statuses**, only for the way back with an older server.
- **`hasMore` means "there are devices that were not looked at"**, not "more devices are covered". Those not looked at can turn out not to be covered, so the texts say "may". `devices.limit` was reworded in the 8 locales, and `devices.noneOfFirst` is new: for a list that is empty although there is more.
- **A group of one device still uses `deviceId`**, so that this case works with every server.
- **A fifth commit** holds what the review led to: one more test and comments.

## What to look at in a browser

1. **Tickets** (`/tickets`). Data: three tickets in the same organization. Tick all three, assign them, then change the status, then delete them. Each time the message names three, and the list shows three changes. The failure of one ticket cannot be made by hand; the integration test covers it.
2. **Monitor, small** (`/alerts/monitors/<id>`, tab Activity). Data: a monitor attached to a policy that covers a few devices. The devices are listed, and there is no note about an incomplete list. The link "Devices (n)" in the editor has the same number as the list.
3. **Monitor of every organization.** Data: a partner-wide monitor with devices in two organizations, seen with all organizations. Each row names its organization, and rows can be ticked at once. The network view shows no request for sites on a current server.
4. **Monitor with more than 1,000 candidates.** Data: a policy assigned to 1,001 or more devices. The list says that it may not be complete and names 1,000; the link says "Devices (n or more)". This also shows when a role or OS filter leaves far fewer rows.
5. **Monitor that covers none of the first 1,000.** Data: as in 4, with a filter that none of the first 1,000 by name meets. The editor says "None of the first 1,000 devices is covered by this monitor", not "No devices are covered". Look at it in a long language (German) at 390 px.
6. **Deliverables** (an organization's Service tab, and the deliverables of a contract). Data: a deliverable with an old open or missed date and some newer ones. Tick it, choose Reschedule, give a date. The oldest open date moves. The network view shows one request per deliverable with `state=live&order=asc&limit=1`.
7. **Deliverable with nothing open.** Data: only delivered or waived dates. The window says that there is nothing to move.
8. **Clock report** (`/devices/time`). Data: more than one page of devices (over 50). Tick several on page 1, and refresh after some of them changed their place in the order, or go to another page. The ticks stay. The network view shows one request with `deviceIds`, not one for each device.
9. **Clock report with a filter.** Tick devices under a status filter, let one of them change its status, refresh. That device loses its tick; the others keep theirs.

## What the next waves must know

- `GET /monitor-definitions/:id/devices` is ordered and has `hasMore`. Decide from `hasMore`, never from the number of rows.
- `loadCoveredDevices` in `MonitorActivityTab.tsx` now gives `{ devices, hasMore }`, and `MonitorDevicesList` takes `hasMore` in place of `atLimit`.
- For "the next date that can be moved" use `oldestLiveOccurrence` in `lib/api/serviceDeliverables.ts`.
- Any further action of `/tickets/bulk` goes inside the wrapper that is there; the catch stays outside it.

### Left in files that are not mine

- `services/ticketService.ts`: the job order reported here in round 1 is fixed in round 2.
- **`components/monitoring/useSiteOrganizations.ts`**: its header comment says that the devices of a monitor do not name their organization. Suggested line: "Only for a server whose answer does not name the organization of a device."
- **`docsIndex.json`**: must be rebuilt, `features/monitors.mdx` changed.
- Nothing is missing in `components/shared/**`.

## Review

Review run: in-session reviewer subagent

No serious bug found. What came of it:

1. The queued status job: not my file in round 1; fixed in round 2.
2. A failed group unticks up to 100 devices: kept, it follows the brief; see the decisions.
3. No test for one answer with both a missing and a moved device: added.
4. `docsIndex.json` not rebuilt: left to the orchestrator, as the brief says.
5. An unused field `status` in the web type: removed.
6. A misplaced comment in the deliverables route: fixed.

## Checks

Of round 1. The narrower unit and integration runs were before its last commit, which added one web test, took out an unused web type field and changed comments.

| check | result |
|---|---|
| `pnpm pre-pr`, complete | 67 passed, 0 failed, 0 skipped |
| API contract tests, `npx vitest run contract` | 296 files of 296, 9,716 tests passed, 3 skipped |
| Web: all tests of `components/monitoring`, `deliverables`, `devices`, `shared`, `src/lib`, `src/locales`, `refreshKeepsRows`, and every test that reads source from disk | 1,074 files of 1,074, 18,350 tests passed, 1 todo |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both pass |
| `packages/shared` typecheck | passes |
| `astro check` | 0 errors, 0 warnings |
| eslint on the changed web and API files | passes |
| Integration: `ticketBulkFields` | 8 of 8 |
| Integration: `devicePolicySetBatch` (the monitor route, 1,001 devices) | 14 of 14 |
| Integration: `serviceDeliverablesRoutes` | 4 of 4 |
| Integration: the 38 files that call the touched routes and services (before the last commit, which changed only comments on the API side) | 37 files passed, 1 failed; 381 of 382 tests |
| Unit: `monitorDefinitions*` / deliverables on the API / shared validators | 186 / 298 / 23 passed |
| Docs search for renamed controls | no control was renamed; `features/monitors.mdx` was updated |

The one integration failure is `defaultInboundAssignee.integration.test.ts` ("saves through PATCH /partners/me…"). It fails the same on the base branch; the cause is the session's configuration, not the code.

## Seen red first

- Tickets: 5 integration cases. The whole request answered 500.
- Monitors: 4 unit tests and 1 integration test on the API, 8 web tests.
- Deliverables: 3 route tests and 1 web test.
- Clock report: 4 tests.

Not seen red: the web test for an older deliverables server and the clock-report test for another organization (both guard behaviour that was already right), the clock-report test that was added after the review, and the deliverables integration test (written together with the code; the route and web tests were red).

## Refused calls

None that mattered: no pull request, comment or issue was written.

## Not verified

- Nothing was looked at in a browser, at any width.
- Playwright specs were not run. No control that a spec uses was changed.
- The full API unit suite, the full web suite and the other integration suites are left to CI. `rls-coverage` was not run; no table changed.
- The ways back for older servers were tested with made-up answers, not with an older server.
- The new texts in the seven other languages were not read by a native speaker.

## Release note

Changing several tickets at once (assignee, status, delete) now keeps every ticket that worked when one of them fails, and counts a ticket that had the status already as unchanged. Rescheduling a deliverable always moves its oldest open date. The list of devices that a monitor covers is sorted by name and says when there are more devices than it checked.

## Decisions for the owner

1. **Should a failed check in the clock report untick a whole group?** One failed request now unticks up to 100 devices, where it was one. **Recommend: keep it.** The page says that the check failed, and a tick on a device whose place is unknown is worse than a lost one. The other way is one retry before the untick.
2. **Is the `applied` field in the occurrence list wanted for good?** **Recommend: keep it** as long as a newer page can meet an older server. It is sent only to a caller that asks for `state` or `order`.
3. **Should a monitor look at more than 1,000 devices?** The limit is as before and is now stated. **Recommend: leave it** until somebody meets it; paging would be the next step, not a higher number.

## Pull request text

fix: four answers that were cut, or half done, without saying so

````markdown
## Summary

- **Tickets:** in `POST /tickets/bulk`, a statement that fails for one ticket, its lookup included, takes back only that ticket. Its outbox row, audit, comment and after-commit work go with it, and the other tickets stay changed.
  - The tickets are worked through by id, each once, so two requests for the same tickets lock them in the same order.
  - A status that the ticket has already counts as `UNCHANGED`, as for the other fields.
  - `changeTicketStatus` and `updateTicketFields` queue their `ticket.status_changed` and `ticket.updated` jobs after the commit, for every caller.
- **Monitors:** `GET /monitor-definitions/:id/devices` is ordered by name, then id, and answers `{ data, hasMore }`. Each row also has `orgId`. The page says that the list may not be complete when `hasMore` is true, no longer from the number of rows.
- **Deliverables:** the list of occurrences takes `state=live` and `order=asc`. Reschedule asks for one row per deliverable and finds the oldest open date, also behind 100 newer ones.
- **Clock report:** ticked devices that left the page are checked in groups of up to 100 through `deviceIds`, not with one request each. A late or failed answer leaves the tick of a device that a newer page shows again.

The pages still work with an older server: without `hasMore` the number of rows decides; without `applied` in the answer Reschedule reads the newest 100; after a 400 to `deviceIds` the clock report asks one by one while the page is open.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. No migration. The API answers only gain fields, and the new query parameters are optional. In `POST /tickets/bulk`, `total` counts an id that is sent twice once.

**Blast radius:** the events of ticket status and field changes, bulk changes of tickets, three web pages.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped
- `cd apps/api && npx vitest run contract`: 296 files of 296, 9,716 tests passed, 3 skipped
- API unit tests that reach the ticket service or the ticket and monitor routes: 115 files of 115, 4,282 tests passed
- Web tests of `components/devices/time`, `components/monitoring` and `components/tickets`: 139 files of 139, 3,017 tests passed
- Web, a wider run before the last changes to the clock report and the monitor list: 1,074 files of 1,074, 18,350 tests passed
- Integration: `ticketBulkFields` 14 of 14, `devicePolicySetBatch` 14 of 14, `serviceDeliverablesRoutes` 4 of 4
- Integration, 162 files around tickets, deliverables, monitors and time status: 161 files passed, 2,166 of 2,167 tests. The other one, in `defaultInboundAssignee`, fails the same on the base branch in the session that ran it.
- API typecheck (source, then tests), `astro check` and eslint on the changed files pass

The new ticket cases were seen to fail first, among them: one failed statement made the whole request answer 500, a ticket that was taken back left a job in the queue, and two requests in opposite orders ended in a deadlock.

**Not verified**

- Not looked at in a browser. Playwright specs were not run; no control that they use was changed.
- The ways back for older servers were tested with made-up answers only.

**Left to CI:** the full API unit suite, the full web suite, the other integration suites, E2E.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Changes lists in `apps/web`. Page types: record tab (monitor activity), dialog (Reschedule), report list (clock report). Shared parts: `DeviceListView`, `useRead`, `ReadFailed`, `HashLink`, as before. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

New texts are in all 8 locales. `features/monitors.mdx` describes the new answer.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MmW1B51VKHsVaXRreT
````

## Round 2

Six points of an independent review. All six are done, on the same branch, in four commits (the last one adds a code to a type). No branch was merged and no pull request was opened.

| point | result | what changed | seen red |
|---|---|---|---|
| 1. Jobs only for what is kept | fixed | `changeTicketStatus` and `updateTicketFields` (it had the same order) register the call with `runAfterDbContextCommit`. Only its place changed. | 2 integration cases: the ticket that was taken back had a job in the queue |
| 2. The lookup in the savepoint | fixed | `getScopedTicketOr404` runs inside the wrapper. Skips keep their reason and count. A ticket whose lookup fails counts as `failed`; it is in no audit row of an organization, because its organization is not known. | 1 integration case: the whole request answered 500 |
| 3. One fixed order | fixed | By id in lower case, each once. `total` counts the same ids, so the numbers add up. | 2 integration cases: 5 instead of 3 changes for ids sent twice; two requests in opposite orders ended in a deadlock and lost one change each |
| 4. An unchanged status | fixed | A new option `refuseUnchanged` of `changeTicketStatus` refuses with `UNCHANGED` where the service would hand the ticket back as it is. Only the bulk route sets it. | 1 integration case: counted as updated |
| 5. Late answers in the clock report | fixed | A device that is missing from an answer, or whose request failed, is unticked only if no newer answer told about it. A failure that takes no tick is not announced. Each id is named once. | 4 web tests: late and missing, late and failed, late failure for devices that are all back, a device twice on the page |
| 6. Only what the page uses | fixed | `siteId` and `status` are out of the answer, the web type and `features/monitors.mdx`. `orgId` and `hasMore` stay. | 1 integration case: the row had `siteId` |

### How the other callers of the two functions were checked (point 1)

- **Read in the code.** The single ticket routes, the triage suggestion and the ticket of a chat run in the context of the request. The Partner API opens one with `inPartnerContext`, the mail intake runs whole in one system context, Assist replies open a system context, and the bulk reply opens one for each ticket. The assistant's tools run in the context that their dispatcher opens (chat, MCP, flows, release of an approval). The importer writes in import mode, which queues nothing. In each of them a failed statement rolls back the same transaction that holds the change.
- **The one nested case**, `PATCH /tickets/:id` with "save the contact", uses a plain savepoint. Nothing that can fail stands after the call, and an error of the service that is answered without a rollback is thrown before the job is registered.
- **Measured.** A temporary probe in both functions wrote down each call during the integration run below: 297 calls, all with a context held. It saw the bulk route, other routes, the Partner API, the mail intake, Assist replies, the assistant's single and bulk tools, and the importer. It was removed before the commits. The bulk reply and the ticket of a chat were not told apart by name in it; those two are read only.

### What to know

- A ticket with a **custom** status of the same kind is still counted as updated when the plain status is set: its custom status is really replaced.
- Six unit test files mock the database module and got the new function in their mock. One unit test of the bulk route answers its lookups in the order of the ids now.
- `docs/reference/api.mdx` says that a status can be `UNCHANGED` and that an id sent twice counts once. `docsIndex.json` must be rebuilt for this file too.
- **Not changed, for a later package:** `services/aiToolsTicketBulk.ts` does the same bulk change for the assistant without a savepoint for each ticket, in the order sent, and counts an unchanged status as updated. **Recommend:** give it the same three rules. Assigning the person who is assigned already still counts as updated in both places.
- One more thing to look at in a browser: tick several tickets that all have one status, and some that do not, and set that status. The message says how many "had this value already".

### Checks of round 2

| check | result |
|---|---|
| `ticketBulkFields` integration | 14 of 14 |
| `ticketBulkFields`, `ticketBulkAuditPerOrg`, `devicePolicySetBatch`, `ticketOutboxRollbackAtomicity`, after the probe was removed | 4 files of 4, 32 tests |
| Every integration file that reaches the two ticket functions, the deliverables, the monitors or the time status | 161 files of 162 passed, 2,166 of 2,167 tests |
| API contract tests (these, the unit and the integration tests ran before the last commit, which adds one code to a type) | 296 files of 296, 9,716 tests passed, 3 skipped |
| API unit tests that reach the ticket service, the ticket routes or the monitor routes | 115 files of 115, 4,282 tests |
| Web: `components/devices/time`, `components/monitoring`, `components/tickets` | 139 files of 139, 3,017 tests |
| API typecheck, source, then tests | both pass |
| eslint on the changed route, component and integration files | passes |
| `pnpm pre-pr`, complete, after the last change | 67 passed, 0 failed, 0 skipped |

The one integration failure is the same as in round 1 (`defaultInboundAssignee`), which fails the same on the base branch.

Not verified: nothing was looked at in a browser. `rls-coverage` and `site-scope-coverage` have their own run and are left to CI. No second review was made of this round.
