# Handoff: wave A5, each title waits for itself

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15435`, head `1de3f91378`, from wave 15434 (`822b3e38ac`).
Compare with `822b3e38ac`: 49 files changed, 2631 insertions(+), 91 deletions(-).

## Contract

No fixed name was changed. Three additions were needed:

- `removalDueAt(violation, wait, now?)` has an optional third parameter. "A damaged time counts as now" needs the caller's "now". A start that lies ahead of the server's clock counts as now too, so a waiting time of 0 works as before.
- `SoftwarePolicyViolation` has an optional field `waitsSince`: the start of a newer denial that covered the title and no longer makes its finding. Each pass carries it on. Without it, taking a newer denial away would shorten the wait that it started.
- `SoftwareComplianceUpsertInput` has an optional field `decidedAt`: when the pass read which devices the policy decides. `in_force_since` gets this time, not the time of the write, so a mark that is made while a pass runs is not lost.

New exports: `earliestWaitStart`, `cameDueSince`, `forceAfterPass` (`softwareRemovalWait.ts`); `withLiveDenialStart`, `settlePolicyForce`, `markPolicyOutOfForce`, `markInactivePoliciesOutOfForce` (`softwarePolicyService.ts`); `lastUninstallSentBeforeStamp` (`softwareUninstallRecovery.ts`); `lockComplianceRowsOfPolicy` (`softwareComplianceRowLock.ts`).

## What the plan asked for

1. The time: done, `softwareRemovalWait.test.ts`.
2. In force: done, every named case, on a real database.
3. Only due titles: done, in the pass and in the job. The job reads the policy, the finding and the times again.
4. Never shorter: done, every named case and the orders of the brief (below).

"Done when": nothing found that is removed sooner than before.

| Order | Before | Now |
|---|---|---|
| Waiting time made shorter while a title waits | due at the finding plus the new time | due at the latest start plus the new time; the save asks as before |
| Waiting time made longer | the job, or the command of an offline device, that was queued before removed the title | neither removes anything; the title waits the longer time |
| "Keep removing" off and on | the wait ran on | the same (K3) |
| Denial taken away and given again | the wait ran on from the old finding | starts again, also for the job and the command of before |
| Newer denial taken away beside an older one | the wait ran on | the wait it started stays |
| Policy to audit and back | the wait ran on | the policy stays in force; the denial's own start decides |
| Clear and Deny again in the inventory | the wait ran on from the old finding | starts again, also before the next pass |
| Policy switched off and on | the wait ran on | starts again, also when a mark failed or a delayed pass wrote its rows in between |
| Device out of the policy and back | the wait ran on | starts again, if a pass saw the device outside (K2); a command queued before is cancelled |
| A save or a mark beside a job that starts | the job could decide on the older state | the job waits for it, or the save meets the job's commands |
| Two passes at the same time | one uninstall | the same, of the due title only |
| Job from before the change of the code | removed every armed title | the job carries no time; it removes the due titles only |

## What a save asks for now

`willBeArmedForRemoval` asked for `devices.execute` and MFA for a shorter waiting time already, and still does. It now also asks when a save takes away, or disarms, a denial whose titles still wait while another rule of the same policy removes some of them sooner. A strict allowlist that removes what it does not name counts as such a rule. Every other save has the answer it had. A generated comparison with the evaluator holds that each save by which a title comes due sooner asks.

Clear and Approve in the inventory, and the assistant's tools, use the same function. For the next waves:

- A7, A10: a Clear or an Approve of a waiting denial can ask for `devices.execute` and MFA when a wildcard rule removes the same title sooner.

## Deviations

- **The attempt counter.** It is one for a device and a policy, and the titles of a device now come due one after another. So a title that came due after the last attempt was sent starts it again, also on a device that was given up. Without this, a title could use up all attempts and one that comes due later would never be tried. It happens at most once for each title that comes due, and not without a waiting time. The limit of five and the cooldown are unchanged.
- **When the last attempt was sent.** `last_remediation_attempt` is also written when a result comes and when a person clicks "remediate now". For such a row the pass takes the time of the last command of this policy on the device. No new column.
- **The 24 hours.** They stay only for a device whose uninstall was reported as lost: what was lost there is not sent by itself, so only a title that came due in the last 24 hours starts the counter again.
- **The locks.** The policy route, both tools, the assistant's delete, Approve, Deny and Clear in the inventory, "stop removing" and the generator of managed policies lock the policy row `FOR NO KEY UPDATE`. They wait for status rows, and who holds such a row may write an audit that refers to the policy. "Keep removing" stays at `FOR UPDATE`: this lock is what keeps a pass from writing over its restart of a device that was given up. It does wait for status rows when it goes on to a removal. So a pass and "remediate now", which refer to the policy after they locked rows, take the policy `FOR KEY SHARE` first, and "keep removing" waits for them there. The remediation job takes its policy `FOR SHARE` first, then the device, then the status row. Who writes many status rows of one policy locks them in id order first, also both deletes, "remediate now" and the generator.
- **`orgMerge.ts` is not in the plan's list.** The job now holds its policy before the device. An organization merge took the two the other way round, so it takes the policies first now, and before them the lock of the losing default lists.
- `managedPolicyGenerator.ts` and `softwareComplianceRowLock.ts` are not in the plan's list; round 3 names them.
- `commandClaimEligibility.ts`: one more member in the type `PolicyRemovals`. The cancel code is unchanged.
- The scan and the three saves both mark a policy that is switched off; the saves also when it is switched on again. A mark that fails in the scan is logged and reported, and the scan goes on. The mark comes after the cancel of the queued uninstalls, so that commands are locked before status rows.
- `softwarePolicyUninstallCancel.ts`: when the save switches the policy off, the cancel locks all status rows of the policy in its one statement. What it cancels is unchanged.
- The cancel does not use the `vendor` of the command. The check at delivery judges the vendor already, and commands from before wave A4 have none.
- `softwarePolicyRemovalArming.ts` and the cancel file are not in the plan's list for this wave; the brief allows both.
- A title that updated itself, or was gone and came back, counts as a new finding in the pass. The check at delivery does the same, also before a pass has run, so its queued uninstall waits again.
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

- Fixed: a save that switches a policy off and a running job could stop each other (the test was written after the change and seen red with the lock of before).
- Fixed: a title that waits could stay without an attempt after another title used them all up.
- Fixed: a mark that fails in the scan no longer stops the scan.
- Fixed: the first version set the counter back in more cases than its comment said; the rule above replaces it.
- An uninstall that is queued already did not wait again: changed in round 2.

## Checks

| Check | Result |
|---|---|
| API: software policy, inventory, keep removing, both assistant tools, workers, delivery, organization merge, security agents, configuration policy, `autoMigrate`, `migrationRlsScope` | 176 of 176 files ran, 4324 passed |
| `cd apps/api && npx vitest run contract` | 293 of 293 files ran, 9669 passed, 3 skipped |
| Integration: `software*`, every organization merge suite, `securityAgent*`, `aiToolsPolicyWritesScope`, `aiToolsDeviceSoftwareScope`, `reviewedGroupSoftwarePolicy` | 93 of 93 files ran, 1031 passed |
| Again after the last commit (the locks of "remediate now" and the pass): `softwareKeepRemovingRestart`, `softwareRemovalWait`, `softwareRemediationOrgMerge`, `securityAgentsPartnerRls` | 4 of 4 files ran, 87 passed |
| Again after the last commit: the unit tests of the changed files and of removals and the compliance worker | 30 of 30 files ran, 735 passed |
| Integration: the export and cascade suites | passed in round 2; not run again, no table or column changed since |
| `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| `pnpm db:check-drift` | no findings in round 1; rounds 2 and 3 change no schema |
| API typecheck: `tsc --build` of the source half, then of the test half | source half: no errors, also after the last commit. The test half (run before the last commit) runs out of memory as one program. Its files checked in five batches: no errors, after 7 files that need type declarations from another batch were checked together with those |
| `pnpm pre-pr` (before the last commit) | 60 passed, 1 failed: the API typecheck, whose test half ran out of memory (line above) |

