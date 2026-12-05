---
title: Hyper-V checkpoint-based backup, plan overview (waves W05 to W08)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
status: approved by the owner (plans and the seven owner decisions); revised after an independent review (2026-12-04), see "Review record"; revised after the W06 lab (2026-12-05)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint-Based Backup: Plan Overview

**Goal:** a Hyper-V backup that takes a production checkpoint, uploads the now read-only parent disks and the checkpoint's own configuration straight from where they sit, deletes the checkpoint, and restores through files it places at restore time. No VM-sized local copy at backup time. Spec Part 4; the spike result's conditions are binding.

**Read with:** the spec (Part 4 and its "Decisions after the spike" section), the spike result, and the wave plans below. Every wave plan repeats the contract it needs from the "Shared contract" section here; this section is the single source when they disagree.

## Waves

| Key | Issue | Title | Depends on | Model tier | Parallel with | Plan |
|---|---|---|---|---|---|---|
| W05a | #13226 | Contract and gate: shared manifest schema with path rules and fixture; **capability column (migration), heartbeat field, request and delivery gates**; kind, VM identity and `vtpm` through listing and reconcile; retention and file-index contract tests; classifier tokens | main | Opus (Tasks 1 to 4), Sonnet (Task 5) | W05b | [w05a](2026-12-04-hyperv-checkpoint-backup-w05a-contract-and-gate.md) |
| W05b | #13227 | Agent backup engine, dark: probe and refusals, ProductionOnly checkpoint by VM id and GUID, **per-VM file lock and ownership journal**, upload set from the checkpoint object, in-place upload hashing the bytes sent, guard on the disks' volumes, manifest v1, required attestation | main (copies the W05a fixture verbatim) | Opus (Tasks 1 to 6), Sonnet (Task 7) | W05a, W07a | [w05b](2026-12-04-hyperv-checkpoint-backup-w05b-agent-backup-engine.md) |
| W06 | #13228 | Agent restore and capability: canonical validation first, refusal of crash-consistent and checkpoint-disk snapshots, ancestors placed in the new VM's `Parents` folder, verified downloads, slot binding and graph-checked chains, restore journal and pinned staging, export restore preflight fix; helper advertises **checkpoint capability 1** (write protocol stays 2) | W05b merged (W05a only for lab scenario 8) | Opus (Tasks 1 to 5), Sonnet (Task 6) | W05a, W07a, W07b | [w06](2026-12-04-hyperv-checkpoint-backup-w06-agent-restore.md) |
| W07a | #13229 | API dispatch: rollout flag, **per-org availability route**, policy method and crash-consistent fields (shared, barrel export), one method reader for worker, REST and AI, **AI payload `jobId`**, restore routing by kind, assurance script, docs | W05a merged | Opus (Tasks 3 to 5), Sonnet (Tasks 1, 2, 6, 7) | W05b, W06, W07b | [w07a](2026-12-04-hyperv-checkpoint-backup-w07a-api-dispatch.md) |
| W07b | #13230 | Web: backup method field on the policy BackupTab and the backup profile editor (no crash-consistent fallback checkbox: W06 Step 0(a) failed), 8 locales, availability from the per-org route | W07a group A pushed (copies shared verbatim) | Sonnet | W06, W07a | [w07b](2026-12-04-hyperv-checkpoint-backup-w07b-web-policy.md) |
| W08 | #13231 | Lab certification on non-nested hardware (owner and hardware gate) | W06, W07a, W07b merged | Opus (runs and write-up) | none | [w08](2026-12-04-hyperv-checkpoint-backup-w08-lab-certification.md) |

Changes after review: W05a gains a migration and the heartbeat and delivery work (was "protocol 3, no column"); W06 no longer depends on W05a for safety and advertises a separate capability instead of bumping the write protocol; W07a gains the availability route, the AI `jobId` fix and the assurance fixes; W07b reads the availability route instead of `/config`. File ownership is unchanged except W05b also owns one line of `.github/workflows/ci.yml` (Windows test list).

**Why this cut:**

