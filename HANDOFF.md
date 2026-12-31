# Handoff: wave A5, each title waits for itself

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15435`, head `1581c7c129`, from wave 15434 (`822b3e38ac`).
Compare with `822b3e38ac`: 29 files changed, 1483 insertions(+), 30 deletions(-).

## Contract

No fixed name was changed. Three additions were needed:

- `removalDueAt(violation, wait, now?)` has an optional third parameter. "A damaged time counts as now" needs the caller's "now". A start that lies ahead of the server's clock counts as now too, so a waiting time of 0 works as before.
- `SoftwarePolicyViolation` has an optional field `waitsSince`: the start of a newer denial that covered the title and no longer makes its finding. Each pass carries it on. Without it, taking a newer denial away would shorten the wait that it started.
- `SoftwareComplianceUpsertInput` has an optional field `decidedAt`: when the pass read which devices the policy decides. `in_force_since` gets this time, not the time of the write, so a mark that is made while a pass runs is not lost.

New exports: `earliestWaitStart`, `cameDueSince`, `forceAfterPass` (`softwareRemovalWait.ts`); `withLiveDenialStart`, `settlePolicyForce`, `markPolicyOutOfForce`, `markInactivePoliciesOutOfForce` (`softwarePolicyService.ts`).

## What the plan asked for

1. The time: done, `softwareRemovalWait.test.ts`.
2. In force: done, every named case, on a real database.
3. Only due titles: done, in the pass and in the job. The job reads the policy, the finding and the times again.
4. Never shorter: done, every named case and the orders of the brief (below).

"Done when": nothing found that is removed sooner than before.

| Order | Before | Now |
|---|---|---|
| Waiting time made shorter while a title waits | due at the finding plus the new time | due at the latest start plus the new time; the save asks as before |
| Waiting time made longer | the job that was queued before removed the title | that job removes nothing; the title waits the longer time |
| "Keep removing" off and on | the wait ran on | the same (K3) |
| Denial taken away and given again | the wait ran on from the old finding | starts again, also for the job of before |
| Newer denial taken away beside an older one | the wait ran on | the wait it started stays |
| Policy to audit and back | the wait ran on | the policy stays in force; the denial's own start decides |
| Policy switched off and on | the wait ran on | starts again |
| Device out of the policy and back | the wait ran on | starts again, if a pass saw the device outside (K2) |
| Two passes at the same time | one uninstall | the same, of the due title only |
| Job from before the change of the code | removed every armed title | the job carries no time; it removes the due titles only |

## What a save asks for now

`willBeArmedForRemoval` asked for `devices.execute` and MFA for a shorter waiting time already, and still does. It now also asks when a save takes away, or disarms, a denial whose titles still wait while another rule of the same policy removes some of them sooner. A strict allowlist that removes what it does not name counts as such a rule. Every other save has the answer it had. A generated comparison with the evaluator holds that each save by which a title comes due sooner asks.

Clear and Approve in the inventory, and the assistant's tools, use the same function. For the next waves:

- A7, A10: a Clear or an Approve of a waiting denial can ask for `devices.execute` and MFA when a wildcard rule removes the same title sooner.

## Deviations

- **The attempt counter.** It is one for a device and a policy, and the titles of a device now come due one after another. So a title that came due after the last attempt starts it again, also on a device that was given up. Without this, a title could use up all attempts and one that comes due later would never be tried. It happens at most once for each title that comes due, only for one that came due in the last 24 hours, and not without a waiting time. The limit and the cooldown are unchanged.
- **The lock of the saves.** The policy route and both tools now lock the policy row `FOR NO KEY UPDATE`. A save that switches a policy off waits for status rows, and a job that holds one writes an audit that refers to the policy. With the lock of before the two could stop each other. Saves still wait for each other.
- The scan and the three saves both mark a policy that is switched off. A mark that fails in the scan is logged and reported, and the scan goes on. The mark comes after the cancel of the queued uninstalls, so that commands are locked before status rows.
- `softwarePolicyUninstallCancel.ts`: when the save switches the policy off, the cancel locks all status rows of the policy in its one statement. What it cancels is unchanged.
- The cancel does not use the `vendor` of the command. The check at delivery judges the vendor already, and commands from before wave A4 have none.
- `softwarePolicyRemovalArming.ts` and the cancel file are not in the plan's list for this wave; the brief allows both.
- An uninstall that is queued already for a device that is offline does not wait again when the policy leaves the device and comes back, or when the waiting time gets longer. The check at delivery asks the policy and the rule, as before; its file is not in this wave.
- A row that is out of force on its device settles as `none`, with the decision `out_of_force` in the remediation metric.

## For the next waves

- A6, A8: in `processRemediateDevice`, an automatic job ends early when no armed title is due. A manual order does not wait and passes this place unchanged.
- A8: "lost" uninstalls are judged from the start of the earliest wait, no longer from the earliest finding.
- A title that comes due while the uninstall of another one is on its way waits for that one and for the cooldown, as a second title did before.
- A device that leaves the policy and comes back between two passes keeps its wait (K2, accepted).
- Rows from before the migration have null in both columns. That part is not counted.
- The page `features/software-policies.mdx` describes the grace period from the first finding. It belongs to the wave that writes the documentation.

## Review

Review run: in-session reviewer subagent.

The reviewer read the first version and found no path that removes a title sooner than before. Findings:

- Fixed: a save that switches a policy off and a running job could stop each other (test first, seen red).
- Fixed: a title that waits could stay without an attempt after another title used them all up.
- Fixed: a mark that fails in the scan no longer stops the scan.
- Fixed: the first version set the counter back in more cases than its comment said; the rule above replaces it.
- Not changed: an uninstall that is queued already does not wait again (see "Deviations").

The fixes were not reviewed a second time.

## Checks

| Check | Result |
|---|---|
| API: software policy, inventory, keep removing, both assistant tools, workers, `autoMigrate`, `migrationRlsScope` | 112 files, 3082 passed |
| `cd apps/api && npx vitest run contract` | 293 files, 9669 passed, 3 skipped |
| Integration: `software*`, `securityAgent*`, `aiToolsPolicyWritesScope`, `aiToolsDeviceSoftwareScope`, `reviewedGroupSoftwarePolicy`, the export and cascade suites, `orgMergeRegistry` | 83 files, 916 passed |
| `pnpm db:check-drift`, `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck. It found one type error, since corrected, and its test half ran out of memory |
| API typecheck after the correction: source half; the 18 changed test files alone | no errors in either |