Seen red, before the change (round 1; rounds 2 and 3 are at the end):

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

- The whole API and web unit suites and the other integration suites: left to CI, which has not run on this branch.
- The test half of the API typecheck in one run, and at all after the last commit: CI does that.
- Nothing was looked at in a browser, and no real agent uninstalled anything.

## What a person should look at in a browser

Nothing new is visible. On a local stack with one device:

1. Create a blocklist with enforcement and automatic uninstall on and a grace period of 24 hours. Add a title that the device has. Check the policy: the device shows a violation and no uninstall.
2. In the database, move `detectedAt` and `rule.since` in the row's `violations`, `in_force_since`, and `since` of the rule in the policy 25 hours back. Add a second title of the device to the list and check the policy again. Only the first title is uninstalled.
3. Switch the policy off and on, and check it. `out_of_force_at` is set after the first save and empty after the check, and `in_force_since` is new.

## Decisions for the owner

- An update of a title starts its wait again, in the pass and at delivery, there also when no pass has seen the update yet. A title that updates itself more often than its waiting time is not removed automatically. Taken: the same answer in both places.
- The attempt counter (see "Deviations"). Taken: a title that comes due after the last attempt was sent starts it again. On the first pass with this code, a device that was given up earlier can therefore start again for a title that came due since and was never tried. The other choice is a counter for each title, which needs a new column or table.
- A save that ends the wait of a newer denial beside an older rule now asks for `devices.execute` and MFA. Titles that a pass has found already keep their wait through `waitsSince`; the question is for those not found yet. Taken: ask, as the brief wants it "in every case".