- **The capability is a separate field, so the agent and the API can ship in either order.** An API reads any write protocol it does not implement as 0 and then refuses every S3 backup (`apps/api/src/services/backupHelperProtocols.ts:47-51`, `backupWriteHelperGate.ts:64-77`), so the write protocol stays 2. The checkpoint capability travels in its own heartbeat field, which an older API strips (`routes/agents/schemas.ts:208-589`) and a newer API stores in its own nullable column, never keeping a positive value across a `null` beat.
- **The agent advertises the capability only once it can restore what it backs up.** W05b's engine ships dark; nothing advertises the capability before W06.
- **The manifest contract is pinned once, on both sides.** W05a owns the Zod schema, path rules and golden fixture; W05b mirrors them in Go against the same fixture. Retention GC, the file index and brokered read grants key off `files[].backupPath`; W05a's contract tests prove every ancestor in the fixture is live.
- **W07a can land before the agent work finishes.** It dispatches the checkpoint method only where the flag allows and the helper reports the capability.
- **W07 splits on the API / web seam** (repo rule). There is no Hyper-V restore UI in `apps/web` today, so restore stays REST and AI tool only.

## Release order

1. W05a merges (column, heartbeat field, request and delivery gates; reconcile keeps kind, identity and `vtpm`). Safe on its own: no helper reports the capability yet.
2. W05b and W07a merge in any order (both dark).
3. W06 merges (helper advertises capability 1). Safe before or after W05a is deployed: an older API ignores the field and still sees write protocol 2.
4. W07b merges.
5. Rollout: `BACKUP_HYPERV_CHECKPOINT=canary` on our own tenant, then `on` after W08 leg R1. Release notes state that the export method stays the default.

**"API no later than agent" no longer holds as a safety rule** for this feature: either order is safe. The feature works only once a server with W05a and W07a and a helper with W06 are both deployed.

## Shared contract

### Manifest v1 (`backupKind: "hyperv_checkpoint"`, `checkpointSchemaVersion: 1`)

Advisor-quorum decision (2026-12-04), not reopened: an attested, versioned manifest recording a disk graph; every ancestor listed in `files[]` under the snapshot's own storage keys; no cross-snapshot reuse in these waves; the restore layout is built at restore time.

