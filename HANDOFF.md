# Handoff: Disaster Recovery page, second round

- **PR:** #15007, https://github.com/LanternOps/breeze/pull/15007 (`fix/dr-true-states` into `main`), open, not merged
- `origin/main` had not moved when the round began, so there was nothing to merge first. It moved during the checks and was merged before the last push (merge commit, no conflicts).

## The four points

1. **The confirmed plan is the plan that runs.** Continue reads the plan again and shows its groups and number of devices. The start sends the plan's `updatedAt`; the server compares it under the plan lock and answers `409` `dr_plan_changed` when it differs. Without the field, as before. The docs say what a script should send.
2. **The execution list** answers a cursor where its search ended, so "Load more" stays. A refresh keeps the rows shown and the place reached. An empty part of the history is not called an empty history.
3. **`DRPlanEditor.save.test.tsx`** presses Escape on the dialog panel, and also checks that Escape closes the dialog once the save has ended.
4. **`get_dr_execution_status`** answers the recorded groups and `groupsRecorded`, as the page does.

## Seen red first

- API unit: 12 failed. Integration: 3 failed. Web: 15 failed.
- Point 3: the guard was there already, so the new assertion was seen red with the guard taken out (1 failed).

## Checks

| Check | Result |
|---|---|
| API DR unit suites (`src/routes/dr src/services/dr src/services/aiToolsDR src/jobs/dr`) | 12 files, 474 passed |
| Integration on real PostgreSQL (`integration/dr`, `integration/aiToolsDr`, `integration/aiToolsBackupReadsSiteScope`) | 10 files, 79 passed |
| All API contract tests, two shards | 284 files, 9,464 passed, 3 skipped |
| Web: DR page, shared states, i18n, guards, locales | 113 files, 1,929 passed, 1 todo (DR page: 104) |
| `pnpm pre-pr`: Node contracts, ESLint api and web, typecheck web and docs | passed |
| `pnpm pre-pr`: typecheck api | **did not complete, out of memory in the test half; `pre-pr` ended with exit 1 for this reason only** |
| API source typecheck alone (`tsc --build tsconfig.src.json`) | passed |
| Typecheck of the seven changed API test files alone | passed |

The suites and the API source typecheck were run again after the merge of `main`, with the same counts. `pre-pr` and the typecheck of the test files ran before it, not after.

## Refused calls

None.

## Not verified

- The result of the CI on the PR
- The whole API unit suite, the whole web suite and the other integration suites (left to CI)
- The page in a browser
- A real rehearsal, failover or failback. None was started.
- The translations: machine-drafted, pending native review

## Decisions for the owner

1. **A rehearsal keeps one click** and sends no `updatedAt`, because nothing was shown to confirm. A plan changed a moment ago is rehearsed as it is now.
2. **The field is optional.** A script that leaves it out starts the plan as it is at that moment. Requiring it would break older clients.
3. **Cursors are sealed** and cannot be read or built by a client.
4. **"Load more" searches one part of the history per click.** A part may hold nothing to show; the page then says so.

## Review

No reviewer subagent this round; the changes were read through once in the session. `@strix-security review` was posted after the last push.
