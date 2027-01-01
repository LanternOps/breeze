| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Jobs (`/jobs`) | Point 1: order, search, pages, the 1,000 limit | fixed | On `ObjectList` (`jobs.…` in the address). `GET /automations` takes only `page`, `limit`, `orgId` and `enabled`, so order and search stay in the browser and the notice stays. A part of the jobs takes no order. |
| 1a | Jobs | Order, search and pages on the server | needs the API | `GET /automations` would need `q`, `sort` and `order`. |
| 2 | Built-in alerts (`/alerts/monitors`) | Point 2: every rule at once, no search | fixed | On `ObjectList` (`builtin.…`). Search, severity, status, order, pages. The switch works in place. |
| 3 | Legacy alert rules (`/alerts/monitors#needs-conversion`) | Point 3: the same | fixed | On `ObjectList` (`legacy.…`). Neither list reads the keys of the other, or of the Monitors list. |
| 3a | `/alerts/monitors` | The page number of both rule lists stays in the address when the organization is switched | left | `monitorFilterQuery.ts` belongs to the Monitors page. See "What the shared parts or other files lack". |
| 4 | Webhook deliveries | Point 4: a history with pages on the server | fixed | Parts of the shared list (`ListTable`, `ListCards`, `ColumnChooser`, `EmptyState`), not `ObjectList`: see "Lists that keep their table". Retry as before. No body of a delivery is shown. |
| 5 | AI usage, models | Point 5: order and pages in the browser, sums below the table | was fixed already | On `fix/shared-parts-joined-5`, `components/settings/aiModels/AiUsageBreakdown.tsx`: `useSortedPages` line 156, `SortableTh` line 180, sums in `<tfoot>` line 316, `ListPager` line 330. |
| 5a | AI usage, models | Point 5: search, states, a note when the server cut the list | fixed | The sums do not change with a page or a search. |
| 6 | AI usage, sessions | Point 6: pages on the server with an offset | fixed | On `ObjectList` (`sessions.…`). Numbered pages take the place of "Load older". |
| 6a | AI usage, sessions | A total from the start | needs the API | `GET /ai/admin/sessions` sends no total. The list knows it once it reached the last page. |

There is no pull request, as the brief asks. Branch: `fix/jobs-rules-usage-lists`, on `origin/fix/shared-parts-joined-5` (`f677e43016`).

## Pull request text

Title: `feat(web): jobs, alert rules, webhook deliveries and AI usage use the shared list`

````markdown
## Summary

- Jobs, the built-in alerts, the legacy alert rules and the AI sessions use `ObjectList` with `FilterBar`. Order, search, filter, page and page size are in the address, each list under its own keys (`jobs.`, `builtin.`, `legacy.`, `sessions.`).
- The delivery history of a webhook uses the table, cards, column chooser and states of the shared list. The page that owns the webhook still reads its pages.
- AI usage by model keeps its table because of its row of sums. It gets a search, Retry, and a note when the server sent only its most expensive rows.
- Actions follow the permission that their route asks for: `automations:write` on Jobs, `alerts:write` on the switch and on Convert, with access to all organizations for rows that apply to all of them.

## Linked Issues

Refs #14970, #14941, #14905

These are parts of the three issues; other lists are in other pull requests.

## Merge Danger

**Door:** two-way

**Blast radius:** the lists on `/jobs`, `/alerts/monitors`, the webhook history and `/settings/ai-usage`. Web only.

## Type of Change

- [x] New feature

## UI coherence

- Page type: no new page. Six lists on existing pages.
- Shared parts: `ObjectList`, `FilterBar`, `SearchBox`, `ListTable`, `ListCards`, `ListPager`, `ColumnChooser`, `RowActions`, `SortableTh`, `OrgName`, `ScopeBadge`, and the state parts.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 5 tables and 1 search box. One table stays, AI usage by model, because `ObjectList` has no place for a row of sums.
- New nouns: none.
- Settings (rule 9): no setting is added or moved.

## What changes for people

- Jobs: **Run** stands beside the row menu; Edit, Run history and Delete are in the menu, and the name opens the editor. 50 jobs on a page instead of 10.
- AI sessions: numbered pages instead of **Load older**.
- "View run" in the message after a start keeps the list behind the run as it is.

## Testing