## Release note

Breeze now counts the waiting time before an automatic uninstall for each application on its own.

## Pull request text

Title: `feat(software): each title waits for itself before an automatic uninstall`

```markdown
## Summary

A software policy can wait some hours before it uninstalls a title by itself. This wave counts that waiting time for each title.

- **When the wait starts.** At the latest of: the denial, the finding on the device, and the moment the policy came into force on the device. A time that is not known is not counted. A damaged time counts as now.
- **Only what is due.** A device with one due and one waiting title is queued for the due one. The job reads the policy, the finding and the times again before it removes anything, under a lock that it holds until its commands are written. A title that waits uses up no attempt.
- **At delivery.** An uninstall that waited for an offline device is judged on the waiting time of that moment, for the version that is installed then. If the title has to wait again, the command is cancelled with a text that says why, and the next pass decides.
- **In force.** `software_compliance_status` has two new columns, `in_force_since` and `out_of_force_at`. A full compliance pass marks the devices that the policy no longer decides. Switching a policy off marks all its devices. When the policy comes back, the wait starts again.
- **Never shorter.** A denial that is taken away and given again waits its full time, also through Clear and Deny in the inventory. Taking a newer denial away does not shorten the wait it started.
- **What a save asks for.** A save that takes away a denial whose titles still wait needs `devices.execute` and MFA when another rule of the policy removes them sooner. A shorter waiting time needs both, as before.
- **The attempt counter** starts again when a title comes due after the last attempt was sent, so each title has its attempts.
- **Switching a policy off** waits for uninstall jobs that are running, and they finish meanwhile. An organization merge takes the software policies before the devices, in the order of those jobs.
- **One lock order.** Deleting a policy, "remediate now" and the generated security agent policies lock the status rows of a policy in the order in which a pass does. A pass and "remediate now" take the policy before its rows, so "keep removing" with a removal waits for them and does not stop them.

Orders by a person do not wait, and the install side is unchanged.

### Known limits

- The attempt counter belongs to the device. When a new title comes due, the earlier titles are tried again too, at most five times.
- A title that comes due between a pass and its job shares the attempts that were left.
- A device whose uninstall was reported as lost does not start again by itself for a title that came due more than 24 hours before the next pass. "Remediate now" starts it.

## Linked Issues

Closes #15435

Refs #15430

## Merge Danger

**Door:** two-way. The migration adds two nullable columns and writes no row.

**Blast radius:** automatic uninstalls by software policies, also at delivery; saving software policies; Approve, Deny and Clear in the inventory; deleting a policy and "remediate now"; generated security agent policies; the lock order of an organization merge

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
| API: software policy, inventory, keep removing, both assistant tools, workers, delivery, organization merge, security agents, configuration policy, `autoMigrate`, `migrationRlsScope` | 176 of 176 files ran, 4324 passed |
| `cd apps/api && npx vitest run contract` | 293 of 293 files ran, 9669 passed, 3 skipped |
| Integration: `software*`, every organization merge suite, `securityAgent*`, `aiToolsPolicyWritesScope`, `aiToolsDeviceSoftwareScope`, `reviewedGroupSoftwarePolicy` | 93 of 93 files ran, 1031 passed |
| Again after the last commit (the locks of "remediate now" and the pass): `softwareKeepRemovingRestart`, `softwareRemovalWait`, `softwareRemediationOrgMerge`, `securityAgentsPartnerRls` | 4 of 4 files ran, 87 passed |
| Again after the last commit: the unit tests of the changed files and of removals and the compliance worker | 30 of 30 files ran, 735 passed |
| Integration: the export and cascade suites | passed in round 2; not run again, no table or column changed since |
| `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| `pnpm db:check-drift` | no findings in round 1; rounds 2 and 3 change no schema |
| API typecheck: `tsc --build` of the source half, then of the test half | source half: no errors, also after the last commit. The test half (run before the last commit) runs out of memory as one program. Its files checked in five batches: no errors, after 7 files that need type declarations from another batch were checked together with those |
| `pnpm pre-pr` (before the last commit) | 60 passed, 1 failed: the API typecheck, whose test half ran out of memory (line above) |