- **Top level:** `id`, `backupKind`, `checkpointSchemaVersion`, `vmId` (GUID), `vmName`, `checkpointId` (GUID), `checkpointName`, `checkpointType` (`ProductionOnly` or `Standard`), `consistencyType` (`application` or `crash`, what was achieved), `originalCheckpointType`, `generation`, `configurationVersion`, `vtpm` (bool), `timestamp`, `size` (sum of `files[].size`), `disks[]`, `attachments[]`, `files[]`. No `exportRoot`.
- **`disks[]`** (one per distinct virtual disk file in the checkpoint's chains): `nodeId` (`d0`, `d1`, … in capture order), `parentNodeId` (null for a base), `blobSha256` (equals that disk file's `checksum`), `diskFormat` (`VHDX` or `VHD`), `diskType` (`Fixed`, `Dynamic` or `Differencing`), `restorePath`, `virtualSize`.
- **`attachments[]`** (one per hard disk drive of the checkpoint): `controllerType` (`SCSI` or `IDE`), `controllerNumber`, `controllerLocation`, `configDiskPath` (informational only: never passed to the filesystem or PowerShell), `leafNodeId`.
- **`files[]`**: `role` (`disk`, `vmcx`, `vmgs`, `vmrs`), `nodeId` (role `disk` only), `sourcePath`, `backupPath` (`snapshots/<id>/files/<sourcePath>`), `size`, `modTime`, `checksum` (lowercase SHA-256 of the bytes the upload sent). Checksums are mandatory in v1.
- **Path rules (both validators, checked before any download, mkdir or script):**
  - A disk file name is one Windows name component: 1 to 255 bytes; no `/`, `\`, `:` or control character; not `.` or `..`; no trailing dot or space; not a device name; extension `.vhdx`, `.vhd`, `.avhdx` or `.avhd` (case-insensitive).
  - A disk node's `restorePath` is exactly `Virtual Hard Disks/<file name>`; when two nodes share a name case-insensitively, the later one becomes `<stem>~<n><ext>` (`n` = its node index).
  - A disk file's `sourcePath` equals its node's `restorePath` exactly.
  - A configuration file's `sourcePath` is exactly `Virtual Machines/<checkpointId>` plus the role's extension (`.vmcx`, `.vmgs`, `.VMRS`; compared case-insensitively).
  - All `sourcePath`s are unique case-insensitively; every `backupPath` equals `snapshots/<id>/files/<sourcePath>`; `id` equals the snapshot id the caller asked for.
- **Graph invariants:** unique `nodeId`s; every `parentNodeId` and `leafNodeId` names a node; no cycle; every node reachable from some attachment leaf; no attachment leaf is another node's parent; attachment slots unique; leaf nodes unique across attachments; every node has exactly one `files[]` entry with role `disk`, the same `nodeId`, and `checksum == blobSha256`; exactly one `vmcx`, at most one `vmgs`, at most one `vmrs`; no `vmrs` when `consistencyType` is `crash`; `size` equals the sum.
- **Golden fixture:** `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json` (W05a Task 1): a VM with one user checkpoint chain (base `APP01.vhdx` ← `APP01_<guid>.avhdx`) on SCSI 0:0, a base `data.vhdx` on SCSI 0:1, a second, different base also named `data.vhdx` (another folder) on SCSI 0:2 stored as `Virtual Hard Disks/data~<n>.vhdx` by the collision rule, and the three configuration files (seven files in all). The fixture's user-checkpoint chain stays as the schema fixture, but the W06 lab showed such a snapshot cannot be restored, and the checkpoint method now refuses to back up a VM that has checkpoints; the schema still accepts the shape, and the restore refuses it.

### Restore layout (W06)

- Destination `<VirtualMachinePath>\breeze-restore-…`, created by the helper before any download and journaled.
- Every ancestor disk (not attachment leaves) is downloaded straight to `<dest>\Parents\<file name>`. Attachment leaves go to `<staging>\vm\Virtual Hard Disks\` and configuration to `<staging>\vm\Virtual Machines\`. The staging folder is named `breeze-hyperv-checkpoint-restore-*`, distinct from the export restore's `breeze-hyperv-restore-*`.
- `Import-VM -Copy` copies each leaf into `<dest>\Virtual Hard Disks`; its parent stays at `<dest>\Parents\<file name>`. Ancestors are not pre-placed in `<dest>\Virtual Hard Disks` because `Compare-VM` fails on an existing file there (W06 Step 0(c)). Nothing is moved; nothing outside `<dest>` is removed.
- Crash-consistent snapshots and snapshots of a VM that had its own checkpoints are not restorable and are refused at restore before any download (manifest `consistencyType: crash`, or any disk node named `.avhdx` or `.avhd`).
- The import script throws its own message for incompatibility 40002 and the import validator refuses checkpoint disk files.
- Every drive is bound by controller slot to its manifest leaf; every imported chain is compared node by node with the graph before staging is removed (`ExpectedChain[0]` under `Virtual Hard Disks`, the rest under `Parents`). Until then the journal pins `<dest>` and staging against both cleaners.
- The restore journal is `restore-journal.json` in the checkpoint state folder `<dataDir>/backup/hyperv-checkpoints/`, with a per-restore lock `restore-<dirName>.lock`, under the same `TrustedStateDir` rules as the W05b journal. States: `prepared`, `imported`, `verified`, `pinned`. Start-up recovery runs in the background after the sweep (Windows only); safe because the sweep skips pinned folders.
- Preflight (export and checkpoint restore) checks the host's `VirtualMachinePath` volume. Checkpoint restore: the staging volume needs leaves, configuration and headroom; the destination volume needs all disks, configuration and headroom; one volume takes the sum.

### Command payloads

- `hyperv_backup`: `backupMethod: "checkpoint"` selects the new engine (absent or `"export"` = today's path, unchanged); `allowCrashConsistent: true` would permit the Standard-checkpoint fallback, which also needs the agent's restorable switch; the switch stays `false` (W06 Step 0(a) failed), so the fallback is never taken; `consistencyType` is ignored by the checkpoint engine; `jobId` is required by it (every dispatcher sends it; the AI tool also keeps `backupJobId`). `stagingDir` is ignored by the checkpoint engine.
- `hyperv_restore`: `backupKind: "hyperv_export" | "hyperv_checkpoint"` (the kind the API selected). A helper with W06 refuses a mismatch with the manifest.

### Checkpoint capability (replaces "write protocol 3")

- Helper `--protocol-info` gains `backupHypervCheckpointProtocolVersion` (1 = backs up with `backupMethod: "checkpoint"` and restores `hyperv_checkpoint` snapshots). The main agent forwards it in the heartbeat: a number when the helper answered (absent in an older helper's answer = 0), `null` when the probe got no answer.
- Server: column `devices.backup_hyperv_checkpoint_protocol_version integer NULL` (migration in W05a, sorting after the newest committed migration; export policy `included`). A beat writes the normalised number (1, else 0), `null` → `NULL`, an absent field → 0. It never keeps a positive value across a `null`.
- Gates: request time refuses below 1 (stored `NULL` passes to delivery); delivery uses the carrying beat's value when it is a number, defers on its `null`, else the stored value (`NULL` defers, below 1 refuses). `BACKUP_WRITE_PROTOCOL` stays `{ BROKERED_WRITES: 1, HYPERV_STAGING_DIR: 2 }`.

### Failure tokens and exact copy (agent writes, classifier reads)

| Token | Category | Written when |
|---|---|---|
| `hyperv_checkpoint_unsupported:` | `configuration` | up-front refusal (pass-through, shared VHDX or VHD Set, Replica, checkpoints disabled, VM state, XML configuration, a destination that cannot read in place, a payload without `jobId`, **a VM that has any checkpoint, or whose current disk chain contains a checkpoint disk file (`.avhdx` or `.avhd`)**). Copy for the checkpoint case: `hyperv_checkpoint_unsupported: VM "<name>" has <n> checkpoint(s). A checkpoint backup of a VM that has its own checkpoints could not be restored, so none was taken. Delete the VM's checkpoints in Hyper-V Manager, or back it up with the export method.` Raised by the probe (before any checkpoint is taken) and, as a backstop, by the upload plan |
| `hyperv_checkpoint_consistency:` | `configuration` | `ProductionOnly` refused, or `IsSaved` not reported as `false` when production was asked |
| `staging_volume_low:` | `staging_volume_low` (exists) | parent-volume preflight, saved-memory preflight, and the live-guard abort (whose text states what cleanup achieved) |

