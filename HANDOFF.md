# Handoff: AI pages show what was really read

## Pull requests

The change passed 1,800 changed lines without locales, so parts 5 to 7 are a second pull request on the same base (main). They do not depend on each other and merge together without a conflict.

| | Parts | Branch | Pull request |
|---|---|---|---|
| 1 | AI risk, AI usage, Approvals, Runs | `fix/ai-pages-true-states` | #15019, https://github.com/LanternOps/breeze/pull/15019 |
| 2 | Fleet, AI for Office, Chat / Fleet Design / AI agents | `fix/ai-pages-true-states-2` | #15025, https://github.com/LanternOps/breeze/pull/15025 |

Neither is merged. No CI result was waited for.

## What each finding became

- **AI risk** F1: the tabs ask for one organization (`organizationRequired`). F2: `needsApproval=true`, built from `checkGuardrails` (`services/aiApprovalExecutionFilter.ts`). F3: filtered on the server; a cut list says so, and the merged denials end where the first cut source ends. F4: error with Retry; a feature that is off is said to be off.
- **AI usage** F1: error, no figures. F2: asks for one organization. F3: error, and the earlier conversations go.
- **Approvals** F1: the one request is read by `intentId` or `approvalId`. F2: `sort=expiringSoonest` on the server, paged by cursor.
- **Runs** F1: live runs that are shown are read again by id. F2: paged by cursor from where the list ends. Run record F1: the reason in words.
- **Fleet** F1: "—" with an error. F2: totals of the lists; `counts=status` on deployments. F3: `orgId` on deployments.
- **AI for Office** F1 to F5: as asked. The route answers 400 for a negative or too large budget; it already did for the other limits.
- **Chat** F1: error with Retry in the tab. **Fleet Design** F1 to F3 and **AI agents** F1: as asked.

## Review

Review run: in-session reviewer subagent. One round over both branches; it ran no tests. 14 findings, all handled:

- PR 1: a linked request made each refresh ask for more rows and kept decided ones; an overtaken refresh skipped the count; a late failure of Load more showed under the new order; a link that matched directly was not kept; merged denials showed days that only looked quiet; a run the server no longer sends stayed; a failed second read hid new runs; a comment in the approval filter was wrong, and its test now checks both directions.
- PR 2: a late Start answer changed the next organization's list; Retry beside a running reply; overlapping reads of one tab; a late body in Sessions and Usage; a link to another agent during an edit; the order of chosen users counted as an edit; an alert total that was missing showed as 0.

## Checks

| Check | PR 1 | PR 2 |
|---|---|---|
| Web suites of the touched pages, guards, locales | 2217 passed, 2 failed; both fixed and re-run, 561 passed | 546, 939 and 1159 passed; 2 failed, fixed and re-run green |
| API unit suites of the touched routes | 210, 311, 3 passed | 77, 47 passed |
| Integration on real Postgres, site-limited caller | 27 passed | 2 passed |
| `npx vitest run contract` | 284 files, 9464 passed, 3 skipped | 284 files, 9464 passed, 3 skipped |
| Site-scope and integration-suite coverage contracts | 15 and 5 passed | not run |
| ESLint, changed files | clean | clean |
| `pnpm pre-pr` | 59 passed, 1 failed: API typecheck, out of memory | 59 passed, 1 failed: API typecheck, out of memory |
| API sources and changed test files type-checked separately | no errors | no errors |

The checks ran before the last merge of main. It changed no file of these pull requests except the release note draft, which merged without a conflict. On PR 2 it also ran before the review fixes, which touch web code only.

## Seen red

- On the code before the change. PR 1: AI risk and AI usage 24, approvals 7 of 8, runs 9 of 11, integration 6. PR 2: Fleet 3, AI for Office 14 web and 3 API, part 7 10. The others are controls that hold on both sides.
- On the code before the review fixes. PR 1: 7. PR 2: 8.

## Refused calls

None. One deviation: the comment `@strix-security review` was sent with exactly that body on both pull requests, but the attribution footer was added to it on the way. If the review did not start, post the comment again by hand.

## Not verified

- No page was opened in a browser.
- The API typecheck did not finish. CI has to show it.
- The whole API unit and web suites are left to CI.
- The new orders and filters were not measured on large tables.
- Locale strings other than English are machine-drafted.
- Not every review fix has its own test: the count after an overtaken refresh and Retry's inert look in the chat tab have none.

## Decisions for the owner

1. **Titles.** The brief's title names Fleet, which moved to PR 2, so PR 1's title is narrowed and PR 2 has its own.
2. **Fleet commit and revert** are both in PR 1's history, because force-push is not allowed. The net change is nothing.
3. **AI risk and AI usage ask for one organization** instead of reading all the caller may see.
4. **"Actions that need approval"** also lists an action that was put to a person though it is rated lower. It leaves out event log reads a chat ran unasked, and calls refused before anybody was asked; those are under denials.
5. **Cut lists** (200 executions, 100 events) say so; there is no Load more.
6. **Approvals:** a cursor made for another order is ignored.
7. **Runs:** when more than a page of runs is new, the list starts again at page 1. A run that moved on stays in a filtered, longer list with its new status. The reason is also shown for blocked runs; an unknown code is shown as it is.
8. **Fleet:** active deployments are running, downloading and installing. Active policies need one more read.
9. **AI for Office:** filters start from the organization in the header and follow it. The largest budget is what the column can hold.
10. **Chat:** while a conversation without messages is unread, its composer is disabled. Closed conversations (F2 of `ai-chat.md`) were not in the brief. Only the workspace tab panel changed, no Wisp part.
11. **Fleet Design:** unreachable devices are links by id, because the design holds no names. An open design closes when the organization changes.
12. **AI agents:** with unsaved changes the drawer's X, Escape and backdrop are blocked with the reason, as for schedules, and Cancel asks. The create flow does the same.

Private notes for the orchestrator: none.
