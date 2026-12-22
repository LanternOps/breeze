# Handoff: AI pages, third round

- https://github.com/LanternOps/breeze/pull/15019 (`fix/ai-pages-true-states`). #15025 was not touched.
- `origin/main` had not moved since the last merge, at the start and before the last push, so there is no new merge commit.

## The points

1. A request carries `actionLabel`, the label of the caller's own approval row (the newest, if there are several). The page prints it as the title, with the tool under it. `targetSummary` is not in the answer. The integration fixture files its requests with `createActionIntent`, for people and for agent runs. The test checks the whole answer against every argument value and the title against `/approvals/pending`. That title can itself name a target, for example a service and a device, as it does on Approvals.
2. A tool call whose status comes from its request gives the reason. Covered: denied, expired, cancelled, failed (with an error text, with a code only, with an error that is not text), completed and still open. Of the stored result only the error text is read. Found in review: a call closed as denied together with its request, without words of its own, also showed no reason; it now takes the one of the request.
3. `ai.mdx`: both tabs and whose requests they hold, and the API table with all parameters, limits and defaults. The old tab names are replaced on the other feature pages too; steps to approve something now point to Action approvals. The index is regenerated.
4. The access rule judges five requests at a time; result and order are the same. No step of the rule opens a transaction on the request's connection (read through, and the contract test passes).

## Checks

| | |
|---|---|
| Web suites, guards, locales | 2829 passed |
| API unit | 640 passed |
| Integration, real Postgres | 41 passed |
| Contract tests | 9464 passed, 3 skipped |
| Site-scope / integration-suite coverage | 15 / 5 passed |
| ESLint, changed files | clean |
| `pnpm pre-pr` | 59 of 60; the API typecheck ran out of memory |
| API source and changed tests, types | clean |

Seen red first: title and answer 1, reason 1 and again 1 for the review finding, groups 1, page 1. The unit tests of the reason text were written with the code.

CI on the last commit: Type Check passed; other jobs were still running, with no failure, when this was written.

Review run: in-session reviewer subagent, on the main commit of this round. It found no fault in the code, the missing reason above, one missing test (added) and three faults in the docs (fixed). The fixes had no second review.

## Deviations

- The index script is in the root `scripts/` folder and is run from the root: `apps/api/node_modules/.bin/tsx scripts/build-docs-index.ts`.
- The review comment holds a footer that is added to every comment sent from here.

## Not verified

- No page was opened in a browser.
- A denied call that has neither a request nor words of its own still shows no reason: none is stored.
- The reads were not measured on a large table. One read of the requests can use up to five more database connections at a time.
- The whole API unit and web suites are left to CI.

## Decisions for the owner

- None.
