# Wave A6 (#15436): a Remediate order covers what the person saw

PR: none, as the brief asks. Finished text below under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15436`, head `00e9e49051` (round 2; round 1 ended at `4d95866ffa`), from wave 15435 (`1de3f91378`).
Compare with `1de3f91378`: 14 files changed, 1323 insertions(+), 32 deletions(-). The checks below are those of round 1; round 2 is at the end.

## Contract

No fixed name was changed. What other waves should know first:

- **The body limit of the route.** The plan does not list `middleware/bodyLimit.ts`, but an order with 20,000 titles does not fit the default limit. `POST /software-policies/:id/remediate` now takes 4.5 MiB. The preview offers at most 4 MiB of `targets`, so what it offers can always be sent back.
- **A capped preview has an empty `targets` and `targetsCapped: true`.** A cut list would read as the whole. `titleCount`, `maxTitles` and `maxTitlesPerDevice` say why.
- **More fields in the answer of the route:** `titleCount`, `droppedTitles` (confirmed titles that are no finding of that device now) and `withoutTitles` (devices that got no order because nothing was left for them).
- `scheduleSoftwareRemediation` with `trigger: 'manual'` needs `titles`, a map from device to titles. A device that is missing in the map gets an empty list, never "everything".

New exports: `remediationTitleKey`, `readRemediationTitles`, `confirmedRemediationTitles`, `remediationTitlesByDevice`, `remediationTargets`, `MAX_REMEDIATION_TITLES`, `MAX_REMEDIATION_TITLES_PER_DEVICE`, `MAX_REMEDIATION_TARGETS_BYTES` (`softwarePolicyRemediationPreview.ts`); `RemediationOrder` (`softwareRemediationWorker.ts`); `SoftwareRemediationTitle` (`db/schema/softwarePolicies.ts`).

## What the plan asked for

1. Preview: done. The summary fields are unchanged.
2. Order: done, every named case. "One device outside the sites refuses all" is in the site scope block of `softwarePolicies.test.ts`, not in `.siteScope.test.ts`.
3. Worker: done, every named case.
4. Straight after an Approve: done, on a real database.

"Done when the preview, the stored order and the commands name the same titles": one test follows the three on a real database.

## The answers that the brief asks for

**The key.** Name, vendor and version together (`remediationTitleKey`). The name is folded as the rules compare names. Vendor and version are compared in lower case. Outer white space does not count, and a missing vendor or version equals an empty one. The same key is used for the finding, the request, the order and the inventory.

**Only the version changed between the order and the run.** The title stays. The result of the device says "another version or publisher of it is on the device now than the one that was confirmed. Start the removal again to include it." The audit entry counts it under `titlesStaying.changed` and names it. The same holds for a changed vendor.

**What the worker removes.** It uses the order once, as before. Then it asks whether the policy still decides the device. If not, the order ends, removes nothing and is not turned into an automatic job. If it does, the inventory of now is judged by the rules of now, and only titles on the order go. The stored findings are not used for this: after an Approve they are old until the next pass, and a failed pass stores none.

**Denied again.** A denial that is newer than the order does not count for it. A title that was approved and denied again therefore stays, on a blocklist and on an allowlist, also a strict one. An older denial that covers the title as well still counts.

| Case of the brief | Answer |
|---|---|
| Two orders for one device with different titles | each removes its own titles, in either order of the jobs |
| The same title in two orders | one uninstall |
| Empty list for one device | nothing is removed; the route makes no order for that device |
| Order from before the migration (no list) | works as before |
| Approved, then denied again before the job | stays; a new order removes it |
| Moved to a site where the policy still decides | the order runs |
| Moved to a site or an organization where it does not | the order ends, nothing is removed, also after a move back |
| Caps: 500 devices, 1,000 titles per device, 20,000 titles | accepted at the limit, 400 one above |
| Other case or outer white space | the same title |
| Two workers with the same order | one uses it, one command |

**Locks.** The order of A5 stays: the policy, then the rows. The findings are read after the policy is locked. The worker takes no new lock.

**Size of the preview.** 500 devices with 40 titles each, which is the cap of 20,000 titles, give 1,733,744 bytes, about 87 bytes for each title. One title more gives an empty `targets` with `targetsCapped: true`.

**The page of today** sends `deviceIds` alone. The order then holds the findings that are stored at that moment. When a device has nothing left, the page shows its existing "partial" or "nothing queued" message.

**The assistant's tool** `remediate_software_violation` uses the same function without `trigger: 'manual'`. It stores no order. It starts an automatic job, which removes only armed titles whose wait is over. Its card says "Remediate a software violation" and names no title, so it promises no more than that. Nothing was changed there.

## Deviations

- `middleware/bodyLimit.ts` and its test, see "Contract".
- With `deviceIds` alone the caps on titles do not apply. The page of today cannot choose fewer titles, and has to keep working.
- With `targets`, one device that cannot be reached refuses the whole order (403).
- "Remediate now" marks a device as `pending` only while its order is still open. A job that ended first keeps its result. Without this, an order that removed nothing could show as waiting.
- The time of an order comes from the API's clock, because the start of a denial does too.
- Two new audit reasons under the action `remediation_order_ended` (`policy_not_deciding`, `nothing_to_remove`), and two metric labels (`policy_not_deciding`, `order_nothing_to_remove`).

## For the next waves

- **W1:** send `targets` as the preview gave it, with `deviceIds` beside it for an old server. Handle `targetsCapped`: the page can then send only `deviceIds`, so the dialog should say that everything found at that moment is removed, or ask for fewer devices. `droppedTitles` and `withoutTitles` are for the result message.
- **W3:** the texts for titles that stay are in `remediationErrors`. The page shows that field only for `failed` and `gave_up`. An order that removed nothing has the status `none`, so its reason is not visible yet. The next result of the device clears the field; the audit entry keeps the numbers and the first 20 names.
- **A8:** the worker's place for more questions is `judgeRemediationOrder`; the preview's is `remediationTargets`.
- The preview still lists a title that was approved a moment ago, until the next pass. The worker leaves it and says so.
- **Docs:** the page about software policies in `apps/docs` does not describe `targets` and the new answer fields.

## Review

Review run: in-session reviewer subagent. Seven findings.

Fixed:

1. An order was used up as "completed" when the last pass had stored no findings.
2. The mark "pending" could overwrite the result of a job that ended first.
3. On a strict allowlist, a title approved and then denied again was still removed.
4. The audit entry had only numbers; it names the first 20 titles that stay now. The page is for W3.
5. The time of the order and the start of a denial came from two clocks.
6. Two tests in the new integration suite proved less than they said.

Not changed: the uninstall command itself, see "Decisions for the owner", and the docs page.

## Checks

| Check | Result |
|---|---|
| API unit tests: software policy routes and services, all `jobs/software*`, uninstall services, the compliance tools of the assistant, export policy, body limit, `migrationRlsScope`, `autoMigrate` | 88 of 88 files, 1771 passed |
| `cd apps/api && npx vitest run contract` | 293 of 293 files, 9669 passed, 3 skipped |
| Integration, on the final code: `softwareRemediationOrder` (new), `softwarePolicyRemediationPreview`, `softwareRemediationRequestsRls`, `softwareRemovalWait`, `softwareRemediationOrgMerge`, `softwareKeepRemovingRestart`, `softwareUninstallLostJob` | 7 of 7 files, 122 passed |
| Integration, on the final code: 15 more suites that use this path (policy writes, lists, edits, automatic uninstall, removals, claim checks, `openWorkOrgChange`, `softwareComplianceStatusRls` and others) | 15 of 15 files, 236 passed |
| Integration, before the fixes of the review (no table or column changed since): `tenant-export-policy`, `tenantExportErasureRoundtrip`, every `tenantCascade*`, install boundary, upgrade snapshot, with the 7 suites above | 23 files, 269 passed, 2 failed; both failures were in test fixtures, and both files passed in the later runs |
| `vitest.config.rls-coverage.ts` | 1 of 1 file, 117 passed |
| `pnpm db:check-drift`, `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| API typecheck | source half: no errors. The test half runs out of memory as one program. The 159 test files that name a changed module were checked as a program of their own: no errors |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck, whose test half ran out of memory (line above) |