The exact strings are in W05b Task 3 (up-front refusals), Task 5 (volume) and Task 6 (consistency, in place, job id); W05a Task 5's classifier corpus copies them verbatim.

## Binding spike conditions → tasks and tests

| # | Condition | Task | Pinning test |
|---|---|---|---|
| 1 | `ProductionOnly`, never `Production`; `IsSaved = False` confirmed explicitly; refusal names the cause; Standard only when policy allows (and the agent can restore it; it cannot, so never in practice), memory not uploaded; a crash-consistent snapshot is refused at restore | W05b T4, T6; W06 T0, T4; W07a T2, T3 | `TestBuildCreateBackupCheckpointScript_UsesProductionOnlyNeverProduction`, `TestParseCheckpointCreated_IsSavedMustBeAnExplicitBoolean`, `TestExecHypervCheckpointBackup_IsSavedNotConfirmedRefused`, `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause`, `TestExecHypervCheckpointBackup_StandardNeedsPermissionAndRestorable`, `forwards allowCrashConsistent only with method checkpoint`, `TestExecHypervRestore_CheckpointRefusedBeforeAnyIO` |
| 2 | Upload set from `Get-VMSnapshot \| Get-VMHardDiskDrive`, full chain, the checkpoint's own config files, never the live config or a live differencing disk; wait until listed and switched | W05b T4, T6 | `TestBuildCaptureCheckpointScript_ReadsDisksFromTheCheckpointObject`, `TestBuildCreateBackupCheckpointScript_WaitsUntilListedAndSwitched`, `TestExecHypervCheckpointBackup_UploadsEveryAncestorAndCheckpointConfig`, `TestCheckpointRefusal` rows "has checkpoints" and "hidden checkpoint"; W05b lab scenario 3 (a VM with checkpoints is refused, nothing uploaded) |
| 3 | Unchanged baseline taken after the checkpoint completes; the digest describes the stored bytes | W05b T2, T6 | `TestUploadSourceInPlace_FailsWhenSourceChanged`, `TestUploadSourceInPlace_DigestIsOfTheStoredBytes`, `TestExecHypervCheckpointBackup_BaselineTakenAfterCapture` |
| 4 | Guard on the parent's volume; abort = stop upload + delete checkpoint; `staging_volume_low` naming the volume and the real cleanup outcome; write-rate preflight; start-up recovery of our own checkpoints only; delete failure reported and retried | W05b T4, T5, T6 | `TestPreflightCheckpointVolumes_WriteRateRule`, `TestCheckpointVolumeNeeds_SumsConcurrentRatesPerVolume`, `TestWatchVolumesSpace_TripsOnAnyVolume`, `TestExecHypervCheckpointBackup_GuardAbortReportsActualCleanup`, `TestRecoverCheckpointJournal_RecoversWhenLockObtained`, `TestRecoverCheckpointJournal_NeverDeletesUnjournaledCheckpoints`, `TestCheckpointCleanupRetrier_RetriesInProcess` |
| 5 | Restore: validated paths, verified hashes, re-parent, `Import-VM -Copy -GenerateNewId -VhdSourcePath`; chains verified under the destination before staging is deleted; `hyperv_export` untouched | W06 T1 to T4 | `TestExecHypervRestore_CheckpointManifestValidatedBeforeAnyIO`, `TestDownloadCheckpointFiles_VerifiesEveryFileBeforeReparent`, `TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf`, `TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph`, `TestExecHypervCheckpointRestore_RemoveVMFailurePinsEverything`, `TestExecHypervRestore_ExportManifestKeepsTodaysPath`, `TestExecHypervRestore_CheckpointRefusedBeforeAnyIO`, `TestPlanCheckpointRestore_AncestorsInParentsLeavesInStaging`, `TestRecoverRestoreJournal_ImportedButUnverified`, `TestSweepOrphanedHypervStaging_SkipsPinnedDirs` |
| 6 | Refuse pass-through, shared VHDX / VHD Set, Replica Primary or Replica; Linux without `hv_vss_daemon` → crash path or refusal | W05b T3, T6 | `TestCheckpointRefusal` (table), `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause` (Linux row) |
| 7 | Feature flag / opt-in; old helper and old API handled | W05a T2; W06 T5; W07a T1, T3 | `hypervCheckpointHelperRefusal` table, `refuses delivery after a downgrade beat`, `keeps BACKUP_WRITE_PROTOCOL at two versions`, `TestProtocolVersionsThisBuildImplements` (write 2, checkpoint 1), `dispatches export while the flag is off` |

