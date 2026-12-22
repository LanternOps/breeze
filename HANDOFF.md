# Handoff: Backup page, second round

| PR | Branch | Head | State |
|---|---|---|---|
| #15006 | `fix/backup-true-states` | `f3d0282991` | open, main merged, all four items done |
| #15018 | `fix/backup-true-states-actions` | `b976a274c0` | open, contains #15006, all three items done. Merge after #15006 |

`@strix-security review` is posted on both after the last push. Nothing merged, no issue closed.

## Checks

| Check | #15006 | #15018 |
|---|---|---|
| Web backup suite | 962 passed | 1004 passed |
| Web guards and locales | 1763 passed, 1 todo | 1763 passed, 1 todo |
| API backup suite and the assistant's verification tool | 1763 passed | 1774 passed |
| All contract tests | 9462 passed, 2 failed; one fixed since, its file passes | 9463 passed, 1 failed |
| `pnpm pre-pr` | 59 passed, 1 failed | 59 passed, 1 failed |
| Integration file for verification scope | 2 passed | not run apart |

- The `pre-pr` failure is the API typecheck: out of memory. The runtime code and the changed test files pass on their own. The complete check is left to CI.
- The contract failure left is "the in-memory signal alone does not approve" (`chatPlanApproval.contract.test.ts`): over its 5 second limit here, on `main` too; passes with a longer limit. Not touched.
- The contract, guard and API suites of #15018 ran before the last merge of #15006 and main into it; the contract run also before the web fixes that followed the review. The contract run of #15006 was before its last merge of main.
- Tests for changed behaviour were seen red first.
- Review run: in-session reviewer subagent, one per pull request.

## Not verified

- A real browser, a real agent, a real Hyper-V host. Translations not read by native speakers.
- The whole unit suites and the other integration suites: CI.

## Decisions for the owner

1. **A silent Hyper-V action is free again after the next discovery that answers**, as asked. That discovery starts at once, and the host may still be working on the action, so it can show the old state. Safer: wait for the end of the command itself, which needs a new API field.
2. The "Run all" preview works per device, the run per kind of data. A first backup whose next part is not due yet is named only after the run.
3. A pass of one part of a first backup replaces only failures of such parts, not a failure of a full check.
4. "Overdue" still counts devices whose backup is already running.
5. SQL Server backup and verify, and VSS, still answer as before when a device is silent. `502` also stays where the server could not queue a command at all.
6. Running actions and unknown outcomes are kept by the open Backup page. Reloading the browser forgets them.

No refused calls. No private notes.