The tests of new behaviour were seen red, except the unit tests of the attempt counter that were added after the review. Cases that expect "needs neither" or "as before" are guards.

Export and cascade registration: none needed. The table has no `org_id` and is in the device lists already; the suites above confirm it.

### Not verified

- The whole API and web unit suites and the other integration suites: left to CI, which has not run on this branch.
- The test half of the API typecheck in one run, and at all after the last commit: CI does that.
- Nothing was looked at in a browser, and no real agent uninstalled anything.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mikj7vRHA3y32UYu86
```

## Round 2

Every point holds in the code and is changed. The database tests are in `softwareRemovalWait.integration.test.ts` unless another file is named.

| Point | What changed | Seen red first |
|---|---|---|
| 1. The wait at delivery | `softwareUninstallRevalidation.ts` asks for the wait of now with the stored finding of the same copy. It cancels with the code of before and a text about the waiting time. Without a stored finding, and for a person's order, as before | 5 tests: the uninstall was delivered |
| 2. The job's locks | Policy `FOR SHARE`, device, status row `FOR UPDATE`, all until the commands are written | 3 tests with two real transactions |
| 3. `since` in the inventory | One call where the lists are written, for an update and for a new list. The other writers were looked at: the route, both tools and "keep removing" pass through it or keep the stored start; generated policies have automatic uninstall off | 2 tests |
| 4. The mark at switch-off | Each row gets the time of the save. The scan still marks only rows without a mark. A switch-on marks too, so a mark that failed or was cleared in between does no harm | 4 tests |
| 5. The locks on the policy | `FOR NO KEY UPDATE` in the assistant's delete, the inventory lists and "stop removing"; "keep removing" stays (see "Deviations"). The comment in `settlePolicyForce` says which | 4 tests: a deadlock, or the write failed |
| 6. Missing tests | Seven titles whose denials change together between two passes; a mark that fails in the scan, then switching on; both tools when a save takes a newer denial away beside an older one, next to the case of a shorter waiting time that was there | only the failed mark (counted under 4); the others are guards |

"Not to change" is left as it was.

Review run: in-session reviewer subagent. It read the first commit of this round and found no title that is removed sooner. Findings:

- Fixed: the new order of the job and an organization merge could stop each other. `softwareRemediationOrgMerge.integration.test.ts` showed the deadlock first.
- Fixed: comments that named only the pass and the job.
- Not changed: `managedPolicyGenerator.ts` locks its policy `FOR UPDATE` and then waits for status rows, so it and a pass can stop each other. It was so before, and the file is not in this wave.
- Not changed: when the account of the person who ordered a removal is deleted before the job runs, the command carries no person and is judged like an automatic one. It waits, and nothing is removed sooner.

These fixes were not reviewed a second time.

The test in which jobs, passes, a cancel and a switch-off run at the same time passed before the change too. It is a guard and depends on timing.

Eight tests of the inventory lists expected a rule without `since`. They expect it now.

The assistant tool `manage_software_policies` has no delete, so point 5 concerns `manage_software_policy` alone.

## Round 3

Every point holds in the code and is changed. Where this section and "Round 2" differ, this one is right. The database tests are in `softwareRemovalWait.integration.test.ts` unless another file is named.

| Point | What changed | Seen red first |
|---|---|---|
| 1. A title without any attempt | The pass compares with the time the last command was sent, read from the commands of this policy and device. The 24 hours stay only for a device whose uninstall was reported as lost, so that what was lost is not sent by itself | 3 tests: a pass before the result, none, and a result that comes days later. Each then counts five attempts and no more |
| 2. No stored finding at delivery | `mustWait` judges the copy and version installed now, with what the stored findings know, through the function that the pass uses. None stored: the command waits again. A waiting time of 0 and a person's order as before | 3 tests; two go on through pass, wait, job and delivery with one cancel only. The test "is delivered as before" is changed |
| 3. The generator | `FOR NO KEY UPDATE`, and `dropCachedViolations` locks the rows in id order first | `securityAgentsPartnerRls.integration.test.ts`, two real transactions: a deadlock for the lock on the policy and, with that changed, another for the order of the rows |
| 4. Rows without an order | The delete of a policy, also the assistant's, and "remediate now" lock the rows by id in one statement first. The sentence in `settlePolicyForce` names who does and who does not | 3 tests: the write failed; the message of the assistant's delete names the deadlock. The delete with a queued uninstall passed before and is a guard |
| Merge and the default lists | It can happen: the fence lets no new writer in, but the wait after it is a time and not a lock. The merge takes `takeDefaultListsLock` of the losing organization first | `softwareRemediationOrgMerge.integration.test.ts`: a deadlock. The test imitates the writer's locks |

"Not to change" is left as it was.

Review run: in-session reviewer subagent. It read the first commit of this round and found no title that is removed sooner. Findings:

- Fixed: the result of a person's removal that names the policy, and a click on "remediate now" whose job was lost or came too late, counted as an attempt. A title that had come due just before could again stay without one. 3 tests, seen red.
- Fixed: the sentence in `settlePolicyForce` left out the reaper of stale commands.
- Not changed: that reaper settles one row for each command, in the order of the commands, so it and a pass can stop each other. It was so before, and the file is not in this wave.
- Not changed, only suspected: the reset of a device after a reinstall deletes its rows of several policies without an order, beside a scan that marks rows of several inactive policies.

These fixes were not reviewed a second time.

Two unit tests of the counter are guards: attempts that left no command still end after five, and a lost uninstall is not sent again. The one for a newer title on such a device fails without the change.

If a title comes due in the short time in which a job starts, the counter can start again once more for it. That gives at most five more attempts and no earlier removal.

## Round 4

Its question is answered by "Round 5". `FOR UPDATE` stays, neither of the two ways below is taken, and the test below is not used: its holder breaks the rule of round 5 on purpose.

**Stopped, as the order says: something needs the stronger lock. No code is changed; the branch is still at `935553bd92`.**

**The point holds.** The new test (below) ends in "deadlock detected" on this branch. With `FOR NO KEY UPDATE` at both places in `softwareKeepRemoving.ts` it passes.

**What needs `FOR UPDATE`.** `restartGivenUpDevices`, against a compliance pass. The pass writes its audits first (`FOR KEY SHARE` on the policy) and its rows after them. `FOR UPDATE` makes "keep removing" wait for such a pass and then restart what it wrote. `FOR NO KEY UPDATE` does not wait: "keep removing" restarts the devices, and the pass then writes its older decision over them.

Measured with the real pass, held just before it writes its rows, and the real "keep removing" route. Two devices, one at `gave_up` and one at `failed` with five attempts:

| Lock | "Keep removing" waits | Devices restarted | After the pass | After the next pass |
|---|---|---|---|---|
| `FOR UPDATE` (now) | yes | 2 | both `none`, 0 attempts | both queued |
| `FOR NO KEY UPDATE` | no | 1 | `gave_up` 0 and `gave_up` 5 | one queued, the other still `gave_up` 5 |

So the newly chosen title is not removed on the second device. The next pass did not start it again.

**The existing tests.** With the change, 3 tests of `softwareKeepRemovingRestart.integration.test.ts` fail. "A compliance pass that has audited and then writes its rows" guards the wait above. The other two only use `FOR KEY SHARE` to see that the policy is locked, and would need another probe.

**Ways on (a choice for the owner; none is tried):**

1. Recommended: the weaker lock, and the pass takes the policy `FOR SHARE` just before its first row (`settlePolicyForce`), reads `approval_generation` again there, and writes nothing when it has changed. "Keep removing" then waits for the pass as today. A save would wait for the rest of such a pass too. The order against the delete of a policy must be checked first.
2. Leave it. The deadlock needs a removal with "keep removing" beside a writer that holds a row of the same device. Postgres ends one of the two with an error.

**What ran.** `softwareKeepRemovingRestart` with the new test and the measurement: 10 of 11 passed with the lock of today (the new test failed), 8 of 11 with the weaker one (the three above failed). The other suites, ESLint and the typecheck were not run again, because no code is changed.

**Not done.** The comments and the sentence in `settlePolicyForce` belong to the change and are as they were. That sentence is still too wide: it is true of `restartGivenUpDevices` only. The pull request text has the three "Known limits".

The new test, for the describe "Keep removing against the workers that write the same rows". It is not on the branch, because it fails there:

```ts
  it('Remove from devices with keep removing waits for a row whose holder then writes its audit: no deadlock', async () => {
    const f = await seed();
    const d = await f.device('failed', 3);
    // The row names the title that is removed, so the removal resets its counter and waits for it.
    await getTestDb().update(softwareComplianceStatus)
      .set({ violations: [{ type: 'unauthorized', software: { name: 'Fresh', version: '1.0' } }] as never })
      .where(eq(softwareComplianceStatus.id, d.rowId));
    let removed: Promise<SoftwareRemovalRunResult> | undefined;
    const holder = asSystem(async () => {
      await db.update(softwareComplianceStatus).set({ lastChecked: new Date() }).where(eq(softwareComplianceStatus.id, d.rowId));
      removed = f.post<SoftwareRemovalRunResult>('/remove', { name: 'Fresh', vendor: 'Example', deviceIds: [d.deviceId], keepRemoving: true });
      removed.catch(() => {});
      await waitsForLock('%software_compliance_status%');
      await recordSoftwarePolicyAudit({ orgId: f.orgId, policyId: f.policyId, deviceId: d.deviceId, action: 'remediation_requested', actor: 'user' });
    });
    const [held] = await Promise.allSettled([holder]);
    await removed;
    expect(held.status, String((held as PromiseRejectedResult).reason?.cause)).toBe('fulfilled');
    expect(await f.state(d.rowId)).toEqual(['failed', 0]);
  });
