# Handoff: #15470, a CIS fix stays "in progress"

- PR: #15495, https://github.com/LanternOps/breeze/pull/15495 (branch `fix/15470-cis-fix-settles`, base `main`, open, not merged)
- `origin/main` had not moved at the last push, so there is no merge commit.
- No migration.

## Answers the brief asks for

- **Premise:** holds. 22 of the first 28 integration tests failed on the old code, for the expected reason.
- **Claim-time check:** `apply_cis_remediation` is registered in `DEVICE_ACTION_REVALIDATED_TYPES` (and `REVALIDATION_REQUIRED_TYPES`). The assistant's path still works; there is a test for it.
- **Web page:** `CisRemediationsTab` does not read `details` and shows no failure reason today, not even one from the agent. So nothing was built. The new text is in the API as `details.error`.
- **A new fix after a failed one:** can be requested. The request route does not look at earlier actions for the same check. A test covers dispatching a second one.
- **Docs:** `cis-hardening.mdx` has a short section on offline devices, and new wording for the `in_progress` and `failed` rows. `apps/api/src/data/docsIndex.json` was regenerated from it with its script.

## Behaviour beyond the letter of the brief

- A command cancelled after delivery (suspension, offboarding) gives "Cancelled after the device received it (reason). The change may have been applied; run a scan to check."
- `propagateTimedOutDeviceCommand` has a new optional `neverDelivered`. A row without `deliver_by` that was never claimed ends on the execution clock, so the kind of timeout alone would give the wrong text.
- If the command row is gone, the repair pass closes the action at once with the "did not report a result" text.

## Review summary

Reviewer: one in-session subagent, one round. No blockers.

Fixed: the text for a cancel after delivery; `completedAt` in the repair pass; two missing tests; the docs `failed` row.

Not changed: see "Decisions for the owner", and:
- 100 actions that fail to close on every run could hold up the repair pass; the neighbouring pass has the same limit.
- A claim-time cancel locks the command, then the action. An organization move locks them the other way round. The result handler already uses the same order as the cancel. A deadlock is inferred from reading, not reproduced.

## Checks

| Check | Result |
|---|---|
| New integration file | 31 passed |
| Named integration suites, plus claim-cancel audit and requester-on-delivery | 17 files, 394 passed (before the review fixes) |
| Named API unit suites | 63 files, 2,682 passed (before the review fixes) |
| The 26 affected API unit files, after the review fixes | 390 passed |
| API contract tests | 290 files, 9,585 passed, 3 skipped |
| Web `cisHardening` and one other named suite | 12 files, 141 passed |
| `deviceActionCommandRevalidation.test.ts` and eslint on its source, after the last commit (comment only) | 27 passed; lint clean |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory. No result; left to CI |

## Seen red

- First round, before the implementation: 22 failed, 6 passed.
- Second round, before the review fixes: 7 failed, 24 passed.
- 12 deliberate breaks, each caught and reverted (failed tests in brackets): no status guard (3), no `command_id` match (2), `details` replaced (7), `neverDelivered` ignored (1), no approval limit (1), approval limit only (1), no grace period (1), repair ignores running commands (1), newest first (1), missing command row skipped (1), requester check off (5), result handler limited to `in_progress` (1).

## Refused calls

None of the REST writes was refused.

## Not verified

- The API typecheck.
- The whole API and web unit suites, the `rls-coverage` config, and the other integration suites.
- CI on the PR: not watched.
- A real agent, a real offline device, the web page in a browser.
- The repair pass on a large table.
- The combined integration run was not repeated after the review fixes.

## Decisions for the owner

1. **Index.** `cis_remediation_actions` has no index that leads with `command_id`. A partial index on `(command_id) WHERE status = 'in_progress'` would serve both the close and the repair. It needs a migration, so it is not in this PR. Recommended if the table gets large.
2. **Platform admin without a membership.** A CIS fix requested by one is treated at claim like the other device actions, such as reboot: it is cancelled. Kept the same for consistency.
3. **The "did not check in in time. Nothing was changed." text.** Used as the brief gives it. It can be inexact in rare cases: the device did check in but the command was held until its deadline, or a send reported as failed did reach the device. A real answer that arrives later still wins.
4. **Failure reason in the web page.** None is shown today. Worth a follow-up.

One private note for the orchestrator: look at `apps/api/src/jobs/cisJobs.ts`.

## Release note

A CIS fix no longer stays "in progress" when its device never answers: it closes as failed or cancelled with a reason, and fixes that were already stuck are closed too. An offline device can now receive an approved fix for up to 7 days after the approval.
