# Handoff: seven lists read everything, or say what they show

PR: #15144, https://github.com/LanternOps/breeze/pull/15144 (branch `fix/lists-read-everything`, base `main`, `Refs #14905`). Not merged, issue not touched.

## Points

| # | Point | State |
|---|---|---|
| 1 | Jobs | Done |
| 2 | Choices in the job form | Done. A stored channel shows its id, because no route reads one channel |
| 3 | Runs of a script | Done. "Stopping" filters this page only, because the server refuses that status |
| 4 | Recent decisions | Done as written; see decision 1 |
| 5 | SentinelOne threats, Huntress incidents | Paging and filters done. The rule about ticks is left out: neither list has tick boxes or bulk actions |
| 6 | Overdue backups | Done |
| 7 | Tabs with all organizations in view | Done |

## Requests before and after

| Where | Before | After |
|---|---|---|
| Jobs | `GET /automations` | `GET /automations?page=N&limit=100`; `GET /automations/:id` for a linked job not read yet |
| Job form | first page of scripts and of packages | every page; `GET /scripts/:id`, `GET /software/catalog/:id` for a stored one not in the list |
| Script runs | `GET /scripts/:id/executions` | the same with `page`, `limit`, `status` |
| Decisions | `GET /pam/elevation-requests?limit=10` | `status=X&limit=10` for each of seven statuses |
| Threats, incidents | `limit=100` | `limit` and `offset` |
| Run overdue, for each device | `POST /backup/jobs/run/:id`, no body | the same, no body |
| Run overdue, before the question | none | `GET /backup/overdue-devices?limit=100&offset=N` |

The other buttons on these pages send the same requests as before.

## Limit of each list

| List | Limit |
|---|---|
| Jobs | 1,000 (10 pages of 100), named on the page |
| Scripts, packages in the job form | 10,000 each (100 pages of 100); a cut is said |
| Script runs | none; 50 a page, or 10, 25, 100 |
| Recent decisions | 10 shown, from 10 of each decided status |
| Threats, incidents | none; 100 a page, or 25, 50 |
| Overdue card | 20, with "See all" (25 a page, or 50, 100) |
| Run overdue | 10,000; a cut is said in the question and the result |

## Checks

| Check | Result |
|---|---|
| web `src/components/automations`, `pam`, `src/lib/i18n`, `src/locales` | passed; the last run of all four had 1,647 passed and 5 failed on one wording rule, then `src/lib/i18n` and `src/locales` again after the fix: 966 passed |
| web `src/components/scripts` and `monitoring/MonitorEditor` | 710 passed |
| web `src/components/security` | 688 passed |
| web `src/components/backup` and `src/lib/readWholeList.test.ts` | 1,144 passed; the overdue tests again after the wording fix: 16 passed |
| web guards, `src/lib/__tests__` | 834 passed, 1 todo |
| web lint, `astro check` (through `pnpm pre-pr`) | passed |
| API unit suites `src/routes/backup` | 1,799 passed |
| API integration, new `backupOverdueDevices.integration.test.ts` (two organizations, a person limited to one site, 125 overdue devices) | 4 passed; with the site rule and the fixed order taken out, 2 failed as they should |
| API contract tests, `npx vitest run contract` | 9,480 passed, 3 skipped |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` ran out of memory. **It did not pass here and is left to CI.** The three changed API test files were type-checked on their own: no errors |

`pre-pr` and the suites ran before the last merge of `main`, which touches no file of this PR.

## Seen red first

- Point 1: 9 page tests. Point 2: 4. Point 3: 8. Point 4: 6. Point 5: 11. Point 6: 11 API tests and 12 web tests. Point 7: 2.
- Fixes from the review: 5 web tests and 1 reader test.
- The new integration test was written after the route. It was then run with the site rule and the fixed order taken out of the route: 2 of 4 failed, as they should. The route was put back.
- Not seen red: the Retry of a job link that cannot be read, and tests that hold what already worked.

## Review

Review run: in-session reviewer subagent. Seven findings:

1. The tab was lost when an organization was chosen. Fixed.
2. The job form reads its lists for the organization in the header, not that of the job. Not changed: the brief says not to. Decision 2.
3. "The 10 newest" decisions can miss one. The text no longer says "newest". Decision 1.
4. After a switch of the organization, the remaining starts went to the new one. Fixed: all requests keep the organization they were asked for, and a message tells the result.
5. Many starts can meet the request limit. Fixed: it waits and asks again.
6. An incomplete set could end in a green result. Fixed.
7. On a list that changes often, a refresh could be reported as failed. Made less likely: rows that one read missed are taken from the other. A list that keeps changing is still reported.

Our own guard run also found that the script runs page dropped the router state when it wrote the hash. Fixed.

## Refused calls

None.

## Not verified

- Nothing was seen in a browser, in none of the seven points.
- The whole API unit suite, the whole web suite and the other integration suites: left to CI.
- The API docs page (`apps/docs`, backup API reference) has no row for the new route: it feeds a generated file in `apps/api`, which the brief leaves alone.

## Decisions for the owner

1. **Recent decisions.** The route sorts by the time of the request and has no sort by decision. A request that is much older than its decision can be missing from the ten. An exact list needs a sort by decision time in the API.
2. **Job form and organization.** With organization B in the header, a job of organization A offers B's scripts and packages, and A's stored script is shown as "(not in the list)". It stays chosen and is saved unchanged. Should the form read by the organization of the job?
3. **Decided statuses.** Taken as every status except pending: approved, auto-approved, actuating, denied, expired, revoked, withdrawn. That makes nine reads for each refresh of the tab instead of three.
4. **Time of a decision.** A denial counts by its last change and an expired approval by its approval time, because the answer has no separate time for them.
5. **Job limit of 1,000.** Jobs that a monitor manages count in the server's total.
6. **Order of overdue devices** is by device id. It is stable, but not by urgency.
7. **"See all"** draws the same rows as the card and is not a `DeviceListView`.
8. **Shared text.** "Unknown channel" in the monitor editor now also reads "(not in the list)".

## Release note

- Jobs, script runs, SentinelOne threats, Huntress incidents and overdue backups are now shown completely, in pages or with the total, instead of ending early without saying so.
- "Run overdue backups" now covers every overdue device, not only the 20 listed. It asks first with the number, and says how many backups were started, were refused or are not known.
- The job form offers all scripts and software packages, and keeps a stored choice that is not in the list.
- The backup tabs stay visible with all organizations in view, and a link to a tab keeps its tab when you choose an organization.