```

## Round 5

The rule holds and turns no other order round. **Who locks status rows of a policy and later writes something that refers to the policy takes `FOR KEY SHARE` on the policy first.**

| Point | What changed | Seen red first |
|---|---|---|
| 1. "Remediate now" | Takes the policy after the checks and before the jobs are queued. A policy that is gone by then: 404, and nothing is queued | A third transaction holds the row, "remediate now" waits, then a removal with "keep removing" on the same device: "deadlock detected". The policy deleted meanwhile: 503 instead of 404 |
| 2. `settlePolicyForce` | The same as its first statement. A policy that is gone: goes on as before | The same with the real pass: "deadlock detected". That pass finds no violation, so it has written no audit; it then writes the row of a device it sees for the first time, which refers to the policy |
| 4. Comments | `settlePolicyForce` and both locks and `restartGivenUpDevices` in `softwareKeepRemoving.ts` | |

The 3 tests are in `softwareKeepRemovingRestart.integration.test.ts`, with the real routes and the real pass. The 9 tests that were there are unchanged and pass. Five unit tests of the route got the new read in their mock.

**3. The other callers.** None breaks the rule, so none is changed.

| Caller | Policy |
|---|---|
| Saves by the route and both tools, the delete by the route and the assistant (`markPolicyOutOfForce`, `lockComplianceRowsOfPolicy`, the cancel in `softwarePolicyUninstallCancel.ts`) | held `FOR NO KEY UPDATE` before the rows |
| Clear and Approve in the inventory, "stop removing" (the same cancel) | held `FOR NO KEY UPDATE` before the rows |
| The generator, `dropCachedViolations` | held `FOR NO KEY UPDATE` before the rows |
| A removal with "keep removing" (`settleAutomaticAttempts`) | held `FOR UPDATE` before the rows; its later audits name this policy only |
| A removal without it | not held; refers to no policy afterwards |
| The scan, `markInactivePoliciesOutOfForce` | not held; refers to no policy afterwards |

**Other orders that were looked at.** `FOR KEY SHARE` stops only `FOR UPDATE` and a real delete of the policy row. The delete of a policy only switches it off, so it is not stopped. The erasure of an organization commits each step by itself, so it does not hold status rows while it waits for a policy.

**Not in this wave, not changed, read in the code and not tested:**

- The handler of results (`handleSoftwareRemediationCommandResult`, `routes/agents/helpers.ts`) writes the status row and then an audit that refers to the policy, without the policy first. It and a removal with "keep removing" on the same device can still stop each other.
- The install job (`admitRemediateDeviceInstall`, `jobs/softwareRemediationWorker.ts`) locks the device, may write the status row, and then writes such an audit. It is no caller of the functions above. A removal with "keep removing" holds the policy and then locks its devices, so the same can happen there.

**What ran, on `1de3f91378`.** The four integration suites: 4 of 4 files ran, 87 passed. The unit tests: 30 of 30 files ran, 735 passed. ESLint on the changed files: no findings. The source half of the API typecheck: no errors. Not run again: the test half of the typecheck, `pnpm pre-pr`, the contract tests and the other suites.
