# Handoff: fix/backup-recovery-clear-ends

Branch `fix/backup-recovery-clear-ends`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

| Point | State | What and where |
|---|---|---|
| V1 | fixed now | The server keeps a recovery whose code nobody typed in `created` for good, and its cancel can end it. The panel says that the code ran out and offers **Cancel recovery** with a question. `backup/UnusedRecoveryCode.tsx` (new), `backup/BareMetalRecoveryPanel.tsx` |
| V2, disk size | fixed now, for the rebuild engine | The finding holds only there. Full restore and instant boot do send the disk size, and server and agent use it, so their field stays. Memory and CPU also go away in a rebuild that creates no VM: they were not sent either. `backup/VMRestoreSpecsStep.tsx`, `backup/VMRestoreWizard.tsx` |
| V2, hint | fixed now | No page calls the restore of SQL Server or Hyper-V. The hint names the API and links to its documentation |
| V3 | fixed now | The severity colours of the product (`shared/chipTones.ts`, `SEVERITY_CHIP`) and the level in words. `backup/BackupVerificationTab.tsx` |
| V4, SLA configuration | fixed now | **Remove** in the menu of the row, with a question. `backup/RemoveSlaConfigDialog.tsx` (new), `backup/SlaConfigList.tsx`, `backup/SLADashboard.tsx` |
| V4, vault | left | The API cannot remove a vault. `DELETE /backup/vault/:id` only sets `isActive` to false (`routes/backup/vault.ts` line 267), which is what the button **Deactivate** already does. The vault stays in the list. A button "Remove" would say something untrue. No stored copy is deleted by either |
| V5, step | fixed now | "Bare-metal recover (on the running device)", in 8 languages. `bmr_recover` is queued as a command to the agent of the device and runs there; nothing boots from media |
| V5, sentence of the server | left | `routes/backup/configs.ts` is not mine. The line is below |

## What the API does (read for V1 and V4)

- Under way is every status except `checked_in`, `completed`, `failed` and `refused`. There is one per device. An unused code runs out after 15 minutes, but its recovery stays `created`, and nothing ends it.
- Cancel ends any recovery that is under way, also one that is restoring. So the panel offers it only for a recovery that is `created`, whose code was not used, that has no token and no rebuild host, belongs to no recovery plan, and whose code ran out. It reads the recovery again just before the request, and sends nothing when that changed.
- Removing an SLA configuration deletes its row and all its breach events, active and resolved. Backups, jobs, devices and groups are not touched.

## Deviations

1. A code that is still valid gets no cancel; the panel says until when it is valid. See decision 1.
2. A refused create shows the recovery that stands in the way in place of the last one. Before, the page showed the raw word `recovery_in_progress`. It names a run of a recovery plan or a rebuild host where that is what holds the device.
3. A cancelled recovery is shown as "Recovery cancelled", no longer as "Recovery failed: cancelled".
4. The wizard has its step "VM Specs" also when a rebuild asks for nothing. It then says what size the disk gets and why nothing is asked. Taking the step away would renumber the steps.
5. "High" risk is now orange, not red: red is "critical" in the product's scale, and the server gives no critical risk.
6. `docs/.../vault.mdx` promised a "Delete" in two places. Both are corrected.

## Checks

- Web tests: 297 files of 297 ran and passed, 7410 tests and 1 todo. These are all 71 test files directly in `components/backup`, all 15 in `components/dr` and every web test file that reads files from disk (215; some are in both groups).
- `npx astro check` in `apps/web`: 7023 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 70 checks passed, 1 failed: the type check of `@breeze/api` was killed for lack of memory while another one ran beside it. Run alone, the same command (`tsc --build tsconfig.tests.json`) ended without an error.
- No file under `apps/api/src` changed, so no integration tests were run. The API tests that read the documentation or belong to the recovery and SLA routes: 15 files ran, 14 passed. One test in `src/services/mcpGuidancePromptTools.test.ts` fails (the settings reference of `remote_access`). It fails in the same way on `origin/fix/shared-parts-joined-28` without this branch.
- One reviewer subagent read the difference and found no blocker. It gave 10 findings: 7 are fixed on the branch, 2 are documentation pages of others (below), 1 needs the server (below).
- Nothing was seen in a browser.

### Seen red first

- V1: 14 of 19 new tests failed, because there was no notice, no button, and the raw `recovery_in_progress`. The other 5 say where no cancel may be offered, and passed from the start.
- V2: both tests failed: three number fields in a rebuild without a VM, and the sentence about "their own tabs".
- V3: failed on the missing word.
- V4: 6 of 8 tests failed on the missing menu. The other 2 say who gets no removal, and passed from the start.
- V5: words only, no test.
- The changes after the review were made together with their tests, so those tests were not seen red.

## To look at in a browser

1. Recovery Bootstrap with a recovery that is `created` and whose `code_expires_at` is in the past: the notice, the question, and after the end the focus on the choice of the snapshot. Also at 375 px.
2. The same with a second device whose recovery is newer: choose a snapshot of the first device and create a code. The recovery in the way takes the place of the last one. Cancel it and create the code.
3. A code just made, left open for 15 minutes: the notice appears without a reload.
4. Create a code for a device whose recovery was started by a run of a recovery plan: the sentence that it belongs to that run.
5. A person with `backup:read` only, and data as in step 1: a sentence in place of the button.
6. VM restore, rebuild engine, with a bare-metal restorable Windows snapshot and a Windows host: "VM Specs" without and with a VM name. With a VM name there are two fields in a grid of three columns.
7. VM restore with a SQL Server or Hyper-V backup in the organization: the hint and its link.
8. Verification tab of a device with a high, a medium and a low risk, in light and dark mode.
9. SLA tab with a configuration of more than three devices and a group: Remove in the menu of the row, also in the cards on a phone, with the keyboard, and when it is the last configuration.

