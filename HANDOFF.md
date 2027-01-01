# Wave A8 (#15438): who would lose devices, and what does Breeze manage

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15438`, head `679211659d`, from `e13142ef4d`.
Compare with `e13142ef4d`: 15 files changed, 1643 insertions(+), 85 deletions(-).

## Contract, read first

**Points 1 and 3 are done since; see "Round 2" at the end.**

No fixed name was changed. Three points need a decision or a follow-up in files that are not on this wave's list:

1. **The compliance pass still counts a managed finding as something to remove** (`jobs/softwareComplianceWorker.ts`, `armedUnauthorized`). A device whose only findings are managed titles is queued again on every pass, and each time gets a `remediation_scheduled` audit row. The job then queues no uninstall, counts no attempt and sets the attempt counter back to 0. Needed: ask `managedSoftwareOnDevices` once per batch and take managed titles out of `armedUnauthorized`, keeping the findings. **I recommend this before the release.** A false "gave up" remains possible if the counter reaches its limit before such a job runs.
2. **An uninstall that a person asked for is not judged for managed software at delivery.** Spec §4.7 asks for it. Remediate and "Remove" ask when the uninstall is queued, but rows with a requester never reach `softwareUninstallRevalidation.ts`: `revalidateSoftwareUninstall` in `deviceActionCommandRevalidation.ts` sends them to the requester check alone, and an existing test says so on purpose. Only the automatic uninstall is judged at both moments.
3. **Remediate without a list** (the POST with neither `targets` nor `deviceIds`, `routes/softwarePolicies.ts`) still picks its 500 devices with managed-only ones among them. The job leaves their titles alone, but they take places.

**The field of the preview.** The plan names none. It is `managedByBreeze: Array<{ deviceId; titles }>`, the same shape as `targets`. Its titles are in no count and not in `targets`. It lists at most 500 devices.

New exports: `readListTakeover`, `ListTakeover`, `ListTakeoverInput` (`softwareListTakeover.ts`); `managedTitlesInOrg`, `managedSoftwareOnDevices`, `findManagedDevices`, `nothingManaged`, `ManagedCheck` (`softwareManagedTitles.ts`); `leaveOutManagedTitles` (`softwarePolicyRemediationPreview.ts`).

## What the plan asked for

1. Facts: done, every named case, on real rows. No caller.
2. Code: done, every named case. SHA-256 over canonical JSON, with the existing `canonicalHash`.
3. Managed software: done in the preview, in Remediate, in the automatic uninstall and at delivery of an automatic uninstall. Not done: point 2 above. "Remove" asks the same function as before.

## The answers that the brief asks for

**Statements of `readListTakeover`:** 28 for 10 devices and 28 for 300, in the same setup (two sites, one group, three policies). The workers' resolver needs about four statements per device, so it is asked for one device of each class: devices that the same assignments reach have the same winner. The number grows with the different combinations of assignments in use, so each device-level assignment can add about four.

**The facts and the resolver.** Each case of the table makes the change with `ensureDefaultConfigPolicyLink` and asks the resolver before and after. The gained devices are the same set. For future devices, three cases add such a device afterwards, and the list decides it.

**What the code covers:** the organization, the action and its titles; each device that would change hands, with its deciding policy; the list with its rules, switches and `approvalGeneration`; the configuration policies that would name it; and the assignments, except those of other policies to a single device.

**Locks:** none added.

## Deviations

- Outside the list of files, because tests of the repository ask for it: entries in `softwareRuleReaders`, `parkedFanout`, `groupTargetJudging` and `unassignedPoolVisibility` (`*.contract.test.ts`).
- A new suite, `softwareManagedTitles.integration.test.ts`: preview, order, jobs and claim on real rows.
- The preview reads further pages until it has 500 devices with something to remove. Else devices with only managed titles would hide the others.
- A site that does not exist yet counts as a future device's place, also when every site of today has its own policy.
- A person at organization level gets no name for a partner-wide policy, as `softwarePolicyAccessCondition` has it.
- The audit entry of an order has `titlesStaying.managed`; the metric has a label `managed_title`.

## For the next waves

- **A9, after the write:** `readListTakeover` then finds nobody gained, because the list already decides. To judge again, compare the resolver's winners with `gainedDeviceIds` from before.
- **A9, `gainedDeviceIds`:** they come only with a question. A new list that takes devices from nobody gives `{ ask: false }` without them, so the start of the wait needs its own reading there.
- **A9, the number of classes:** `readListTakeover` asks the resolver once per class of devices. The number of classes grows with the assignments to single devices, about four statements each, and the function sets no limit. The caller has to bound it.
- **A9, `list`:** a switched-off list counts as bringing no rules. Refuse it before asking.
- **A9, `managedTitlesInOrg`:** keyed by `titleKeyIdentity`. A title without a vendor stands for every vendor.
- **W1, W3:** show `managedByBreeze` as "managed by Breeze". The reason on a device is in `remediationErrors`, which the page shows only for `failed` and `gave_up`; here the status is `none` or `pending`.
- When the preview is `capped`, `totalTargetDevices` is an upper bound: devices that were not read may have only managed titles.

## Review

Review run: in-session reviewer subagent. Eight findings.

Fixed: devices with only managed titles took the 500 places of the preview; its total was too high; no question for a site that is not there yet; the search for future devices tried every site; the attempt counter (in the job).

Not changed: the pass that queues again (point 1); retired devices are counted, as in `checkDefaultListPlacement`; a setting counts as in force even where its installer is not ready, as `findManagedDevices` had it.

## Checks

| Check | Result |
|---|---|
| Unit tests of software services, routes and jobs, the delivery check, and all contract tests, on the final code | 384 of 384 files, 12270 passed, 3 skipped |
| Integration, on the final code: `softwareListTakeover` and `softwareManagedTitles` (both new), `softwareUninstallClaimRecheck`, `softwareRemediationOrder`, `softwarePolicyRemediationPreview`, `softwareRemovalRuns`, `softwarePolicyAutomaticUninstall`, `executionRemainingReaders`, `executionUpgradeSnapshot` | 9 of 9 files, 205 passed |
| Integration, before the fixes of the review: Security agents, removal wait, ties, default lists, policy edits and others | 15 of 15 files, 261 passed |
| eslint on the changed files | no findings |
| API typecheck | source half: no errors. The whole test half runs out of memory; 15 test files of the changed modules, checked on their own: no errors |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck, whose test half ran out of memory |

Seen red:

- Takeover: 40 of 47 tests failed against an empty function. The other 7 expect no question.
- Managed software: 6 of 9 unit tests and all 9 tests on real rows against empty functions; 5 of the worker's tests against the old worker.
- After the review: the future site, the places in the preview and the attempt counter.
- Not seen red: the unit tests of `leaveOutManagedTitles`, written with the function.

## Refused calls

None.

## Not verified

- The whole API unit suite, the web suites and the other integration suites: left to CI, which has not run on this branch.
- The whole test half of the API typecheck.
- Nothing was looked at in a browser, and no real agent uninstalled anything.

## What a person should look at in a browser

On a local stack with one device that reports an agent which a Security agents setting installs, and one other title:

1. Assign the setting to the device's site. Create a blocklist with a wildcard that covers both titles, assign it and check it.
2. Press Remediate. The dialog names only the other title. In the network view the answer has the agent under `managedByBreeze`.
3. Confirm. Only the other title is uninstalled. The agent is still listed as a violation.
4. Take the setting off the site and check again. The dialog now names the agent.
5. With automatic removal on and the device offline, let the uninstall of the agent queue, assign the setting again, then bring the device online. The uninstall is cancelled, and its text says that Breeze manages the application.

The takeover facts have no caller, so there is nothing to see yet.

## Decisions for the owner

- Points 1 and 2 under "Contract": may A9 or a small extra wave change those two files? Taken: not changed, because the brief limits the files.
- **A resolver for many devices at once.** It would make the statements independent of the assignments too. Taken: one device per class, because the resolver may not be touched.
- **Retired devices** count in the facts and in `managedTitlesInOrg`. Taken: the same devices as `checkDefaultListPlacement`. If that changes, change them together.

## Release note

Breeze no longer removes software that a Security agents setting installs on the same device.

## Pull request text

Title: `feat(software): who would lose devices to a default list, and removals leave managed software alone`

````markdown
## Summary

Two parts of the approve-and-deny feature.

- **What a default list would take over.** `readListTakeover` answers, before a write, which software policies would lose devices to the default blocklist, how many devices the list gains, whether that also holds for devices that are not there yet, and which rules would start to remove software. It also gives a confirm code for exactly this state, including what else the default configuration policy would bring into force when its assignment to the organization is new. The winners come from the resolver that the workers use. It only reads, and nothing calls it yet.
- **Managed software stays.** A policy generated from a Security agents setting installs its software. Remediate and the automatic uninstall now leave that software alone on the devices where the setting is in force, as "Remove" does. An automatic uninstall is judged again at delivery. The finding stays, and the result says that Breeze manages the title. A setting counts on the platforms on which it installs the title.
- **Compliance pass.** It takes managed titles out before it decides the wait, the attempts, the give-up and the queue. A device with only such findings is not queued. If the settings cannot be read, the pass stores its findings and removes nothing.
- **Preview.** The remediation preview has a new field `managedByBreeze` with those titles per device. They are in no count, and devices with only such titles take no place among the 500. An order without a list of titles (`deviceIds` alone, or nothing) leaves them out in the same way.

`managedTitlesInOrg` gives the same answer per title, for a later wave.

Outside the plan's list of files: `jobs/softwareComplianceWorker.ts` (the pass), `services/securityAgents/managedRuleApplicability.ts` (its platform part is now a function of its own), the Remediate handler in `routes/softwarePolicies.ts`, and entries in four contract tests that list each reader of rules, groups and devices.

## Linked Issues

Closes #15438

Refs #15430

## Merge Danger

**Door:** two-way. No migration.

**Blast radius:** removals by software policies, and the preview of the Remediate dialog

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
| `npx vitest run src/services/software src/routes/software src/jobs/software managedRuleApplicability` | 92 of 92 files, 2636 passed |
| `npx vitest run contract` | 293 of 293 files, 9671 passed, 3 skipped |
| Integration: `softwareListTakeover` and `softwareManagedTitles` (both new), `softwareCompliance*`, and the suites on removals, lists, policy edits and Security agents | 42 of 42 files, 701 passed |
| API typecheck | source half: no errors. 19 test files of the changed modules, checked as a program of their own: no errors |
| eslint on the changed files | no findings |

Each case of the takeover table makes the change and asks the resolver again. `readListTakeover` needs 29 statements for 10 devices and 29 for 300. The tests of new behaviour were seen red, except the unit tests of `leaveOutManagedTitles` and a few guards.

### Not verified

- The whole API unit suite, the web suites and the other integration suites: left to CI.
- The whole test half of the API typecheck: it runs out of memory here. CI does that.
- Nothing was looked at in a browser, and no real agent uninstalled anything.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGdxVNEkNMWTKrrfBp
````

## Round 2

New head: `cb030c1c27`, with `origin/prep/15430-waves-together` (`b0005dbc08`) merged in without conflicts. Compare with `b0005dbc08`. The pull request text above is updated.

### The points

1. **Compliance pass: done.** `managedSoftwareOnDevices` is asked once per pass, for all its devices, and only for a policy that uninstalls by itself. Managed titles leave `armedUnauthorized` before the wait, the attempts, the give-up and the queue. A device with only managed findings is not queued, gets no `remediation_scheduled`, and leaves `gave_up` with its counter at 0. If the read fails, the pass stores the findings, queues no uninstall and changes neither the status nor the counter. The read has a savepoint, so its failure does not undo the pass. Statements: a fixed number, and the resolver's own per 500 devices.
2. **Platform: done.** The platform part of `managedRuleApplicability.ts` is now `loadManagedRulePlatforms`; the install side uses the same function. A title is managed only where registry support, the link's platform list and the row's own OS allow it. This also holds for `managedTitlesInOrg`, "Remove" and the delivery check. What cannot be judged (no catalog item, an unreadable link) stays managed.
3. **Confirm code: done.** With a new assignment to the organization, the code covers each link in effect, own and inherited: feature type, target and settings. They are read with `policyWithParentLinks`, as `assertAssignmentAllowed` does. Saving the same settings again does not change the code; another order of the actions in an automation does. `readListTakeover` now needs 29 statements for 10 devices and 29 for 300. More links add a few.
4. **Order without titles: done.** With `deviceIds` alone or with nothing, managed titles stay out of the order. With nothing, the 500 devices are chosen by the same function as in the preview, `readRemovableDevices`. When only managed titles are left, the message says so.
5. **`describeDisplaced`: done.** Any policy that is neither the organization's nor its partner's has no name. Such an entry has `partnerWide: true`, because it is not the organization's own.

### What to know

- A device that the pass no longer queues gets no new note in `remediationErrors`. The note is written when a job or an order meets a managed title. For the page, `managedByBreeze` of the preview is the reliable source.
- For a Mac, Huntress and Bitdefender need an MDM approval, so a setting without a platform list keeps no title there.
- The code covers what a link points to, not the content of that other policy (an update ring, for example).
- An order with `targets` that names a managed title is still taken; the job leaves the title and says why.
- New metric label: `managed_software_unknown`.
- Test fixtures: link rows in `managedRuleApplicability.test.ts` and the service bridge suite now carry their id, because links are found by id.

### Seen red, before the change

- Unit: 13 of 68 tests in the two changed suites: 7 for the pass, 6 for the platform.
- On a real database: 7 in `softwareManagedTitles` (two for the pass, one for the platform, four for orders) and 5 in `softwareListTakeover` (four for the code, one for the name).
- Passed from the start, as guards: a parent's link that the policy overrides and links behind an existing assignment do not change the code; what cannot be judged stays managed; a device with another title is still queued; no question for a policy that uninstalls nothing.
- The Mac test on a real database was first red for a wrong reason too: its fixture made a Windows device. It passes with a real Mac row. The unit tests of the platform were red for the right reason.

### Checks

| Check | Result |
|---|---|
| Unit: `src/services/software`, `src/routes/software`, `src/jobs/software` (all `softwareCompliance*` among them), `managedRuleApplicability` | 92 of 92 files, 2636 passed |
| `npx vitest run contract` | 293 of 293 files, 9671 passed, 3 skipped |
| Integration: all files named `softwareCompliance*`, `softwareListTakeover*`, `softwareManagedTitles*`, `softwareUninstall*`, `softwareRem*`, `softwarePolicy*`, `softwareKeep*`, `softwareApprove*`, `softwareInventoryDefault*`, `securityAgent*`, `executionRemaining*`, `executionUpgrade*`, `reviewedGroupSoftware*` | 42 of 42 files, 701 passed |
| API typecheck, source half | no errors |
| Typecheck of the changed test files and three that read the changed modules, as a program of their own | 19 of 19 files, no errors |
| eslint on the changed files | no findings |

### Did not run

- `pnpm pre-pr`, the whole API unit suite, the web suites, the other integration suites and the whole test half of the typecheck. CI has not run on this branch.
- No second reviewer: the in-session review was round 1. I read the new diff myself.
- No browser and no real agent.
