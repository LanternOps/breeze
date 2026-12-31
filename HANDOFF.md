# Wave A8 (#15438): who would lose devices, and what does Breeze manage

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15438`, head `679211659d`, from `e13142ef4d`.
Compare with `e13142ef4d`: 15 files changed, 1643 insertions(+), 85 deletions(-).

## Contract, read first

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

- **What a default list would take over.** `readListTakeover` answers, before a write, which software policies would lose devices to the default blocklist, how many devices the list gains, whether that also holds for devices that are not there yet, and which rules would start to remove software. It also gives a confirm code for exactly this state. The winners come from the resolver that the workers use. It only reads, and nothing calls it yet.
- **Managed software stays.** A policy generated from a Security agents setting installs its software. Remediate and the automatic uninstall now leave that software alone on the devices where the setting is in force, as "Remove" does. An automatic uninstall is judged again at delivery. The finding stays, and the result says that Breeze manages the title.
- **Preview.** The remediation preview has a new field `managedByBreeze` with those titles per device. They are in no count, and their devices take no place among the 500.

`managedTitlesInOrg` gives the same answer per title, for a later wave.

Outside the plan's list of files: entries in four contract tests that list each reader of rules, groups and devices.

### Known limits

- A device whose only findings are managed titles is still queued on each compliance pass. The job then removes nothing and counts no attempt.
- An uninstall that a person asked for is judged for managed software when it is queued, not again at delivery.
- The page does not show `managedByBreeze` yet.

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
| `npx vitest run src/services/software src/routes/software src/jobs/software src/services/deviceActionCommand contract` | 384 of 384 files, 12270 passed, 3 skipped |
| Integration, on the final code: 9 suites, `softwareListTakeover` and `softwareManagedTitles` among them (both new) | 9 of 9 files, 205 passed |
| Integration, before the last fixes: 15 more suites on Security agents, default lists and policy edits | 15 of 15 files, 261 passed |
| API typecheck | source half: no errors. The whole test half ran out of memory; 15 test files of the changed modules, checked on their own: no errors |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck (line above) |

Each case of the takeover table makes the change and asks the resolver again. `readListTakeover` needs 28 statements for 10 devices and 28 for 300. The tests of new behaviour were seen red, except the unit tests of `leaveOutManagedTitles`.

### Not verified

- The whole API unit suite, the web suites and the other integration suites: left to CI.
- The whole test half of the API typecheck.
- Nothing was looked at in a browser, and no real agent uninstalled anything.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGdxVNEkNMWTKrrfBp
````
