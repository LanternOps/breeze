# Handoff: PR #14974, second round (merge with #14973)

- PR: https://github.com/LanternOps/breeze/pull/14974, branch `feat/command-requester-on-every-delivery`, tip `676cc019b0`.
- `origin/main` was merged with merge commits, no rebase and no force-push. It moved while the checks ran, so it was merged several times. The last merge that brought code has #14967; the ones after it brought only files under `docs/testing`.
- Conflict: only `apps/api/src/routes/agentWsReconcile.ts`. Kept: the `Map<string, number>` of #14973, plus the `check_failed` timer, `unchecked` and `failedChecks`. No other source line changed for the merge; the rest is tests.

## The retry checked against #14973

1. **When a waiting case is in `settled`.** It is entered when the agent is asked (`request()`), so before the answer and before any wait. A waiting row stays `sent` with the same claim time, so a read that goes past its claim finds it and `forgetEnded` keeps it. It is not asked about twice.
2. **If `forgetEnded` drops it.** That needs a read showing that the case ended. The wait does not depend on `settled`: it keeps its own rows. The try then finds the row changed, sends nothing, counts `changed` and ends the wait.
3. **Claimed again meanwhile.** The new claim is a case of its own and may be asked about. The waiting try is for the old claim; `sameDelivery` compares `executed_at`, so the row is left alone. The same holds for a command that was cancelled, and for one that a newer setting replaced (the new single-probe `notSuperseded`).
4. **Budgets.** A try uses none of the requests per connection and no place in the budget for asks. It does take a place in the queue for re-sends, as any re-send does. While it waits, it adds one row to `rowsToRead`, as any open settled case does; the limit of 600 rows does not cut it off, because a try does not go through that read.
5. **Sweep.** `hasNew` skips the case because it is in `settled`. The sweep never forgets cases; only a pass does.
6. **End of the connection.** The method is `closed()` (there is no `end()`). It clears `outstanding`, `unchecked` and all three timers; `tryAgain` and `later` do nothing after it. `settled` is not cleared, as in #14973; it goes with the object.
7. **Index and plans of #14973.** Unchanged; `commandReconcilePlans` passes.

#14967 (pick-up check for scripts, restarts and installs) merged without a conflict. It adds a cache per claim batch inside `partitionClaimable`; a re-send is a batch of its own, so each try reads anew.

## Tests added

- `agentWsReconcile.test.ts`, 6: not asked again by a pass or the sweep; tried without a request or a place in the ask budget; tried when more older rows are open than one read takes; claimed again; dropped with the connection; the wait doubles up to its limit.
- `commandRequesterOnDelivery.integration.test.ts`, 3: claimed again, cancelled, or replaced by a newer setting while it waited.
- The behaviour was already right after the merge, so none of them was red first. Each was checked by breaking the code: 11 mutations (8 unit, 3 integration), and each made the test for it fail. All restored.

## Checks

On the merge with #14967 (after it only `docs/testing` files changed):

| Check | Result |
|---|---|
| Integration: `commandReconcile*`, `commandRequesterOnDelivery`, `commandAuthorizationSubject`, `commandDelivery*`, `agentWs*`, `requesterAuthorityAtClaim`, `scriptRunRequesterAuthority`, `commandPushClaim` | 13 files, 355 passed |
| Unit: reconcile, sweep, `agentWs*`, relay, subject, dispatch, claim check, script revalidation | 37 files, 1279 passed |
| All API files with "contract" in the name, unit config | 272 files, 9300 passed, 3 skipped |
| The same, integration config | 51 files, 437 passed |
| RLS coverage | 117 passed |
| RLS session context | 26 passed, 5 skipped |
| Site-scope coverage / integration-suite coverage | 15 passed / 5 passed |
| `pnpm pre-pr` | 56 passed, 1 failed: the `@breeze/api` typecheck was killed for lack of memory and gave no result |
| Typecheck of the changed files and every file that names the claim check or this class, with their imports | no errors |
| ESLint on the changed files | no findings |

## Not verified

- The full `@breeze/api` typecheck, the whole API unit suite and the web suite: left to CI.
- Contract tests outside `apps/api`, other than those in `pre-pr`.
- A real agent, and more than one API process with the switch on. The switch stays off by default.

## Refused calls

None.

## Decisions for the owner

None. The PR has to be put in the merge queue again; this session did not do that.
