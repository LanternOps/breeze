---
title: Hyper-V checkpoint-based backup, plan overview (waves W05 to W08)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
status: drafted, awaiting owner approval (Gate B); no wave is registered yet
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint-Based Backup: Plan Overview

**Goal:** a Hyper-V backup that takes a production checkpoint, uploads the now read-only parent disks and the checkpoint's own configuration straight from where they sit, deletes the checkpoint, and restores through a tree it builds at restore time. No VM-sized local copy at backup time. Spec Part 4; the spike result's conditions are binding.

**Read with:** the spec (Part 4 and its "Decisions after the spike" section), the spike result, and the wave plans below. Every wave plan repeats the contract it needs from the "Shared contract" section here; this section is the single source when they disagree.

## Waves

| Key | Title | Depends on | Model tier | Parallel with | Plan |
|---|---|---|---|---|---|
| W05a | Contract and gate: shared manifest schema and fixture, write protocol 3 and its gate, kind label, list exposure, reconcile keeps kind, retention and file-index contract tests, failure-classifier tokens | main | Opus (Tasks 1 to 4), Sonnet (Task 5) | W05b | [w05a](2026-12-04-hyperv-checkpoint-backup-w05a-contract-and-gate.md) |
| W05b | Agent backup engine, dark: probe and refusals, ProductionOnly checkpoint by VM id, upload set from the checkpoint object, in-place upload with an unchanged check, guard on the disks' volumes, journal and sweeps, manifest v1 | main (copies the W05a fixture verbatim) | Opus (Tasks 1 to 6), Sonnet (Task 7) | W05a, W07a | [w05b](2026-12-04-hyperv-checkpoint-backup-w05b-agent-backup-engine.md) |
| W06 | Agent restore and protocol 3: kind dispatch, verified tree download, re-parenting, Compare-VM/Import-VM with `-VhdSourcePath`, chain relocation and verification before staging is removed; helper advertises write protocol 3 | W05a **merged**, W05b merged | Opus (Tasks 1 to 4), Sonnet (Tasks 5, 6) | W07a, W07b | [w06](2026-12-04-hyperv-checkpoint-backup-w06-agent-restore.md) |
| W07a | API dispatch: rollout flag, policy method and crash-consistent fields (shared), resolver and worker payload, on-demand route, AI tool, restore routing by kind, assurance script, docs | W05a merged | Opus (Tasks 3 to 5), Sonnet (Tasks 1, 2, 6, 7) | W05b, W06, W07b | [w07a](2026-12-04-hyperv-checkpoint-backup-w07a-api-dispatch.md) |
| W07b | Web: backup method and crash-consistent fields on the policy BackupTab and the backup profile editor, 8 locales, flag from `/config` | W07a group A pushed (copies shared verbatim) | Sonnet | W06, W07a | [w07b](2026-12-04-hyperv-checkpoint-backup-w07b-web-policy.md) |
| W08 | Lab certification on non-nested hardware (owner and hardware gate) | W06, W07a, W07b merged | Opus (runs and write-up) | none | [w08](2026-12-04-hyperv-checkpoint-backup-w08-lab-certification.md) |