## Related open bugs

- **#13218** (today's application-consistent export captures memory and restores Saved): not fixed here; the checkpoint method is the long-term answer. W07a's docs say which method gives application consistency.
- **#13219** (`vmcreate` hard-codes the Windows Secure Boot template): not touched. The checkpoint restore uses path A (import), not `vmcreate`.
- **Found in review, fixed in these waves because the checkpoint path needs the same code:** AI-triggered Hyper-V backups are unattested today (`backupJobId` vs `jobId`, W07a Task 4); the export restore preflights `VirtualHardDiskPath` but writes under `VirtualMachinePath` (W06 Task 2).

## Open owner decisions

All seven were approved by the owner (2026-12-04) and stand; the review changed none of them.

1. **Opt-in shape:** server flag plus a per-policy "Backup method" field, default Export.
2. **Flag form:** `BACKUP_HYPERV_CHECKPOINT=off|canary|on` with `BACKUP_HYPERV_CHECKPOINT_ORG_IDS`.
3. **Crash-consistent fallback:** built behind the agent switch `checkpointCrashConsistentRestorable` (a package variable, `false`). Outcome: W06 Step 0(a) failed (`Compare-VM` needs the `.VMRS`), so crash-consistent restore is not available, the switch stays `false`, no code path turns it on, and W07b has no fallback checkbox.
4. **Assumed upload rate:** 6.25 MB/s, capped by the volume's virtual disk sizes, recalibrated in W08.
5. **vTPM VMs restored on another host:** allowed with a warning until W08.
6. **Saved or Paused VMs:** refused in the checkpoint method.
7. **W08 hardware:** leg R1 (one physical host) before the flag goes beyond our own tenant's canary; R2 (second host) and R3 (cluster) only when a customer needs vTPM moves, Replica or guest clusters.