## Decisions for the owner

1. May a code that is still valid be cancelled on the panel, for somebody who lost it? **Recommendation: yes, as a next step**, together with "new code for the same recovery" (`POST /backup/bmr/recoveries/:id/reissue-code` exists; only the page of a plan's run uses it). Until then the person waits at most 15 minutes.
2. A recovery that was begun and then given up (machine switched off while it restores) also blocks the device for good. The panel offers nothing for it. **Recommendation:** show when the recovery was last heard of, and offer cancel after some hours.
3. Should a vault be removable? **Recommendation: yes**, as a real removal of a vault that is already inactive, with the text that the copies stay on the disk. It needs the server.

## Lines for files of others

`apps/api/src/routes/backup/configs.ts` line 62. No page can disable a destination; policies choose theirs on the Backup tab of a configuration policy:

```ts
  return `This destination can't be deleted because it still has ${what}. Choose another destination in the policies that use it, and keep this one for the backups it already holds.`;
```

`apps/api/src/routes/backup/configs.delete.test.ts` line 101:

```ts
    expect(body.error).toContain('Choose another destination');
```

`apps/api/src/routes/backup/schemas.ts` line 515, so that a cancel cannot end a recovery that has begun between the last read and the request:

```ts
export const bmrRecoveryCancelSchema = z
  .object({ reason: z.string().trim().min(1).max(500).optional(), onlyIfNotBegun: z.boolean().optional() })
  .default({});
```

`apps/api/src/routes/backup/bmrRecoveries.ts`, in the cancel route (the service takes the option already):

```ts
    const { reason, onlyIfNotBegun } = c.req.valid('json');
    // in the call of cancelBareMetalRecovery:
        ...(onlyIfNotBegun ? { onlyIfNotBegun } : {}),
```

Then `UnusedRecoveryCode.tsx` sends `{ onlyIfNotBegun: true }`. The panel judges by the clock of the computer whether a code ran out; a clock that runs ahead offers the cancel too early. The better end is that the server itself ends a `created` recovery when its unused code runs out, at the latest when a new one is created for the same device.

`packages/shared/src/utils/vmRestoreEligibility.ts`, the comment at the top: take out "(it is restored on the Hyper-V tab)".

`apps/api/src/data/docsIndex.json`: make it again with `npx tsx scripts/build-docs-index.ts`. Four pages of the documentation changed; no test asks for it.

Documentation, all in `apps/docs/src/content/docs/backup/`:

- `disaster-recovery.mdx` line 62:
  `| Bare-metal recover (on the running device) | Replaces the system and the data of each device with those of the backup. The Breeze agent does it on the device while it is on; no boot media and no recovery code are used. |`
- `sql-server.mdx` lines 114 to 125, "Restoring a Database": there is no Restore button and no dialog. Replace the steps by:
  `There is no page for this yet. Restore a database through the [API](/backup/api-reference/#sql-server) with POST /backup/mssql/restore. Each restore applies exactly one backup.`
- `hyperv.mdx` lines 219 to 229, "Restoring a VM": the same. Replace the steps by:
  `There is no page for this yet. Restore a VM through the [API](/backup/api-reference/#hyper-v) with POST /backup/hyperv/restore.`
  Further down, "Rename the VM in the restore dialog" becomes "Give another vmName".
- `api-reference.mdx` line 170: `Deactivate a vault. It stays in the list, and its copies stay on the disk`

## Release note

- **Bare-metal recovery:** a recovery whose code ran out unused can be cancelled on the page, so a new code can be created for the same device.
- **Restore as VM:** the rebuild engine no longer asks for values it does not use, and says what size the new disk gets.
- **Recovery readiness:** each risk shows its level in words, in its own colour.
- **Backup SLA:** an SLA configuration can be removed. Its breach events are deleted with it.
- **Disaster recovery:** the step "Bare-metal recover (boot media)" is now called "Bare-metal recover (on the running device)". What it does has not changed.

## Pull request text

fix(web): give backup recoveries, VM specs and SLA configurations a clear end

## Summary

- A bare-metal recovery whose code ran out unused blocked every new one of its device. The panel now says so and cancels it after a question. A refused create shows what stands in the way.
- The VM restore wizard asks a rebuild only for values that are sent, and says what size the new disk gets. Its hint about SQL Server and Hyper-V backups names the API, because no page restores them.
- Recovery risks use the severity colours of the product and say their level in words.
- An SLA configuration can be removed, with a question that names the devices and groups that are no longer measured.
- The step "Bare-metal recover" no longer claims to use boot media.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the backup page

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (297 web test files)
- [x] Added new tests

UI coherence: no new page. Changes the recovery panel, the VM restore wizard, the verification tab and the list of SLA configurations. Shared parts: `ObjectList` (row action), `ConfirmDialog`, `SEVERITY_CHIP`, `EntityLink`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns: none.
