# Handoff: Disaster Recovery page, true states

- **PR:** #15007, https://github.com/LanternOps/breeze/pull/15007 (`fix/dr-true-states` into `main`), open, not merged
- **Covers:** F1 to F13 and F18 of `docs/testing/ui-coherence/backup/dr.md`. F14 to F17 and F19 were not in the brief.

## Answers the brief asks for

- **F1:** one additive request. `POST /dr/plans` takes `groups` and writes everything in one transaction, with the same permission, organization and site checks as adding a group. No migration. Editing still takes several requests; after a partial failure the form stays on the plan and the next save sends only what is missing.
- **F2:** clearing clears, in the form and in the route (`null`).
- **F3:** the execution detail answers the groups stored with the run, else those of its stored results, else `groupsRecorded: false`, and the page says so.
- **F9:** the app has the typed-name pattern, so a failover is confirmed by typing the plan's name in `ConfirmDialog`. A rehearsal keeps one click.
- **F12:** the execution list takes a `cursor` and answers `page`; the page has "Load more".
- **`components/shared/states/`** reached `main` during the work. The page uses it.

## Commits

One per part (1 saving, 2 executions, 3 failed reads, 4 starting), one for docs and the release note, one for the review findings and the shared state parts, and two merges of `main`. The dashboard change that keeps an open editor through a refresh, and F6, are in the commit of part 1.

## Review

In-session reviewer subagent, one round. No critical findings. Seven points fixed, two left and listed in the PR. Summary: comment on the PR. `@strix-security review` was posted after the last push. The full review is still to be run by the orchestrator.

## Checks

| Check | Result |
|---|---|
| API DR unit suites (`src/routes/dr src/services/dr src/services/aiToolsDR src/jobs/dr`) | 460 passed |
| DR integration suites on real PostgreSQL (`integration/dr`, `integration/aiToolsDr`) | 56 passed |
| All API contract tests, two shards | 9,464 passed, 3 skipped |
| Web: DR page, shared states, i18n, guards, locales | 1,915 passed, 1 todo |
| `pnpm pre-pr`: Node contracts, ESLint api and web, typecheck web and docs | passed |
| `pnpm pre-pr`: typecheck api | **did not complete, out of memory in the test half; `pre-pr` ended with exit 1 for this reason only** |
| API source typecheck alone (`tsc --build tsconfig.src.json`) | passed |
| Typecheck of the four changed API test files alone | passed |

After these checks only documentation came in from `main`.

## Seen red first

- Part 1: API unit 8 failed, integration 4 failed, web 7 failed
- Part 2: API unit 11 failed, integration 2 failed, web 8 failed
- Part 3: API unit 4 failed, integration 1 failed, web 5 failed and one suite not loadable without its module
- Part 4: web 7 failed
- After the review: web 9 failed

## Refused calls

None on GitHub. The integration suites ran against a PostgreSQL 16 and a Redis started by hand, because `pnpm test-stack up` could not get its images. Both were stopped before the typechecks.

## Not verified

- The result of the CI on the PR, and the full API typecheck
- The whole API unit suite, the whole web suite and the other integration suites (left to CI)
- The page in a browser
- A real rehearsal, failover or failback. None was started.
- The translations: machine-drafted, pending native review

## Decisions for the owner

1. **A failback asks first too,** like a failover, because it also runs on live machines. The brief named only the failover.
2. **A create whose answer is lost** after the server saved it can be repeated by saving again, which makes a second plan or group. Closing that needs an idempotency key.
3. **The assistant's `get_dr_execution_status`** still answers the plan's current groups. It should get the same change as the page.
4. **The German text for "no executions yet"** used a wrong word for "execution" and was corrected in passing.

## Private notes

- One private note for the orchestrator: `apps/api/src/services/drExecutionService.ts`
- One private note for the orchestrator: `apps/api/src/services/drReadAuthorization.ts`