Seen red, before the change:

- Unit tests of the route, the worker and the preview: the new cases failed because the worker removed every finding and the route knew no `targets`.
- After the review: 4 unit tests (strict allowlist, no stored findings twice, the time of the order) and 1 on a real database (the result that came first).
- With the list of the order taken out of the worker: 11 of the 23 tests in the two integration suites failed, `with stored findings from before the approval, the approved title stays` among them. The others are guards.
- Not seen red: the test of the body limit, and the row security test, which confirms rules that exist.

One failure that is not from this wave: in the first run, `softwareRemovalWait` › `"remediate now"` failed in its fixture, before the route was called (`helpers/complianceRowOrder.ts` did not get the rows into the order it wants). It passed in each of the 4 runs after that.

## Refused calls

None.

## Not verified

- The whole API unit suite, the web suites and the other integration suites: left to CI, which has not run on this branch.
- The test half of the API typecheck as one program: it runs out of memory here. CI does that.
- Nothing was looked at in a browser, and no real agent uninstalled anything.
- The assistant's approval card was read in the code, not opened.

## What a person should look at in a browser

On a local stack with one device that reports two titles, for example A and B:

1. Create a blocklist with A and B, without automatic uninstall, assign it to the organization and check it. Press Remediate. The dialog looks as before and names both. Cancel.
2. In the browser's network view, open the answer of the preview: `targets` lists the device with A and B, each with vendor and version.
3. Press Remediate and confirm. Both are queued. In the database, `software_remediation_requests.titles` holds A and B.
4. Stop the API worker. Remediate again, take A off the list, start the worker. Only B is uninstalled, and the device's audit entry names A under `titlesStaying`.
5. Do the same and move the device to a site with another software policy. Nothing is uninstalled, and the audit entry has the reason `policy_not_deciding`.

