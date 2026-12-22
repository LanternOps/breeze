# Handoff: #5137, the requester on every delivery path

- PR: #14974, https://github.com/LanternOps/breeze/pull/14974
- Branch: `feat/command-requester-on-every-delivery`, base `main`. Not merged. No issue was closed.

## Answers the brief asks for

**Callers of `partitionClaimable`.** There are four in production code: the push claim, the re-send, and two in the heartbeat claim. The push passes the field explicitly. The other three pass whole `device_commands` rows. The field is required in the type, and the test fixtures pass an explicit null. No production caller needed a null.

**What happens after each re-send answer.**
- `not_eligible` and `changed` are final for the exchange: counted, nothing sent, the row ends at its deadline (or as whatever changed it).
- An error is no longer mixed with them. It is `check_failed`: no delivery record, no re-send mark, no frame, no early failure. The same connection tries again after 15 to 30 seconds, then with a doubling wait of at most 10 minutes, until too little of the command's time is left.
- It keeps the agent's first answer. An agent that said "never accepted" is bound to that request, so asking again would give no usable answer.

**What the person who clicked sees when the push cancels.** The dispatcher returns `delivery: 'cancelled'` and `cancelReason: 'authorization_revoked'`. The device command routes pass both on and audit them, the bulk route returns "Command cancelled before delivery (authorization_revoked)", and the web shows an error toast that names the reason. The script, wake, software and patch callers handle a cancelled claim already. Tested through the real dispatcher with a connected agent.

**Unchanged.** `commandReconcilePolicy.ts`, the check itself, migrations, the agent, and the switch (off by default; the tests turn it on).

## Checks

| Check | Result |
|---|---|
| New integration file, before the implementation | 8 failed, 4 passed (12) |
| New integration file, final | 16 passed, twice |
| New file, reconcile, requester and push-claim integration, final code | 5 files, 169 passed |
| Wider claim, dispatch, delivery, result, relay, reattach and parked integration, before the review fixes | 31 files, 608 passed, 1 skipped |
| Agent WebSocket integration, before the review fixes | 3 files, 58 passed |
| Unit, wide set, before the review fixes | 75 files, 2278 passed |
| Unit, path files, final code merged with `main` | 25 files, 1049 passed |
| `pnpm pre-pr` | 56 passed, 1 failed (API typecheck, out of memory) |
| Scoped API typecheck: changed files and every file that uses `partitionClaimable` | no errors |

**Seen red.** The 8 failures above, each on an assertion about the new behaviour. After the review, two mutations (removing the catch around the re-send's reads; giving up when the delivery records cannot be read at a later try) each failed the one test written for it. The tests for a connection that closes during the check and for too little time left were added after the code and were not seen red.

One private note for the orchestrator: `apps/api/src/__tests__/integration/commandRequesterOnDelivery.integration.test.ts` (which cases were red, by path).

## Review

One in-session reviewer subagent, nothing blocking. Three findings to fix and five small ones. The fixes and what was left are in the review comment on the PR.

## Refused calls

None. All GitHub writes went through on the first try.

## Not verified

- The full API typecheck did not finish; CI has to confirm it.
- The full API unit and integration suites were left to CI, and CI results were not looked at.
- The web and portal suites were not run (nothing changed there).
- No real agent binary.
- The growth of the wait between tries, and two answers sharing one timer, have no test.

## Decisions for the owner

1. **A failed read is tried again only on the same connection.** If the connection ends first, the command ends at its deadline. Trying on a later connection would need the first request's id to be stored.
2. **`check_failed` covers any eligibility read that fails** (trust, requester, per-type checks, the row itself), not only the requester's permission.
3. **New metric label value** `check_failed` on `breeze_command_reconcile_outcomes_total`. A dashboard that adds up the outcomes counts such a command more than once.
4. **The web toast shows the reason as its code** (`authorization_revoked`), as it does for every other cancel reason. Plain words would be a separate web change.
