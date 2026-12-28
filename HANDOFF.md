# Round 2

PR #15495, https://github.com/LanternOps/breeze/pull/15495, branch `fix/15470-cis-fix-settles`, open, not merged. Last commit `b9539a47cb`. No migration.

## Changes

1. **Approver check at the claim.** `apply_cis_remediation` has its own revalidation, `revalidateCisRemediation` in `services/deviceActionCommandRevalidation.ts`: the requester check first, unchanged, then the approver of the action in `payload.actionId`, which must be on this command and this device.
   - The approver needs two reads: the resolver for permissions does not look at whether the user is active, so the "is active" resolver is asked as well. `resolveRequesterActive` is exported for that.
   - The new cancel reason is `approver_not_authorized`. Text on the action: "Cancelled before the device received it: no active approver of this fix holds devices:execute for this device, its organization or its site". It is also true for an action without an approver.
   - All reads are on the claim's own connection, no Redis. In the agent's organization context the action is readable; a partner technician is resolved through the two resolvers (tested on the heartbeat claim).
   - A read that fails with an error holds the command for the next claim, as for every other claim check. An action that is not found, or has no approver, is cancelled.
   - Same person for both: read once.
2. **Primary key.** `settleCisRemediationWithoutResult` takes `actionId` from the payload (reaper, cancel) or the row (repair). The `command_id` and `in_progress` conditions stay. Without a valid id it uses `command_id` alone.
3. **Docs.** The offline paragraph names the approver, and has the sentence on baselines and later scans. Checked in the code first: only the approve route, the dispatch job, the result handler and the settle write to an action, and nothing cancels its command when a baseline or scan result changes. `docsIndex.json` regenerated.
4. **Merges.** `origin/main` merged twice, because it moved during the checks. One conflict, in the reaper's list of passes: both sides added one, both are kept.
5. `commandDispatch.registrations.test.ts` pins which check each type has; it now expects the new one.

## Checks

After the last merge:

| Check | Result |
|---|---|
| Integration file of this PR | 57 passed (part of the next line) |
| Integration suites that name the listed modules, plus claim-cancel audit, requester-on-delivery and late patch result | 13 files, 254 passed |
| API unit suites that name the listed modules, plus reaper, cancel and settled patch suites | 61 files, 1,433 passed |
| `npx vitest run contract` | 290 files, 9,589 passed, 3 skipped |

After the first merge, not repeated after the second:

| Check | Result |
|---|---|
| `pnpm test:docs-automation` | 6 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory. No result; left to CI |

## Seen red

- Before the change: 18 of the 57 integration tests failed, for the expected reasons (the command was delivered, or the wrong action was closed).
- 10 deliberate breaks, each caught and reverted (failed tests in brackets): no active check (3), no permission check (8), action not matched to the command (1), action without approver delivered (4), bad payload delivered (2), requester result ignored (2), same person read twice (1), settle ignores the action id (1), settle without the command condition (2), settle without the id check (5).

## Not verified

- The API typecheck.
- The whole API and web unit suites, the `rls-coverage` config and the other integration suites.
- CI on the PR: not watched.
- A real agent or a real offline device.
- No second reviewer read the round 2 changes.

## For the owner

- The approver is judged by the same rule as the requester. Someone with both an organization role and a partner role is judged on the organization role at the claim. Dispatch accepts either role, so such an approver can pass at dispatch and be refused at the claim.
- The index on `command_id` from round 1 is no longer needed for closing an action. The fallback, for a payload without a valid id, still scans.
- `docsIndex.json`: a full regeneration on the merged tree also adds a section from another change on `main`. That is left out of this PR.

## Release note

A CIS fix no longer stays "in progress" when its device never answers: it closes as failed or cancelled with a reason, and fixes that were already stuck are closed too. An offline device can receive an approved fix for up to 7 days after the approval, as long as the people who requested and approved it may still do so.