## Decisions for the owner

- **The uninstall command is less exact than the order.** The command carries name and version. When the package manager cannot remove that version, the agent tries by name alone (`agent/internal/remote/tools/software.go`). If two versions stand side by side and only one was ordered, the other can go. Taken: not changed, because it is the agent's behaviour for every uninstall. The other choice is to leave such a title and say so.
- **A capped preview** lists nothing. Taken because a part would read as the whole. The other choice is a page that orders in several steps.
- **A title denied again after the order stays,** also when the person would have wanted both. Taken because the spec says that an order does not cover a later denial.
- **A job that is delivered twice.** Decided in round 2: the second one finds the order used and ends. It sends no command and leaves the result of the first one as it is.
- One private note for the orchestrator: `apps/api/src/jobs/softwareRemediationWorker.ts`.

## Release note

Remediate removes the applications that its dialog listed, and nothing that was found or denied afterwards.

## Pull request text

Title: `feat(software): a Remediate order covers the titles that the person saw`

```markdown
## Summary

"Remediate" on a software policy stored only which device to clean up. The job then removed whatever was found when it ran. Now the order holds the titles.

- **Preview.** The answer has a new field `targets`: every device with every title it would lose, with vendor and version. Above 20,000 titles, 1,000 for one device or 4 MiB it is empty and `targetsCapped` is true. The other fields are unchanged.
- **Order.** The route takes `targets` and stores, for each device, the confirmed titles that are findings of that device now. A device with none gets no order. With `deviceIds` alone, as the page sends today, the order holds the findings of that moment. `targets` is refused as a whole when one device cannot be reached, or when it differs from `deviceIds`.
- **Job.** It removes a title only if it is on the order, the policy still decides the device, and the policy still finds the title there. It judges the inventory and the rules of now, so a title that was approved a moment ago stays. A denial that is newer than the order does not count for it.
- **A changed version** is not the title that the person saw. It stays, and the result says so.
- **An empty list** removes nothing. An order from before the migration has no list and works as before.
- **Result.** An order that removes nothing ends with its reason in the audit log. A job that is delivered twice finds its order used and ends, without a command and without a change of the result. "Remediate now" no longer overwrites the result of a job that ended first.

`software_remediation_requests` gets a nullable column `titles`. The table is in the cascade, merge and device lists already; the column is classified in the export policy (`excludedOpen`).

Outside the plan's list of files: the route has its own body limit (4.5 MiB), because 20,000 titles do not fit the default.

### Known limits

- The page does not send `targets` yet and does not show why a title stayed. Later waves do that.
- The uninstall command names a title and its version. How exactly the package manager follows that is unchanged.

## Linked Issues

Closes #15436

Refs #15430

## Merge Danger

**Door:** two-way. The migration adds one nullable column and writes no row. After a rollback, open orders are read as orders without a list until they expire.

**Blast radius:** manual removals by software policies ("Remediate"), and the preview of its dialog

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
| API unit tests: software policy routes and services, all `jobs/software*`, uninstall services, the compliance tools of the assistant, export policy, body limit, `migrationRlsScope`, `autoMigrate` | 88 of 88 files, 1771 passed |
| `cd apps/api && npx vitest run contract` | 293 of 293 files, 9669 passed, 3 skipped |
| Integration, on the final code: `softwareRemediationOrder` (new), `softwarePolicyRemediationPreview`, `softwareRemediationRequestsRls`, `softwareRemovalWait`, `softwareRemediationOrgMerge`, `softwareKeepRemovingRestart`, `softwareUninstallLostJob` | 7 of 7 files, 122 passed |
| Integration, on the final code: 15 more suites that use this path (policy writes, lists, edits, automatic uninstall, removals, claim checks, `openWorkOrgChange`, `softwareComplianceStatusRls` and others) | 15 of 15 files, 236 passed |
| Integration, before the fixes of the review (no table or column changed since): `tenant-export-policy`, `tenantExportErasureRoundtrip`, every `tenantCascade*`, install boundary, upgrade snapshot, with the 7 suites above | 23 files, 269 passed, 2 failed; both failures were in test fixtures, and both files passed in the later runs |
| `vitest.config.rls-coverage.ts` | 1 of 1 file, 117 passed |
| `pnpm db:check-drift`, `scripts/check-migration-naming.sh`, eslint on the changed files | no findings |
| API typecheck | source half: no errors. The test half runs out of memory as one program. The 159 test files that name a changed module were checked as a program of their own: no errors |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck, whose test half ran out of memory (line above) |

After the last change (a job that is delivered twice): the unit tests of the remediation jobs (3 files, 129 passed), `softwareRemediation*` and `softwarePolicyRemediation*` with the test database (4 files, 38 passed), all contract tests (293 files, 9669 passed, 3 skipped) and the type check of the source half (no errors) ran again.

The tests of new behaviour were seen red, except the one for the body limit. With the list taken out of the job, 11 of the 23 tests in the two integration suites of this wave fail; the others are guards.

### Not verified

- The whole API unit suite, the web suites and the other integration suites: left to CI, which has not run on this branch.
- The test half of the API typecheck as one program: it runs out of memory here. CI does that.
- Nothing was looked at in a browser, and no real agent uninstalled anything.
- The assistant's approval card was read in the code, not opened.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXG4GhF5vmtRZVMNHXv
```