**Why this cut (and not the spike's W05 agent / W06 agent / W07 API+web):**

- **The API must ship no later than the agent.** An API that predates write protocol 3 normalises it to 0 (`backupHelperProtocols.ts:47-51`) and refuses every S3 backup from that helper, the same trap W03 hit with 2. So the normalisation and the gate move to the front (W05a) and the agent advertises 3 only in W06. W06 is blocked on W05a being merged, so no release can carry the agent bump without the server change.
- **The agent advertises 3 only once it can restore what it backs up.** W05b's engine ships dark: the API dispatches the checkpoint method only to helpers reporting 3 (W07a), and nothing reports 3 before W06. A W05b-only release changes nothing in the field.
- **The manifest contract is pinned once, on both sides.** W05a owns the Zod schema and the golden fixture under `packages/shared`; W05b mirrors it in Go and its test reads the same fixture file. Retention GC, the file index and brokered read grants all key off `files[].backupPath`; W05a's contract tests prove every ancestor in the fixture is live.
- **W07a can land before the agent work finishes.** It dispatches the checkpoint method only to protocol-3 helpers with the flag on, so it is dark until W06 ships.
- **W07 splits on the API / web seam** (repo rule). The web part only adds two fields; there is no Hyper-V restore UI in `apps/web` today (no source file references `hyperv_export` or the restore route), so restore stays REST and AI tool only.

## Release order

1. W05a merges (server reads protocol 3, refuses checkpoint payloads to helpers below 3, keeps the kind through reconcile).
2. W05b and W07a merge in any order (both dark).
3. W06 merges (helper reports 3). Agents are delivered by the server release, so the server that carries W06 always carries W05a.
4. W07b merges.
5. Rollout: `BACKUP_HYPERV_CHECKPOINT=canary` on our own tenant, then `on` after W08. Release notes state that the export method stays the default.

## Shared contract

### Manifest v1 (`backupKind: "hyperv_checkpoint"`, `checkpointSchemaVersion: 1`)

Advisor-quorum decision (2026-12-04), not reopened: an attested, versioned manifest recording a disk graph; every ancestor listed in `files[]` under the snapshot's own storage keys; no cross-snapshot reuse in these waves; the export-shaped tree is built at restore time.

- **Top level:** `id`, `backupKind`, `checkpointSchemaVersion`, `vmId` (GUID), `vmName`, `checkpointId` (GUID), `checkpointName`, `checkpointType` (`ProductionOnly` or `Standard`), `consistencyType` (`application` or `crash`, what was achieved), `originalCheckpointType` (the VM's setting before the run), `generation`, `configurationVersion`, `vtpm` (bool), `timestamp` (the moment the checkpoint was listed), `size` (sum of `files[].size`), `disks[]`, `attachments[]`, `files[]`. No `exportRoot`.
- **`disks[]`** (one per distinct virtual disk file in the checkpoint's chains): `nodeId` (`d0`, `d1`, … in capture order), `parentNodeId` (null for a base), `blobSha256` (equals the `checksum` of that disk's file), `diskFormat` (`VHDX` or `VHD`), `diskType` (`Fixed`, `Dynamic` or `Differencing`), `restorePath`, `virtualSize`.
- **`attachments[]`** (one per hard disk drive of the checkpoint): `controllerType` (`SCSI` or `IDE`), `controllerNumber`, `controllerLocation`, `configDiskPath` (the absolute path the checkpoint's configuration records), `leafNodeId`.
- **`files[]`**: `role` (`disk`, `vmcx`, `vmgs`, `vmrs`), `nodeId` (role `disk` only), `sourcePath` (equals `restorePath` for disks; `Virtual Machines/<checkpointId>.<ext>` for configuration, exact case kept), `backupPath` (`snapshots/<id>/files/<sourcePath>`), `size`, `modTime`, `checksum` (lowercase SHA-256 of the uncompressed bytes the upload read). Checksums are mandatory in v1.
- **`restorePath`**: `Virtual Hard Disks/<file name>`; when two nodes share a name case-insensitively, the later one becomes `<stem>~<n><ext>` (`n` = its node index). Every path passes `securefs.ValidateWindowsComponents`.
- **Invariants (both validators):** unique `nodeId`s; every `parentNodeId` and `leafNodeId` names a node; no cycle; every node has exactly one `files[]` entry with role `disk`, the same `nodeId`, and `checksum == blobSha256`; exactly one `vmcx`, at most one `vmgs`, at most one `vmrs`; when `consistencyType` is `crash` there is no `vmrs` entry (its memory is never uploaded); `restorePath`s unique case-insensitively; every `backupPath` equals `snapshots/<id>/files/<sourcePath>`; `size` equals the sum.
- **Golden fixture:** `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json` (W05a Task 1): a VM with one user checkpoint chain (base `APP01.vhdx` ← `APP01_<guid>.avhdx`) on SCSI 0:0 and a second base disk `data.vhdx` on SCSI 0:1, a renamed collision (`Virtual Hard Disks/data~2.vhdx`), and the three configuration files.

### Command payloads

- `hyperv_backup`: `backupMethod: "checkpoint"` selects the new engine (absent or `"export"` = today's path, unchanged); `allowCrashConsistent: true` permits the Standard-checkpoint fallback. `stagingDir` is ignored by the checkpoint engine (it stages nothing).
- `hyperv_restore`: `backupKind: "hyperv_export" | "hyperv_checkpoint"` (the kind the API selected). A helper with W06 refuses a mismatch with the manifest.

### Write protocol 3

`BACKUP_WRITE_PROTOCOL.HYPERV_CHECKPOINT = 3`: "also takes checkpoint-based Hyper-V backups and restores `hyperv_checkpoint` snapshots". The gate `hypervCheckpointHelperRefusal` refuses a `hyperv_backup` with `backupMethod: "checkpoint"` and a `hyperv_restore` with `backupKind: "hyperv_checkpoint"` for a helper below 3; `null` (not reported yet) is left to the existing waits. Same ladder as W03 (no new column).

### Failure tokens and exact copy (agent writes, classifier reads)

| Token | Category | Written when |
|---|---|---|
| `hyperv_checkpoint_unsupported:` | `configuration` | up-front refusal (pass-through, shared VHDX or VHD Set, Replica, checkpoints disabled, VM state, XML configuration, a destination that cannot read in place) |
| `hyperv_checkpoint_consistency:` | `configuration` | `ProductionOnly` refused, or a checkpoint that reports `IsSaved = True` when production was asked |
| `staging_volume_low:` | `staging_volume_low` (exists) | parent-volume preflight refusal and live-guard abort |

The exact strings are in W05b Task 3 (up-front refusals), Task 5 (volume) and Task 6 (consistency, and the in-place destination refusal); W05a Task 5's classifier corpus copies them verbatim.

## Binding spike conditions → tasks and tests

| # | Condition | Task | Pinning test |
|---|---|---|---|
| 1 | `ProductionOnly`, never `Production`; `IsSaved = False` confirmed; refusal names the cause; Standard crash-consistent only when policy allows, memory not uploaded | W05b T4, T6; W06 T0, T4; W07a T2, T3 | `TestBuildCreateBackupCheckpointScript_UsesProductionOnlyNeverProduction`, `TestParseCheckpointCreated_IsSavedTrueRefused`, `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause`, `TestExecHypervCheckpointBackup_CrashFallbackSkipsVMRS`, `forwards allowCrashConsistent only with method checkpoint` |
| 2 | Upload set from `Get-VMSnapshot \| Get-VMHardDiskDrive`, full chain, the checkpoint's own config files, never the live config; wait until listed | W05b T4, T6 | `TestBuildCaptureCheckpointScript_ReadsDisksFromTheCheckpointObject`, `TestBuildCreateBackupCheckpointScript_WaitsUntilListedAndSwitched`, `TestExecHypervCheckpointBackup_UploadsEveryAncestorAndCheckpointConfig` |
| 3 | Unchanged baseline taken after the checkpoint completes | W05b T2, T6 | `TestUploadSourceInPlace_FailsWhenSourceChanged`, `TestExecHypervCheckpointBackup_BaselineTakenAfterCapture` |
| 4 | Guard on the parent's volume; abort = stop upload + delete checkpoint by exact name; `staging_volume_low` naming the VM's volume; write-rate preflight; start-up sweep; abort-merge failure | W05b T4, T5, T6 | `TestPreflightCheckpointVolumes_WriteRateRule`, `TestWatchVolumesSpace_TripsOnAnyVolume`, `TestExecHypervCheckpointBackup_GuardAbortDeletesCheckpoint`, `TestExecHypervCheckpointBackup_AbortDeleteFailureIsReportedAndJournaled`, `TestSweepBackupCheckpoints_DeletesOnlyDeadJournaledRuns` |
| 5 | Restore: export-shaped tree, verify hashes, re-parent, `Import-VM -Copy -GenerateNewId` with `-VhdSourcePath`; verify chains under destination before deleting staging; `hyperv_export` untouched | W06 T1 to T4 | `TestRestoreCheckpointTree_VerifiesEveryFileBeforeReparent`, `TestBuildCheckpointImportScript_UsesVhdSourcePathAndRelocatesChains`, `TestExecHypervRestore_ExportManifestKeepsTodaysPath` |
| 6 | Refuse pass-through, shared VHDX / VHD Set, Replica Primary or Replica; Linux without `hv_vss_daemon` → crash path or refusal | W05b T3, T6 | `TestCheckpointRefusal` (table), `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause` (Linux row) |
| 7 | Feature flag / opt-in; old helper and old API handled like W03; API no later than agent | W05a T2; W06 T5; W07a T1, T3 | `backupHelperProtocols.test.ts` row `[3, 3]`, `hypervCheckpointHelperRefusal` table, `TestProtocolVersionsThisBuildImplements` (3), `dispatches export while the flag is off` |

## Related open bugs

- **#13218** (today's application-consistent export captures memory and restores Saved): not fixed here. The checkpoint method is the long-term answer (a `ProductionOnly` checkpoint is the stronger guarantee, spike Q1); the export path, and the misleading comment at `agent/internal/backup/hyperv/backup.go:30-31`, stay as they are. W07a's docs say which method gives application consistency.
- **#13219** (`vmcreate` hard-codes the Windows Secure Boot template): not touched. The checkpoint restore uses path A (import of the checkpoint's own configuration), which keeps the template; `vmcreate` is path B and is not on this feature's path.

## Open owner decisions

1. **Opt-in shape.** (a) Server flag only, every Hyper-V backup on the server switches; (b) server flag plus a per-policy "Backup method" field, default Export. **Recommend (b)**: the flag gates availability (canary on our own tenant first), the policy lets an MSP move one customer at a time, and Export stays the default until W08 certifies.
2. **Flag form.** Boolean `BACKUP_HYPERV_CHECKPOINT_ENABLED`, or `BACKUP_HYPERV_CHECKPOINT=off|canary|on` with `BACKUP_HYPERV_CHECKPOINT_ORG_IDS`. **Recommend the tri-state**, mirroring `backupIndexDeltaFlag.ts`: it allows the canary without a code change.
3. **Crash-consistent fallback.** Restoring a Standard checkpoint's configuration without its memory `.VMRS` is not established. **Recommend:** W05b builds the path behind the agent switch `checkpointCrashConsistentRestorable` (a package variable, `false`); W06 Step 0 tests the import in the lab and flips the constant only if it works. W07a carries the policy field (harmless: an agent with the constant `false` treats it as not allowed, and its consistency failure says the fallback is not available on this agent yet). W07b shows the checkbox only if W06 Step 0 passed; otherwise W07b Task 2 is skipped and a follow-up issue is filed.
4. **Write-rate preflight's assumed upload rate.** The preflight needs an upload time before the upload starts. **Recommend** a conservative constant of 6.25 MB/s (the spike brief's 50 Mbit/s), capped by the sum of the volume's virtual disk sizes, recalibrated in W08. It refuses some large busy VMs on tight volumes, which is the safe error; the guard is the real protection.
5. **vTPM VMs restored on another host.** **Recommend** allowing it with a warning (today's export has the same property), not refusing, until W08 certifies or rules it out.
6. **Saved or Paused VMs.** **Recommend** refusing them in the checkpoint method (with the export method as the fix) until a lab run shows what a production checkpoint of a saved VM contains.

## Not established (carried, with the wave that closes or reports it)

- Merge time and guest write stalls on real storage under real load (spike: 5 s stall, nested): W08.
- Cross-host vTPM restore: W08 (needs a second host).
- Shared VHDX, VHD Sets: W08 (needs a cluster); refused until then.
- Hyper-V Replica: W08 (needs a second host); Primary and Replica refused until then.
- Import of a Standard checkpoint's configuration without its memory `.VMRS`: W06 Step 0.
- A `ProductionOnly` checkpoint of an Off VM and of a Saved VM: W05b lab scenario (Off); Saved stays refused.
- The `Hyper-V Virtual Storage Device` counter instance naming used to attribute write rate to a VM's disks: W05b Task 3 Step 0.
- Which file `Import-VM` copies when the original parent still exists and `-VhdSourcePath` is not passed: moot, the restore always passes it.
- Recovery checkpoints through WMI (`SnapshotType` 32768), which would avoid toggling the VM's checkpoint type: not tested; out of scope.
- Incremental (RCT) backups and cross-snapshot reuse of parents: out of scope (quorum: snapshot-owned copies first).

## Not in scope

- Changing the export method, its staging, or its restore.
- Any table, column or migration (see each plan's "No migration" note).
- A web restore UI for Hyper-V (none exists today for either kind).

## Tracking

Do not register these waves until the owner approves the plans (Gate B). On approval: `register_feature` is not needed (the parent #13125 exists); add the waves with `add_wave` in the order of the table, branches `feature/13125-hyperv-staging/wave-<subissue#>`, each W0Na/W0Nb part its own sub-issue.