Seen red, before the change:

- `softwareRemovalWait.test.ts`: 12 of 16, against a stub with the old rule.
- Unit tests of the workers and the service: 14.
- `softwareRemovalWait.integration.test.ts`: 20 of 26, on assertions, for example "the job of before: expected 1 to be 0". The other 6 are guards.
- What a save asks for: 6 tests, with the new check taken out. The others there are guards.
- After the review: the switch-off beside a running job, with the lock of before (the save failed).
- Not seen red: the unit tests of the attempt counter that were added after the review.

Mistakes in the new database test, corrected after the change: the helper left the job of an earlier pass in the queue, which holds one for each policy and device.

## Refused calls

None.

## Not verified

- The full API typecheck of the test files, the whole API and web unit suites and the other integration suites: left to CI, which has not run on this branch.
- Nothing was looked at in a browser, and no real agent uninstalled anything.
- The suites and `pnpm pre-pr` were not run again after the last commit. It changes one type and no behaviour.

## What a person should look at in a browser

Nothing new is visible. On a local stack with one device:

1. Create a blocklist with enforcement and automatic uninstall on and a grace period of 24 hours. Add a title that the device has. Check the policy: the device shows a violation and no uninstall.
2. In the database, move `detectedAt` and `rule.since` in the row's `violations`, `in_force_since`, and `since` of the rule in the policy 25 hours back. Add a second title of the device to the list and check the policy again. Only the first title is uninstalled.
3. Switch the policy off and on, and check it. `out_of_force_at` is set after the first save and empty after the check, and `in_force_since` is new.

## Decisions for the owner

- The attempt counter (see "Deviations"). Taken: a title that comes due later starts it again. The other choice is a counter for each title, which needs a new column or table.
- A save that ends the wait of a newer denial beside an older rule now asks for `devices.execute` and MFA. Titles that a pass has found already keep their wait through `waitsSince`; the question is for those not found yet. Taken: ask, as the brief wants it "in every case".

## Release note

Breeze now counts the waiting time before an automatic uninstall for each application on its own.

## Pull request text

Title: `feat(software): each title waits for itself before an automatic uninstall`

```markdown
## Summary

A software policy can wait some hours before it uninstalls a title by itself. This wave counts that waiting time for each title.

- **When the wait starts.** At the latest of: the denial, the finding on the device, and the moment the policy came into force on the device. A time that is not known is not counted. A damaged time counts as now.
- **Only what is due.** A device with one due and one waiting title is queued for the due one. The job reads the policy, the finding and the times again before it removes anything. A title that waits uses up no attempt.
- **In force.** `software_compliance_status` has two new columns, `in_force_since` and `out_of_force_at`. A full compliance pass marks the devices that the policy no longer decides. Switching a policy off marks all its devices. When the policy comes back, the wait starts again.
- **Never shorter.** A denial that is taken away and given again waits its full time. Taking a newer denial away does not shorten the wait it started.
- **What a save asks for.** A save that takes away a denial whose titles still wait needs `devices.execute` and MFA when another rule of the policy removes them sooner. A shorter waiting time needs both, as before.
- **The attempt counter** starts again when a title comes due after the last attempt, so each title has its attempts.

- **Switching a policy off** waits for uninstall jobs that are running, and they finish meanwhile.

Orders by a person do not wait, and the install side is unchanged.

## Linked Issues

Closes #15435

Refs #15430

## Merge Danger

**Door:** two-way. The migration adds two nullable columns and writes no row.

**Blast radius:** automatic uninstalls by software policies; saving software policies

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below; the rest is left to CI
- [x] Added new tests
- [ ] Manual testing

| Check | Result |
|---|---|
| API: software policy, inventory, keep removing, both assistant tools, workers, `autoMigrate`, `migrationRlsScope` | 112 files, 3082 passed |
| `cd apps/api && npx vitest run contract` | 293 files, 9669 passed, 3 skipped |
| Integration: `software*`, `securityAgent*`, `aiToolsPolicyWritesScope`, `aiToolsDeviceSoftwareScope`, `reviewedGroupSoftwarePolicy`, the export and cascade suites, `orgMergeRegistry` | 83 files, 916 passed |
| `pnpm db:check-drift`, `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck. It found one type error, since corrected, and its test half ran out of memory |
| API typecheck after the correction: source half; the 18 changed test files alone | no errors in either |

The tests of new behaviour were seen red, except the unit tests of the attempt counter that were added after the review. Cases that expect "needs neither" or "as before" are guards.

Export and cascade registration: none needed. The table has no `org_id` and is in the device lists already; the suites above confirm it.

### Not verified

- The full API typecheck of the test files, the whole API and web unit suites and the other integration suites: left to CI, which has not run on this branch.
- Nothing was looked at in a browser, and no real agent uninstalled anything.
- The suites and `pnpm pre-pr` were not run again after the last commit. It changes one type and no behaviour.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mikj7vRHA3y32UYu86
```