## Round 2

New head: `00e9e49051`, one commit on `4d95866ffa`. 4 files, 120 insertions, 6 deletions; one of them is not a test (`softwareRemediationWorker.ts`). Nothing was merged. No pull request.

**What changed**

- `consumeManualRemediationAuthorization` returns `alreadyUsed: true` when a row with this id, policy and device exists and `consumed_at` is set. It reads that after the UPDATE found no row, in the same transaction. The field is absent for every other reason, so the result has the shape it had.
- `processRemediateDevice` then returns at once: no command, no change of `software_compliance_status`, no audit entry, one line in the log, and the metric label `order_already_used`.
- An id that is missing, unknown, expired, or of another policy or device goes on as `auto`. The existing tests for that are unchanged.
- An order that is used and has expired as well counts as used.
- The text for the pull request and the paragraph about the job that is delivered twice are corrected above.

**For the waves on this branch:** `ManualAuthorizationResult` has the new optional field `alreadyUsed`. No other name or type changed.

**One limit.** The checks before the order is looked at stay first. If the device left the policy's organization between the two deliveries, the second job still writes `device_org_changed`, and sends nothing.

**Seen red**

- Unit: "a job whose order was used already returns at once", for a policy without automatic uninstall and for an armed one.
- On a real database, one after the other: without automatic uninstall the row went from `pending` to `failed`; armed, with the cooldown over, the second run sent a command for the title that was not on the order.
- On a real database, at the same time: the row went to `failed` without automatic uninstall, and to `none` with a cooldown text when armed. In the armed case the first run starts the cooldown again, so the other title is reached only one after the other.
- `consumeManualRemediationAuthorization`: two tests, on the missing `alreadyUsed`. One of them is a test of round 1, whose expected value for the second use now has the field.
- Not red, guards: the unit test for an order that is not there, and the retry after an error. In the retry test the first attempt fails inside the job, `consumed_at` is empty again, and the second attempt removes the confirmed title.

**Checks**

| Check | Result |
|---|---|
| Unit: `src/jobs/softwareRemediation*` | 3 of 3 files, 129 passed |
| Integration: `softwareRemediation*`, `softwarePolicyRemediation*` | 4 of 4 files, 38 passed |
| `npx vitest run contract` | 293 of 293 files, 9669 passed, 3 skipped |
| API type check, source half | no errors |
| The 3 changed test files, checked as a program of their own | no errors |
| eslint on the changed files | no findings |

Not run again in round 2: `pnpm pre-pr`, the other integration suites, the rest of the test half of the type check.