- The folders `automations`, `monitoring`, `webhooks`, `settings`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 755 of 3,400 web test files, in 12 shards. 753 files passed; 3 tests in 2 guard files failed, because their lists did not know the change yet. After the fix both files pass.
- On the final code again: `automations` and the filter label guard, 44 files, 892 tests passed; the `no-*` guards and the alert rule lists, 27 files, 600 tests passed.
- `pnpm pre-pr`, complete, on the final code: 67 passed, 0 failed, 0 skipped. It includes eslint, `astro check` and the API typecheck.

Review run: in-session reviewer subagent. It reported 7 findings. 5 are fixed, each with a test that failed first. 2 are left: the page number of the two rule lists after a switch of the organization (in a file of the Monitors page), and Back between two tabs of Jobs, which starts on page 1 as before.

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- No Playwright spec was run. `ai-usage-quality.spec.ts` is adapted, because the address can now hold the keys of the sessions list behind the view.
- The whole web suite and every API suite are left to CI. Nothing under `apps/api` or `packages/` changed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFLSkXHoA3Ndmp5Rrn
````

## Answers the brief asks for

**Jobs.** The endpoint gives neither order nor search, so the page still reads at most 1,000 jobs, says so, and pages in the browser.

**Severity and state of the rules.** The rows have both. Severity is a filter and a column that can be chosen; it is not among the default columns, because it is not shown today.

**Lists that keep their table**
- Webhook deliveries: `WebhooksPage.tsx` reads the pages, holds the page number and keeps the rows while the next page comes. It belongs to another pull request, so `ObjectList`, which reads for itself, does not fit. The endpoint also takes a `status` filter; it can be offered once that page may change.
- AI usage, models: the sums have to stand in the columns they add up, below the rows. `ObjectList` has no row for that.

**One commit for each list: not fully kept.** The built-in and the legacy alert rules are one commit (`8225034468`), because they share their filter and the test that the two do not read each other's address. Two more commits hold the review fixes and two entries in guard tests.

**Links that lead here**
| address | from | test |
|---|---|---|
| `/jobs#<tab>`, `#runs-<job>[/<run>]`, `#convert-<job>` | menus, messages after a start, other pages | `jobsList.contract.test.tsx`, `jobsList.shared.test.tsx` |
| `/alerts/monitors#needs-conversion` | an alert of a legacy rule | `alertRuleLists.contract.test.tsx` |
| `/settings/ai-usage` | settings, budget mails, remediation | page tests |
| `/settings/ai-usage#usage-by-…`, `#quality-by-…` | copied links | `AiUsageBreakdown.test.tsx`, `aiUsageSessions.shared.test.tsx` |

**What the shared parts or other files lack**
- `ObjectList`: a row of sums. I would add `footer?: ReactNode` to `ObjectListProps` and pass it to `ListTable`, drawn as `<tfoot>` after the body: `{footer && <tfoot>{footer}</tfoot>}`.
- `monitoring/monitorFilterQuery.ts` line 137: beside `page: null` I would write `'builtin.page': null, 'legacy.page': null`. Today the next organization opens on the same page number, or on its last page if it has fewer.
- `ObjectList` with a server source whose total is not known shows an empty table for a page behind the last one. The sessions list goes to page 1 itself (`toFirstPage`).
- After a failed page, `ObjectList` shows the error in place of the rows. The old sessions list kept its rows then.

## Review summary

Review run: in-session reviewer subagent, on `git diff origin/fix/shared-parts-joined-5...HEAD`, reading only.

| finding | result |
|---|---|
| A link to page 3 or later of Jobs landed on page 2 while the jobs were still being read | fixed |
| A session page behind the last one stayed an empty table; its test passed by accident | fixed, and the test is stricter |
| "View run" dropped the search and page of Jobs | fixed |
| A search over rules that were read only in part read as complete | fixed |
| A column of the delivery history could move past a hidden one, so that nothing seemed to happen | fixed |
| The page number of the rule lists stays after a switch of the organization | left, not my file |
| Back between two tabs of Jobs starts on page 1 | left, as before |

## Checks