## Not established (carried, with the wave that closes or reports it)

- Merge time and guest write stalls on real storage under real load (spike: 5 s stall, nested): W08.
- Cross-host vTPM restore: W08 (needs a second host).
- Shared VHDX, VHD Sets: W08 (needs a cluster); refused until then.
- Hyper-V Replica: W08 (needs a second host); refused until then.
- Import of a Standard checkpoint's configuration without its memory `.VMRS`: resolved by W06 Step 0(a), which failed (`Compare-VM` cannot copy the absent `.VMRS`); crash-consistent restore is not available.
- Import with ancestors pre-placed in the destination and leaves in staging: resolved by W06 Step 0(c), which failed when the ancestors sit in `Virtual Hard Disks` (`Compare-VM` reports the file already exists); ancestors in `<dest>\Parents` pass.
- Restore of a VM with user checkpoints: refused (the backed-up configuration names its parent checkpoint, incompatibility 40002); a follow-up could merge the chain in staging.
- Crash-consistent restore: refused; it needs another way to import without the `.VMRS`.
- A `ProductionOnly` checkpoint of an Off VM: W05b Task 3 Step 0 and lab scenario 4; Saved stays refused.
- The `Hyper-V Virtual Storage Device` counter instance naming: W05b Task 3 Step 0.
- Recovery checkpoints through WMI (`SnapshotType` 32768): not tested; out of scope.
- Incremental (RCT) backups and cross-snapshot reuse of parents: out of scope.

## Not in scope

