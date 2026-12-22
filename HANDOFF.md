# Handoff: #14876

PR: #14967, https://github.com/LanternOps/breeze/pull/14967 (branch `fix/14876-inherited-permission-at-claim`, base `main`). Not merged; the issue is not closed by hand.

## Answers the brief asks for

- **Callers of the old function.** One reader, `loadRequesterScriptPermissions` in `apps/api/src/services/scriptRequesterAuthority.ts`. It serves:
  - the claim check, `revalidateRequesterPermission`: `script`, the types in `deviceActionCommandRevalidation.ts`, and `install_patches` (`installPatchesRevalidation.ts`);
  - script admission: `scriptExecution.ts`, `scriptDispatch.ts`, `dispatchDeviceCommand.ts`, `commandQueue.ts`.
  All ask the same question, "may this requester do this on this device now", so all moved together. No caller asks a different question; none was left behind.
- **Old and new decision.** 34 fixtures, each on `script`, `reboot` and `software_install`, on real Postgres. They differ in 7 fixtures, all of them an inherited permission or a Quick Support device, and there the new one allows. No other difference remains, so there was no reason to stop.
- **Old function.** Still in the database, unchanged, and still called (see the first decision below).
- **Migration.** None.
- **Statements per claim.** One row: 16 before, 16 now. Six rows of one requester: 40 before, 25 now. Six rows of two requesters: 42 before, 30 now. Pinned in the new suite.

## Decisions for the owner

1. `breeze_command_requester_authority` is still called, in the same statement as `breeze_command_requester_memberships`. It decides which membership the requester is judged on; the new function supplies what that role inherits and the Quick Support access. The new function alone does not give the same decision for every platform admin, and an existing test pins that decision. Dropping the old function from the API needs one more fact from the new one, so a migration.
2. With two roles, the organization role is still the one judged. `authorization_revoked` has a rule of its own for that; the two checks were not merged.
3. A failed read is now shared by the rows of that requester in the batch: all are held and answered at the next claim.

One private note for the orchestrator: `apps/api/src/services/scriptRequesterAuthority.ts`.

## Review

Review run: in-session reviewer subagent. One round.

- Medium, fixed: the two resolvers' answers could be paired on a built-in role held in two partners. Now only the role's permissions are taken from the second answer, plus the organization list on a Quick Support organization. A new fixture covers it and was seen red with the Quick Support condition removed.
- Low, no change: a role change that commits between the two reads falls back to the first answer, the same result as before this change.
- Low, see the private note.
- Low, fixed: a test with a real SQL failure and several rows of one requester.
- Nits on comments, fixed.

## Checks

| Check | Result |
|---|---|
| 22 integration files: the new suite, the suites the brief names, the claim files | 373 passed, 1 skipped (an EXPLAIN case that needs an opt-in variable) |
| New suite alone | 43 passed |
| Unit suites of this check (7 files) | 221 passed |
| Unit suites of the callers and contract tests (12 files) | 521 tests: 520 passed, 1 failed on a missing classification in `parkedFanout.contract.test.ts`; classified, that file re-run: 9 passed |
| `pnpm pre-pr` | 56 passed, 1 failed: the `@breeze/api` typecheck ran out of memory, no result; left to CI |
| `tsc --noEmit` on 8 changed service and test files and all they import | clean (`parkedFanout.contract.test.ts`, one added string, was not in it) |

## Seen red

- Before the implementation: 14 tests of the new suite, among them all six real-claim tests (both cases, for `script`, `reboot`, `software_install`), the 7 fixtures that change, and the count test.
- One more fixture run failed once while two integration runs shared one database; alone it passed.

## Refused calls

None.

## Not verified

- The full `@breeze/api` typecheck: left to CI.
- The whole API unit suite, the web suite and the other integration files: left to CI.
- CI results on the pull request were not awaited.
- No run with a real agent.
