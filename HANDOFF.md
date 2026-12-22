# Handoff: AI pages, second round

- https://github.com/LanternOps/breeze/pull/15019 (`fix/ai-pages-true-states`)
- https://github.com/LanternOps/breeze/pull/15025 (`fix/ai-pages-true-states-2`)

`origin/main` was merged into both, at the start and again before the last push. Both bodies are updated.

## Point 1: which way, and why

Both. The second source is read, **and** the texts are narrowed.

- Reading the requests is possible without changing who may see what: the new read (`GET /ai/admin/action-requests`) keeps the page's own permission and organization check, and applies the read rule of the Approvals page on top: the caller has an approval row for the request, and may still see it (this holds the site limit). It never returns the arguments.
- That rule is per person. A request that was put only to other people is not in the answer. Showing it would widen who sees what, so the tabs, the empty texts, `scripts.mdx` and the release note say what the list holds and link to Approvals.
- One row per action: a request is left out when the tool executions list its call for this caller. A call in a session the caller cannot read does not hide the request.
- Found in review: a chat that stops waiting leaves its tool call "pending" for good. The list, its filter and its figures now show how the request ended.
- Cut: each source is cut by itself (100 requests). The merged list ends where the first cut source ends and says so, also when the rows at the cut are not shown.

## The other points

2. The tab is kept on AI risk (`keepHashAcrossOrgSwitch`). The only other page of the two pull requests that draws `OrgRequiredState` is AI usage: it has no tab and no hash, so there is nothing to keep.
3. Two queries instead of four, on every tab: one grouped read for all figures, one for the list. The answer keeps its shape.
4. Policy figures send `appliesToOrgId` with `skipOrgIdInjection`; with all organizations in view they send no filter, like the policies page.
5. The composer is off while the conversation is read, and the store refuses a send and "Try again" in that time, so no text is lost.
6. A late rollback or apply is dropped after an organization switch, and also after another design was opened.

## Checks

| | 15019 | 15025 |
|---|---|---|
| Web suites, guards, locales | 2227 passed | 1678 and 1161 passed |
| API unit | 594 passed | 124 passed |
| Integration, real Postgres | 38 passed | 2 passed |
| Contract tests | 9464 passed, 3 skipped | 9464 passed, 3 skipped |
| Site-scope / integration-suite coverage | 15 / 5 passed | 15 / 5 passed |
| ESLint, changed files | clean | clean |
| `pnpm pre-pr` | 59 of 60; the API typecheck ran out of memory | 59 of 60; the API typecheck ran out of memory |
| API source and changed tests, types | clean | clean |

CI: Type Check passed on both pull requests (15019: on the commit before the last one). On 15019 one web shard failed on a stale entry in the text-key baseline, left by the first round; the entry is removed (`src/locales` and ai-risk: 724 passed). At the time of writing CI runs again on 15019, and on 15025 a few jobs were still open, with no failure.

The suites ran before the last merge of main (one commit, software inventory, no file in common); `pre-pr` and the type checks ran after it.

Seen red first: 15019 page 10, action requests 7 (route missing), status filter 1, stale call 1; 15025 Fleet 1, chat 2, Fleet Design 3. The unit tests for the figures were written with the change and not seen red; two expectations in existing tests were changed for the two-query read and the policy reads.

Review run: in-session reviewer subagent, on 15019 only. It found the stale "pending" call (fixed), missing access tests (a partner user and a caller who may no longer decide were added) and wording (fixed).

## Deviations and refused calls

- No call was refused.
- The review comments hold a footer that is added to every comment sent from here, so their body is not only `@strix-security review`. 15019 has the comment twice: one more push followed the first.

## Not verified

- No page was opened in a browser.
- The whole API unit and web suites were not run here; CI runs them. The CI result of the last commit of 15019 was not awaited.
- The new reads were not measured on a large table.
- Translations are machine-drafted.
- 15025 had no second review by a subagent.

## Decisions for the owner

- Should holders of the AI risk permission see every action request of the organization, also those put only to other people? That changes who may see what, so it was not done.
- Noticed, not changed: on Fleet Design the refusals of a rollback from the header are cleared at once by the reload that follows, so the page never shows them.