- Changing the export method or its staging (the export restore's preflight target is corrected in W06; its import is unchanged).
- Any table or kind column (one nullable capability column on `devices` is added in W05a).
- A web restore UI for Hyper-V.

## Review record

Independent review (gpt-6.2-astra, xhigh), 13 findings, each checked against the code before deciding.

| # | Finding (short) | Verdict | Code checked | Where fixed |
|---|---|---|---|---|
| 1 | Relocation could move a source host disk; repairing only missing disks misses a wrong same-name disk | Adopt with change: no relocation at all; ancestors are placed in the destination before import; every slot bound to its manifest leaf; chains compared node by node | spike `spike-result.md:337`; `restore_identity.go:121-127` | W06 T2, T3; overview "Restore layout" |
| 2 | Registered VM can depend on staging that cleanup or the start-up sweep deletes | Adopt: restore journal, pinned staging and destination, both cleaners skip pinned dirs, recovery at start-up | `exec_hyperv_guard.go:215-223`; `exec_hyperv_preflight.go:368-415` | W06 T4 |
| 3 | Windows `processAlive` always true; name regex can delete an operator's checkpoint | Adopt with change: per-VM OS file lock (existing `LockFileEx` pattern) for liveness; ownership by journaled intent + GUID; no pattern deletion; in-process retry | `recovery_console_lock_windows.go:13`; `routes/backup/schemas.ts:668-671`; `internal/backup/journal_lock_windows.go:11` | W05b T4, T6; ci.yml Windows list |
| 4 | Old API maps write protocol 3 to 0 and refuses S3; a stale 3 survives a downgrade with a failed probe | Adopt: write protocol stays 2; separate capability field, nullable column (migration), delivery check from the carrying beat; `null` never keeps a positive value | `backupHelperProtocols.ts:47-51`; `heartbeat.ts:1311-1326`; `backupWriteHelperGate.ts:64-77`; `schemas.ts:208-589` | W05a T2 + migration; W06 T5; release order |
| 5 | `ValidateWindowsComponents` accepts `.`/`..`; containment checks `sourcePath` while `Set-VHD` uses `restorePath` | Adopt: canonical path rules in both validators, `sourcePath == restorePath` for disks, id equality, validation before any I/O | `securefs/wincomponent.go:26-33`; `exec_hyperv.go:669-676` | W05a T1; W05b T1; W06 T1, T2 |
| 6 | `consistencyType: crash` bypasses permission and restorability; `IsSaved` must be explicit; uncertain create; journal through merge; abort message must match cleanup | Adopt | `backupWorker.ts:631-636`; `exec_hyperv_guard.go:179-187`; spike `:365-369` | W05b T4, T5, T6; W07b T1 |
| 7 | Brokered writes reject a locally minted id; AI sends `backupJobId`, attestation reads `jobId` and silently skips | Adopt | `write_provider.go:384-399`; `storage_session.go:245`; `aiToolsHyperv.ts:370`; `exec_hyperv.go:257,778-780` | W05b T6; W07a T4 |
| 8 | Immutable S3 multipart hashes one read and uploads another; fallback capability should follow its primary | Adopt (this also corrects the first draft's claim that the fallback provider always lacks a digest) | `s3.go:296-308,335-363`; `fallback.go:58-65` | W05b T2 |
| 9 | Preflight lacks per-ancestor sizes, averages rates, ignores saved memory; restore preflights the wrong volume | Adopt; the restore volume bug also affects today's export restores and is fixed for both | `preflight_parse.go:41-60`; `preflight.go:39-50`; `vmselect.go:33-37`; `exec_hyperv_preflight.go:24,290` | W05b T3, T5; W06 T2 |
| 10 | Labs expect four disks for two user checkpoints; GC control derives expectations from the manifest it mutates | Adopt: three immutable files, live AVHDX excluded; control with frozen listing and literal expected keys | spike `spike-result.md:393-400`; `backupRetention.ts:1495-1530` | W05b T7 + lab 3; W06 lab 2; W05a T3 |
| 11 | Public `/config` leaks canary availability to excluded tenants; profile-linked on-demand reads the wrong object; barrel export | Adopt: authenticated per-org route; one method reader using `selectionSpecs`; barrel export | `config.ts:19-22`; `featureConfigResolver.ts:1066-1072,2415-2430`; `validators/index.ts:1230-1260` | W07a T1, T2, T3, T4; W07b T1 |
| 12 | Reconcile's Zod projection strips added fields | Adopt: fields added to both scanner list and schema, `vtpm` and schema version included | `backupSnapshotReconcile.ts:299-306,730-735` | W05a T4; W07a T5 |
| 13 | Assurance strips `backupKind`, accepts failed jobs, misses `restoreJobId`; guard lab test could never pass the preflight | Adopt | `lab.sh:105-118`; `cells-hyperv.sh:17,27`; `routes/backup/hyperv.ts:669-676`; `exec_hyperv_preflight.go:35-38` | W07a T6; W05b lab 6; W08 T2 |

## Tracking

Wave sub-issues exist (W05a #13226, W05b #13227, W06 #13228, W07a #13229, W07b #13230, W08 #13231); each plan's frontmatter carries its `wave_issue:`. Branches `feature/13125-hyperv-staging/wave-<subissue#>`; PR bodies carry `Closes #<sub-issue>`. The parent stays open until a release carries the feature.