- The folders `automations`, `monitoring`, `webhooks`, `settings`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads the source from disk: 755 of 3,400 web test files, in 12 shards. 753 files passed; 3 tests in 2 guard files failed, because their lists did not know the change yet. After the fix both files pass.
- On the final code again: `automations` and the filter label guard, 44 files, 892 tests passed; the `no-*` guards and the alert rule lists, 27 files, 600 tests passed.
- `pnpm pre-pr`, complete, on the final code: 67 passed, 0 failed, 0 skipped. It includes eslint, `astro check` and the API typecheck.
- Docs: searched `apps/docs/src/content/docs` for the changed controls; `automations.mdx`, `monitors.mdx`, `webhooks.mdx` and `ai.mdx` are updated.
- No API suite and no contract suite of the API ran: nothing there changed.

**Seen red first**
- Jobs: 13 of 13 new tests, measured on the old code. Alert rules: 19 of 20. Deliveries: 4 of 4. AI usage by model: 7 of 7. AI sessions: 7 of 8.
- Review findings: 7 of 7 new or stricter tests.
- The two tests that passed from the start describe what already worked.
- The tests of today's behaviour were written first and green on the old code: Jobs 17, alert rules 8, deliveries 7, sessions 5. In their final form 5 of the 17 for Jobs no longer pass on the old code: they reach an action through the row menu, which the old list did not have.
- Two guard tests failed in the full run: a stale entry for the Jobs search box, and filter fields that were not listed. Both are fixed.

**Changed tests of other files.** Seven `WebhooksPage.*` test files, `WebhookDeliveryHistory.test.tsx` and two `AiUsagePage` test files leave the phone cards out with one mock, because each row is now drawn twice. If the other webhook pull request draws cards in `WebhookList`, that line has to go from its tests. Tests of "Load older" are replaced by tests of the pages.

**Refused calls:** none.

## Not verified

- Nothing was looked at in a browser, at any width.
- Playwright specs were not run; `e2e-tests/tests/ai-usage-quality.spec.ts` was adapted.
- The whole web suite was not run. The API suites were not run, because nothing there changed.

## What to look at in a browser, at 390 and 1280 px

1. `/jobs` with more than 50 jobs: page 2, a search, the order by name, reload, Back. On a phone each job is a card with **Run** and the menu.
2. `/jobs`, one job switched off, one kept by an AI agent, one for all organizations: **Run** and the switch are off and say why.
3. `/jobs` as a person with `automations:read` only: no **Run**, no switch, no **New job**; Run history is there.
4. `/jobs#all&jobs.page=4` with more than 200 jobs: the page opens once the jobs are read.
5. `/alerts/monitors`, all organizations, built-in alerts of two organizations: search, severity, status; a switch on page 2 stays on page 2. Filter the Monitors list above: the built-in alerts do not change.
6. `/alerts/monitors#needs-conversion` with one rule of an organization, one for all organizations and one that is converted: Convert, its reason when it is off, "Converted".
7. Webhooks, a webhook with more than 50 deliveries, some failed: page 2, Retry, **Columns**. Once for one organization and once for all of them (organization column). The history is no longer inside a card of its own: check how it stands beside the list.
8. `/settings/ai-usage` with more than 50 models or people: search, page 2, the sums stay. Search for something that is not there: the sums stay.
9. `/settings/ai-usage`, one organization with more than 50 sessions: page 2, order by cost, **Show flagged only**, then another grouping above: the sessions stay on their page.
10. `/settings/ai-usage` with all organizations: the sessions ask for an organization.

## Decisions for the owner

1. **Jobs: which action stands beside the menu.** It is **Run**, as the most used one; Edit moved into the menu, and the name opens the editor. Recommendation: keep.
2. **Jobs: the Trigger choice beside the tabs.** It does the same as the tabs, and stays as it was. Recommendation: remove it in a later change.
3. **Jobs: 50 on a page instead of 10.** It is the size of every shared list, and a person can change it. Recommendation: keep.
4. **Rules: severity as a default column.** It is not shown today, so it is only in the column chooser. Recommendation: show it, since the list can be filtered by it.
5. **AI sessions: numbered pages instead of "Load older".** Older sessions no longer stand below the newer ones on one page. Recommendation: keep, and let the API send a total.
6. **AI sessions: a failed page shows the error in place of the rows.** That is how every shared list does it. Recommendation: keep.

## Release note

Jobs, built-in and legacy alert rules, and AI sessions now have search or filters, sorting, numbered pages and a choice of columns, and the address keeps what you set, so you can share it. AI usage by model can be searched, and webhook deliveries and the other lists are easier to read on a phone.
