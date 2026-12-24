# Handoff: cloud-flow-runs-complete

PR: #15210, https://github.com/LanternOps/breeze/pull/15210, `fix(web): the flow record shows all its runs`. Branch `fix/flow-runs-complete`, targets `main`. Not merged. The brief named no issue, so the PR has no `Closes` line.

## What the brief asks to be said

- **Paging:** "Load more", as `docs/agents/ui-coherence.md` names for histories. The number shown is the server's total.
- **Offset or key:** offset cannot keep a page still when a run starts, so paging is by `created_at` and `id`, with microseconds, in an opaque `cursor`. `limit`, `offset` and `status` work as before. `cursor` with `offset`, or a malformed cursor, is a 400.
- **New runs while paging:** with one page loaded the list follows the newest run. With more, the rows stay, a line counts the newer runs, and "Show the newest runs" leads to them.
- **Reading again:** every 10 s while a loaded run is active, from the first page to the last one with an active run. Never more pages than are on screen.
- **Organization:** the server allows all organizations to a person who has several, so the tab offers it.
- **Baselines:** nothing to take out. No list there names a file this PR brings into line.
- **Integration suite:** `flowRunPages.integration.test.ts` is owned by suite `flow` through its existing pattern in `integration-suites.txt`. No line was added.
- **Marks:** F1, F2, F3, F4, F5, F6, F8 and F10 say `Fixed: #15210`. F7 and F9 were not in the brief.

## Review

Review run: in-session reviewer subagent. Nothing serious. Six smaller findings were fixed, each with a test that was red first; they are listed in the PR comment. Two were left:

- Another organization in the header keeps the number of loaded pages.
- A re-read goes as deep as the last page with an active run.

## Checks

| Check | Result |
|---|---|
| Web: flows, automations, `EntityLink`, `lib/__tests__`, i18n, locales | 173 files, 2986 passed, 1 todo |
| Web: `components/billing/shared`, `components/ai` | passed |
| API: run service, cursor, flows route, AI tools for flows | 4 files, 237 passed |
| Integration on real Postgres: `flowRunPages` | 4 passed |
| API contract tests | 285 files, 9480 passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1652 passed, 0 failed |
| `pnpm pre-pr` | 59 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory, with no type error reported. eslint for api and web, and the web and docs typechecks, passed |
| `tsc -b tsconfig.src.json` in `apps/api` | passed |
| Typecheck of the changed API test files only | passed |

The contract tests ran before the review fixes. `pre-pr` ran after the first merge of `main`. A second merge of `main` followed, with docs, CI and agent files and one unrelated API service; nothing was run again after it.

## Seen red

- Cursor and route tests before the implementation (module missing).
- Web tests before the implementation: no Load more, no organization line, no Retry in the deliveries, raw cron, no script link, an unknown status that read everything. In that run "an answer to an older filter never replaces a newer one" and "on the first page a new run appears by itself" already passed.
- Five web tests and two API tests for the review findings, before their fixes.
- Mutation: the cursor cut to milliseconds, 1 of 4 integration tests failed.
- Mutation: the chat link without its conditions, 3 failed; never a link, 2 failed.

## Refused calls

None.

## Not verified

- The page in a browser.
- The full API unit, web and integration suites, and the full API typecheck: left to CI. CI had only started when this was written.
- A query plan for a flow with very many runs.
- The translations, by a native speaker.

## Decisions for the owner

1. An address restores at most 20 pages (1,000 runs). "Load more" goes on from there.
2. A notification channel has no page of its own, so its link opens the delivery settings (`/alerts/delivery`).
3. "Created in Breeze AI" is a link only for the person who created the flow, with the right to use Breeze AI. If the chat is gone, a message says so.
4. A flow that belongs to one organization shows its runs whatever organization the header has.
5. The cron helper now gives words only when they say the whole schedule. The job form and run history share it, so they show the expression in the other cases, and "daily hh:mm" is new there.
6. Webhook deliveries still page by time and the server gives no total for them, so none is shown.
7. Not part of this PR: on `main`, `docsIndex.json` lacks the section "Limits on time entries" of the mobile docs. Running `scripts/build-docs-index.ts` adds it.
