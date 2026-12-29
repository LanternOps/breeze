---
title: Hyper-V checkpoint backup W06, agent restore and the checkpoint capability
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W06
wave_issue: LanternOps/breeze#13228
depends_on: W05b merged (W05a merged is needed only for lab scenario 8, not for safety)
status: approved, revised after review (2026-12-04); revised after the W06 lab (2026-12-05)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W06: Agent Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a `hyperv_restore` of a `hyperv_checkpoint` snapshot validates the manifest canonically, refuses crash-consistent snapshots and snapshots of a VM that had its own checkpoints before any download, places every ancestor disk directly in `<dest>\Parents` inside the new VM's folder, downloads the leaves and configuration into staging, verifies every file, re-parents and checks each chain against the manifest graph, imports with `Import-VM -Copy -GenerateNewId -VhdSourcePath` with every drive bound to its manifest leaf by controller slot, and proves each imported chain is exactly the graph under the new folder. No registered VM ever depends on staging, and nothing outside the new VM's folder is moved or deleted. `hyperv_export` snapshots restore as today. The helper then advertises checkpoint capability 1.

**Architecture:** `execHypervRestore` reads the manifest bytes once (attestation-checked as today), chooses the reader from the manifest's kind, and refuses a payload `backupKind` that disagrees. The checkpoint reader runs `Validate(p.SnapshotID)` before any path reaches the filesystem or PowerShell. It creates the destination folder `<root>\breeze-restore-…` itself (root = the host's `VirtualMachinePath`), journals it under a per-restore file lock, downloads every ancestor disk straight to `<dest>\Parents\<name>`, the attachment leaves to `<staging>\vm\Virtual Hard Disks\` and the configuration to `<staging>\vm\Virtual Machines\` (staging folder `breeze-hyperv-checkpoint-restore-*`, distinct from the export restore's `breeze-hyperv-restore-*`), and hands PowerShell two scripts: **import** (re-parent, verify each chain's parent paths, `Compare-VM`, bind every drive by slot, `Import-VM -CompatibilityReport`, print the new id) and **finish** (rename, verify every imported chain node by node against the graph, reset the checkpoint type). `-Copy` copies each leaf into `<dest>\Virtual Hard Disks`; the copy's parent stays at `<dest>\Parents\<name>`, so nothing is relocated. The `Parents` folder exists because Step 0(c) showed `Compare-VM` fails when an ancestor already sits in `<dest>\Virtual Hard Disks`. A failure after the import removes the VM by id; if that fails the journal pins both folders, and both staging cleaners skip pinned folders until recovery resolves them. The scope is narrower than first planned: a crash-consistent snapshot and a snapshot of a VM with its own checkpoints are not restorable (Step 0 results) and are refused.

**Tech Stack:** Go 1.26, PowerShell 5.1 Hyper-V module, existing `integrity`, staging and file-lock code.

**Spec:** spec Part 4; spike Q2 (path A) and condition 5; overview "Shared contract" and "Review record".

**Baseline:** `main` with W05b merged. Step 0: rebase; confirm `grep -n "func (m \*CheckpointManifest) Validate" agent/internal/backup/hyperv/checkpoint_manifest.go` and `grep -n "func AcquireFileLock" agent/internal/backup/filelock.go` hit.

## Code facts this plan builds on (verified on main)

- Spike A.5: after a path A import, a restored differencing disk still pointed at the source host's original base (`spike-result.md:337`). `-Copy` copies the leaf and keeps whatever parent path the leaf records, so the parents must already be where they will stay.
- Today's import has no `Compare-VM` and no `-VhdSourcePath` (`hyperv/restore_identity.go:121-127`); `psCreateRestoreDir` puts the VM under `(Get-VMHost).VirtualMachinePath\<dirName>` when no root is given (`vmselect.go:33-37`).
- The restore preflight checks the import destination at `VirtualHardDiskPath` (`exec_hyperv_preflight.go:24,290`; `exec_hyperv_staging.go:432`; `hyperv/preflight.go:39-50`) while `-VhdDestinationPath` writes under `VirtualMachinePath\<dirName>` (`restore_identity.go:121-123`). This is wrong for today's export restores too; Task 2 fixes it for both kinds.
- `securefs.ValidateWindowsComponents` leaves `.` and `..` to its callers (`securefs/wincomponent.go:26-33`); today's export restore checks containment on `sourcePath` only (`exec_hyperv.go:669-676`).
- Every restore result removes the staging directory (`finishHypervStaging`, `exec_hyperv_guard.go:215-223`), and the start-up sweep removes any `breeze-hyperv-*` directory whose liveness marker is old (`exec_hyperv_preflight.go:368-415`).

## No migration

Agent only.

## Global Constraints

- `hyperv_export` manifests take today's reader and import script; the only change to them is the preflight target fix (Task 2).
- A manifest with `consistencyType: crash`, or with any disk node named `.avhdx` or `.avhd`, is refused before any download. `checkpointCrashConsistentRestorable` stays `false`; no code path turns it on.
- `CheckpointManifest.Validate(p.SnapshotID)` passes before any manifest-derived path is used. `configDiskPath` is never passed to the filesystem or PowerShell.
- Every downloaded file is checked against its manifest `size` and `checksum` **before** any `Set-VHD`, attested or not.
- Ancestors are written only under `<dest>\Parents`; leaves and configuration only under `<staging>\vm`. No script moves a file; no script removes anything except the VM it imported (by id) and `<dest>` (by literal path).
- Before `Compare-VM`, every child's `ParentPath` equals its parent node's planned path exactly (case-insensitive). After the import, every imported drive's chain equals the manifest graph for its slot, node by node, with the leaf under `<dest>\Virtual Hard Disks` and every ancestor under `<dest>\Parents`, and `Test-VHD` is true.
- Every drive in the compatibility report is bound to the manifest attachment with the same controller slot; a drive with no attachment, or an attachment with no drive, fails the restore.
- Staging is removed only when no VM from this restore is registered, or when the finish script's chain verification passed. Otherwise the journal pins it and both cleaners skip it.
- The restored VM's checkpoint type is set back to the manifest's `originalCheckpointType`.
- A payload `backupKind` that differs from the manifest's kind is refused before any download.
- Capability 1 is advertised in this wave and only once Tasks 1 to 4 are in and the lab proof has passed. The write protocol stays 2.

## Review Focus

1. **A leaf resolved to a same-named disk elsewhere** (the source VM's own disk, another restore's file). Expected: impossible to pass: every slot is bound to its manifest leaf, every chain is compared node by node with the graph. Pinned by Task 3 (`TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf`, `TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph`) and lab scenario 5.
2. **Helper killed right after `Import-VM` registered the VM.** Expected: staging and the destination are pinned by the journal; start-up recovery (a background pass after the sweep, Windows only) finds the VM by its path under `<dest>`, verifies or removes it, and only then removes staging. Running after the sweep is safe because the sweep skips pinned folders. Pinned by Task 4 (`TestRecoverRestoreJournal_ImportedButUnverified`, `TestSweepOrphanedHypervStaging_SkipsPinnedDirs`) and lab scenario 9.
3. **`Remove-VM` fails after a failed verification.** Expected: the VM stays registered with its files; `<dest>` and staging are kept and pinned; the job's error names the VM and the folder. Pinned by Task 4 (`TestExecHypervCheckpointRestore_RemoveVMFailurePinsEverything`).
4. **A crafted manifest path** (`..`, separators, aliases, a disk file whose `sourcePath` differs from its `restorePath`, another snapshot's id). Expected: refused before any download, mkdir or script. Pinned by Task 1 (`TestExecHypervRestore_CheckpointManifestValidatedBeforeAnyIO`).
5. **Destination and staging on different volumes.** Expected: each volume is preflighted for what lands on it. Pinned by Task 2 (`TestPreflightCheckpointRestore_SplitVolumes`).
6. **A crash-consistent snapshot or a snapshot of a VM with its own checkpoints.** Expected: refused before any download. Pinned by Task 1 (`TestExecHypervRestore_CheckpointRefusedBeforeAnyIO`) and the restore-refusal rows of the lab proof.

---

### Step 0: Lab check (before Task 1)

Done on the nested lab host (Windows Server 2022, build 20348) with W05b's lab build. The three checks, as run:

- **(a) Crash-consistent restore.** A W05b checkpoint backup with `allowCrashConsistent: true` and `checkpointCrashConsistentRestorable` set true in a local build only (Standard checkpoint, `IsSaved = True`, no `.VMRS` uploaded), then the restore layout and scripts by hand. Question: does `Compare-VM` accept a configuration whose saved-state file is absent, and if not, does `Remove-VMSavedState -VM $report.VM` let `Import-VM -CompatibilityReport` succeed.
- **(b) Re-parent on downloaded copies.** `Set-VHD -Path <child copy> -ParentPath <parent copy>` succeeds without `-IgnoreIdMismatch` on byte-identical copies, with the child in staging and the parent in the destination.
- **(c) Parents placed before import.** With ancestors pre-placed and leaves in staging, `Import-VM -Copy -VhdDestinationPath <dest>\Virtual Hard Disks -VhdSourcePath <staging>\vm\Virtual Hard Disks` copies each leaf into `<dest>\Virtual Hard Disks`, the copy's `ParentPath` is the ancestor, `Test-VHD` is true, and the VM boots after staging is deleted.

The results changed the plan: (a) failed, so crash-consistent restore is not available; (c) failed as written, so ancestors go to `<dest>\Parents`; a VM with its own checkpoints cannot be restored, so the backup refuses it (orchestrator decision, option i). See the next section.

## Lab findings (Step 0)

First worker, nested lab host, Windows Server 2022 build 20348. All verified.

| Check | Result | Key output |
|---|---|---|
| (a) crash-consistent restore (Standard checkpoint, no `.VMRS` uploaded) | FAIL | `Compare-VM` refuses: `Import task failed to copy file from '<staging>\Virtual Machines\<id>.VMRS' … The system cannot find the file specified. (0x80070002)`; no report, so `Remove-VMSavedState` cannot be applied |
| (b) `Set-VHD -ParentPath` on downloaded copies, child in staging, parent in the destination | PASS | `ParentPath` equals the planned path exactly, no `-IgnoreIdMismatch` |
| (c) ancestors pre-placed in `<dest>\Virtual Hard Disks`, leaves in staging, `Compare-VM -Copy … -VhdSourcePath` | FAIL | `Compare-VM : The file '<dest>\Virtual Hard Disks\<base>.vhdx' already exists.` |
| user checkpoint: ancestor in `<dest>\Parents` | refused by design | the backed-up configuration names its parent checkpoint: `Compare-VM` reports `40002: Missing Checkpoint present.`; clearing it needs `Remove-VMSnapshot` on a phantom checkpoint, which throws a NullReferenceException (undocumented), so it is not adopted |
| differencing disk, no user checkpoint: ancestor in `<dest>\Parents`, leaf in staging, bind, `Import-VM -Copy` (W06 continuation) | PASS | 0 incompatibilities; leaf copied to `<dest>\Virtual Hard Disks`, its parent `<dest>\Parents\<base>.vhdx`; staging deleted; boots (heartbeat Ok in 5 s, nested); 3/3 marker SHA-256 match; `fsck.ext4 -n -f` exit 0 |

Decisions that follow (binding):

1. **Layout.** Every ancestor disk is downloaded straight to `<dest>\Parents\<name>`; leaves go to `<staging>\vm\Virtual Hard Disks\`, configuration to `<staging>\vm\Virtual Machines\`. `Import-VM -Copy` copies each leaf into `<dest>\Virtual Hard Disks`.
2. **A VM with any checkpoint is refused at backup time** by the checkpoint method, before any checkpoint is taken (token `hyperv_checkpoint_unsupported:`). The probe counts `Get-VMSnapshot` (required field) and also refuses a VM whose current disk chain contains a checkpoint disk file (`.avhdx` or `.avhd`, for example a hidden checkpoint of another backup product or an unfinished merge). The upload plan refuses the same files as a backstop for a checkpoint created between probe and backup. W05b carries this change (see its lab scenario 3).
3. **Restore refuses** a manifest with `consistencyType: crash` or with any disk node named `.avhdx` or `.avhd`, before any download.
4. **`checkpointCrashConsistentRestorable` stays `false`.** No code path turns it on. W07b shows no fallback checkbox.

---

### Task 1: Kind dispatch and canonical manifest validation

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:451-475` (the anonymous payload struct becomes `hypervRestorePayload` and gains `BackupKind string \`json:"backupKind"\``; manifest bytes parsed once by kind), `:624-641` (`downloadHypervSnapshotManifestChecked` returns the raw bytes too)
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, `exec_hyperv_checkpoint_restore_test.go`

**Interfaces:**
- Produces:
  - `func hypervManifestKind(data []byte) (string, error)` — `"hyperv_checkpoint"` when `backupKind` equals it, `"hyperv_export"` when absent; an unknown `backupKind` or a `checkpointSchemaVersion` above `hyperv.CheckpointSchemaVersion` → `this snapshot was written by a newer Breeze agent (backupKind %q, schema %d); update the agent on this device`.
  - `func execHypervCheckpointRestore(ctx context.Context, p hypervRestorePayload, m *hyperv.CheckpointManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, warnings []string) backupipc.BackupCommandResult` — first statement: `m.Validate(p.SnapshotID)`; refusal `Hyper-V restore: the snapshot manifest is not valid: %s; nothing was restored`.
  - Mismatch copy: `Hyper-V restore: the snapshot is a %s backup but the restore asked for %s; nothing was restored`.
  - Refusals after validation, before any download: `consistencyType: crash` → `Hyper-V restore: snapshot <id> is crash-consistent …`; any disk node named `.avhdx` or `.avhd` → `Hyper-V restore: snapshot <id> … was taken of a VM that had its own checkpoints (disk file "<name>") …`.

- [ ] **Step 1: Write the failing tests**
  - `TestHypervManifestKind` (table): export manifest → export; fixture → checkpoint; `backupKind: "hyperv_future"` → newer-agent error; schema 2 → newer-agent error.
  - `TestExecHypervRestore_KindMismatchRefused`: export manifest + payload `hyperv_checkpoint` → mismatch copy, nothing downloaded; and the reverse.
  - `TestExecHypervRestore_ExportManifestKeepsTodaysPath`: existing `TestExecHypervRestore*` unchanged, plus payload `backupKind: "hyperv_export"` → same result as without it.
  - `TestExecHypervRestore_CheckpointRefusedBeforeAnyIO`: a crash-consistent manifest, and a manifest with an `.avhdx` or `.avhd` disk node, are each refused with the copy above; zero downloads, no directory created, import seams never called.
  - `TestExecHypervRestore_CheckpointManifestValidatedBeforeAnyIO` (table from W05b Task 1's rejects, plus manifest `id` ≠ payload `snapshotId`): the stub provider records zero downloads, no directory is created under the staging base or the destination root, the import seams are never called.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervManifestKind|TestExecHypervRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V restore chooses its reader from the manifest's kind and validates it first (#13228)`

---

### Task 2: Destination folder, preflight and verified split download

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, test file
- Modify: `agent/internal/backup/hyperv/preflight.go:36-50` (add `DefaultVirtualMachinePath`), `preflight_stub.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:24` (seam `hypervImportTargetDir = hyperv.DefaultVirtualMachinePath`, so today's export restore preflights the volume it writes to), `exec_hyperv_staging.go:416-440` (`resolveHypervRestoreStaging` takes a staging size and a destination size instead of `*hypervSnapshotManifest`; the export caller passes `hypervManifestSize(manifest)` for both)

**Interfaces:**
- Consumes: `downloadHypervFile` (`exec_hyperv.go:701`), `integrity.StageAndPublish`, `watchVolumesSpace` (W05b), `resolveHypervRestoreStaging`, `hyperv.NewRestoreDirName` (today's `newRestoreDirName`, `hyperv/vmselect.go:330`, exported).
- Produces:
  - `type checkpointRestorePlan struct { Dest, ParentsDir, VHDDest, StagingTree string; Ancestors, Leaves, Config []hyperv.CheckpointFile }` — leaves = files of attachment leaf nodes; ancestors = other disk files. `ParentsDir` = `<dest>\Parents`; `VHDDest` = `<dest>\Virtual Hard Disks` (where `Import-VM -Copy` puts the leaves); leaves download to `<staging>\vm\Virtual Hard Disks\`, configuration to `<staging>\vm\Virtual Machines\`.
  - `func planCheckpointRestore(m *hyperv.CheckpointManifest, root, dirName, restoreDir string) (checkpointRestorePlan, error)` — paths built only from validated `restorePath` / `sourcePath`; every target re-checked to sit under `ParentsDir` or `StagingTree` after `filepath.Clean`. `dirName` is `breeze-restore-…`; the staging folder is `breeze-hyperv-checkpoint-restore-*`.
  - `func createRestoreDest(dest string) error` — refuses an existing path (as `psCreateRestoreDir` does).
  - Preflight: staging volume needs leaves + config + headroom; destination volume needs all disks (ancestors written there, leaves copied there) + config + headroom; one volume → the sum. Both volumes come from the host's `VirtualMachinePath` through the seam `hypervImportTargetDir = hyperv.DefaultVirtualMachinePath`, which the export restore uses too.
  - `func downloadCheckpointFiles(ctx context.Context, provider providers.BackupProvider, files []hyperv.CheckpointFile, target func(hyperv.CheckpointFile) string, expect *integrity.Expectation) ([]string, error)` — attested → `StageAndPublish` with `{Size, SHA256}`; otherwise download, hash, compare, remove on mismatch; error names the `sourcePath`.

- [ ] **Step 1: Write the failing tests**
  - `TestPlanCheckpointRestore_AncestorsInParentsLeavesInStaging`: a differencing-disk manifest with no user checkpoint → the base under `ParentsDir`; the leaves and the three configuration files under `StagingTree`. The schema fixture's user-checkpoint chain is not restorable and serves only the refusal tests.
  - `TestDownloadCheckpointFiles_VerifiesEveryFileBeforeReparent`: one altered object → error names it; no file of that name remains; the import seam is never called (asserted in Task 4's wiring test).
  - `TestDownloadCheckpointFiles_UnattestedStillChecksHashes`: `expect == nil` and a wrong byte → error.
  - `TestPreflightCheckpointRestore_SplitVolumes`: staging on stub E:, destination root on stub D:; D: short by 1 GiB of all-disk bytes → refusal names D:; E: short of leaves + config → refusal names E:.
  - `TestHypervImportTargetDir_IsTheVirtualMachinePath`: the export restore's destination need is checked on the `VirtualMachinePath` stub, not `VirtualHardDiskPath` (existing export preflight tests updated to the new seam).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestPlanCheckpointRestore|TestDownloadCheckpointFiles|TestPreflightCheckpointRestore|TestHypervImportTargetDir|TestResolveHypervRestoreStaging|TestExecHypervRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): place checkpoint ancestors in the new VM's Parents folder and verify every download; preflight the real import volume (#13228)`

---

### Task 3: Import and finish scripts

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_import.go` (no build tag: params, script builders, parsers), `checkpoint_import_test.go`
- Create: `agent/internal/backup/hyperv/checkpoint_import_windows.go` (runners), `checkpoint_import_stub.go`

**Interfaces:**
- Produces:
  - `type CheckpointImportParams struct { VMName, Dest, ParentsDir, VHDDest, StagingVHD, ConfigPath, OriginalCheckpointType string; Nodes []PlannedNode; Slots []PlannedSlot }`
  - `type PlannedNode struct { NodeID, ParentNodeID, Path string }` (`Path` = where the file is now: `ParentsDir\name` for ancestors, `StagingVHD\name` for leaves)
  - `type PlannedSlot struct { ControllerType string; ControllerNumber, ControllerLocation int; LeafPath string; ExpectedChain []string }` (`ExpectedChain` = leaf to base; `ExpectedChain[0]` is the leaf's copied path under `VHDDest`, `ExpectedChain[1..]` are under `ParentsDir`)
  - `func buildCheckpointImportScript(p CheckpointImportParams) (string, error)` — `$ErrorActionPreference = 'Stop'`, `psRequireVMNameFree`, then:
    1. For each node with a parent: `Set-VHD -Path <node path> -ParentPath <parent path>`; then for each node `(Get-VHD).ParentPath` equals the planned parent path (case-insensitive), else throw naming the node.
    2. `$report = Compare-VM -Path $config -Copy -GenerateNewId -VirtualMachinePath $dest -SnapshotFilePath $dest -SmartPagingFilePath $dest -VhdDestinationPath $vhdDest -VhdSourcePath $stagingVhd`.
    3. For **every** hard disk drive of `$report.VM`: find the planned slot with the same `ControllerType`/`ControllerNumber`/`ControllerLocation`; none → throw; `Set-VMHardDiskDrive -VMHardDiskDrive $d -Path <slot leaf path>`; every planned slot bound exactly once, else throw.
    4. Re-run the compatibility check (`$report.Incompatibilities`); any remaining → throw listing `MessageId: Message`. Incompatibility 40002 (a missing parent checkpoint) throws the script's own message (the snapshot was taken of a VM that had checkpoints) instead of the raw list. The import validator also refuses checkpoint disk files (`.avhdx`, `.avhd`), as a backstop to the manifest refusal.
    5. `$imported = Import-VM -CompatibilityReport $report`; exactly one; print `{"Id": …}`.
  - `func buildCheckpointFinishScript(vmID string, p CheckpointImportParams) (string, error)` — `Get-VM -Id`; rename to `VMName`; for each imported drive: its slot's `ExpectedChain` equals the walk of `Get-VHD` `ParentPath` from the drive's path, element by element (case-insensitive), same length, the leaf under `$vhdDest\` and every other element under `$parentsDir\`, `Test-VHD` true; else throw naming the slot; `Set-VM -CheckpointType <OriginalCheckpointType>` when it is one of `Disabled`, `Production`, `ProductionOnly`, `Standard`; print `{"Id","Name","Path"}` (the shape `parseImportVMOutput` reads).
  - `func buildRemoveImportedVMScript(vmID, dest string) (string, error)` — `Remove-VM -VM (Get-VM -Id $vmId) -Force`, then `Remove-Item -LiteralPath $dest -Recurse -Force`; prints `{"vmRemoved":…,"destRemoved":…}`.
  - `func buildFindVMsUnderScript(dest string) (string, error)` — VMs whose `Path` or `ConfigurationLocation` starts with `$dest\` (recovery).
  - Runners: `ImportCheckpointTree(ctx, p) (vmID string, err error)`, `FinishCheckpointImport(ctx, vmID, p) (*RestoreResult, error)`, `RemoveImportedVM(ctx, vmID, dest) (vmRemoved, destRemoved bool, err error)`, `FindVMsUnder(ctx, dest) ([]string, error)`; all called on a non-cancelled context.

- [ ] **Step 1: Write the failing tests** (script text, all OSes; fixture-derived params)
  - `TestBuildCheckpointImportScript_ReparentsAndVerifiesBeforeCompare`: every `Set-VHD … -ParentPath` and the `ParentPath` comparison appear before `Compare-VM`.
  - `TestBuildCheckpointImportScript_UsesVhdSourcePath`: `-Copy -GenerateNewId`, `-VhdSourcePath`, `-VhdDestinationPath`, `Import-VM -CompatibilityReport`.
  - `TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf`: the loop covers every drive of `$report.VM` (not only incompatible ones); for the fixture's attachments, `SCSI 0:1` → `data.vhdx` and `SCSI 0:2` → `data~<n>.vhdx` (two different files whose original names were both `data.vhdx`); a drive with no planned slot throws.
  - `TestBuildCheckpointImportScript_OtherIncompatibilityFails`, including the own message for 40002 and the refusal of `.avhdx` / `.avhd` files.
  - `TestBuildCheckpointImportScript_NeverMovesOrDeletes`: no `Move-Item`, `Copy-Item`, `Remove-Item`, `Remove-VM` in the import script.
  - `TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph`: the `ExpectedChain` literals for each slot, an element-by-element comparison, a length check, the `StartsWith($vhdDest` check for the leaf and `StartsWith($parentsDir` for the ancestors, `Test-VHD`.
  - `TestBuildCheckpointFinishScript_ResetsCheckpointType`: `'Production'` → `Set-VM … -CheckpointType 'Production'`; unknown → no `Set-VM`.
  - `TestBuildRemoveImportedVMScript_OnlyTheVMAndDest`: `Get-VM -Id`, `Remove-Item -LiteralPath $dest`; nothing else removed.
  - `TestCheckpointImportScripts_QuoteEveryPath`: a name with `'` is `psQuote`d everywhere.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCheckpointImportScript|TestBuildCheckpointFinishScript|TestBuildRemoveImportedVMScript|TestCheckpointImportScripts' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.** There is no saved-state handling: Step 0(a) failed.
- [ ] **Step 4: Run** the same command and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): import a checkpoint tree with every slot bound to its manifest leaf and every chain verified (#13228)`

---

### Task 4: Restore wiring, restore journal and pinned staging

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, test file
- Create: `agent/cmd/breeze-backup/exec_hyperv_restore_journal.go`, `exec_hyperv_restore_journal_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:368-415` (`sweepOrphanedHypervStaging` skips pinned directories), `exec_hyperv_staging.go:494` (start-up: recovery runs in the background after the sweep, Windows only; a deviation from the first plan's "before the sweep", safe because the sweep skips pinned folders)
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:20-27` (seams for the four runners)
- No change to `agent/cmd/breeze-backup/exec_hyperv_checkpoint.go`: `checkpointCrashConsistentRestorable` stays `false` because Step 0(a) failed.

**Interfaces:**
- Consumes: Tasks 1 to 3; `resolveHypervRestoreStaging`, `watchVolumesSpace`, `finishHypervStaging`, `hypervStoppedResult`, `hypervRestoreVMName`, `backup.AcquireFileLock`.
- Produces:
  - `type restoreJournalEntry struct { SnapshotID, Dest, Staging, VMName, VMID, State string; StartedAt time.Time }` (`State` ∈ `prepared`, `imported`, `verified`, `pinned`); file `restore-journal.json` in the checkpoint state folder `<dataDir>/backup/hyperv-checkpoints/`, 0600, temp + rename; per-restore lock `restore-<dirName>.lock` in the same folder, held for the run. The folder follows the same `backup.TrustedStateDir` rules as the W05b journal: never read or written in a folder that is not private to SYSTEM and Administrators; a non-regular journal or lock is refused; a checkpoint restore with an untrusted state folder is refused before anything is downloaded. Each entry carries the import plan so recovery can re-run the finish verification.
  - `func restoreJournalPinned() (map[string]bool, error)` — `Dest` and `Staging` of every entry not `verified`. Both cleaners (`finishHypervStaging` and the start-up sweep) skip pinned folders; if the journal cannot be read they keep every `breeze-hyperv-checkpoint-restore-*` folder (export staging is unaffected).
  - `func recoverRestoreJournal(ctx context.Context) (int, error)` — runs in the background after the sweep (Windows only); for each entry whose lock is obtained: `FindVMsUnder(Dest)`; none → remove `Dest` and `Staging`, drop the entry; one VM → run the finish script's verification; passes → leave the VM (log: a restore completed but was not reported), remove `Staging`, drop the entry; fails → `RemoveImportedVM`; removed → remove `Staging`, drop the entry; else keep `pinned`.
  - `execHypervCheckpointRestore` complete: validate → refuse crash and checkpoint-disk manifests → plan → lock + journal `prepared` → `createRestoreDest` → preflight → staging dir → guard (`watchVolumesSpace` over staging and destination) → downloads → stop guard → stop check (removes `Dest` and staging, drops the entry) → `ImportCheckpointTree` (an import failure searches `<dest>` for a registered VM: none → abandon and remove `Dest` and staging; found → `RemoveImportedVM`; lookup failed → pin) → journal `imported` with `VMID` → `FinishCheckpointImport` → journal `verified` → remove staging → drop the entry → result. Finish failure → `RemoveImportedVM`; both removed → staging removed, entry dropped, error `…; the imported VM was removed`; VM not removed → entry `pinned`, staging kept, error `…; the imported VM %q (%s) could not be removed and still uses files in %s and %s. Remove it in Hyper-V Manager; the agent then cleans up both folders.`
  - vTPM warning when `m.VTPM`: `This VM has a virtual TPM. It starts on the Hyper-V host that took the backup; on another host it starts only if that host trusts the source host's guardian key. Restoring vTPM VMs to another host is not yet certified.`

- [ ] **Step 1: Write the failing tests**
  - `TestExecHypervCheckpointRestore_ImportsAndRemovesStagingAfterVerification`: stubs receive the planned params; order is import → journal `imported` → finish → staging removed → entry dropped; result `completed`.
  - `TestExecHypervCheckpointRestore_BadFileNeverReachesImport`: altered object → failure naming it; import stub not called; `Dest` and staging removed; entry dropped.
  - `TestExecHypervCheckpointRestore_FinishFailureRemovesTheVM`: finish fails, remove succeeds → error says the VM was removed; both folders gone.
  - `TestExecHypervCheckpointRestore_RemoveVMFailurePinsEverything`: finish fails, remove fails → error names the VM and both folders; staging still on disk; entry `pinned`.
  - `TestExecHypervCheckpointRestore_GuardAbortsDownload` and `..._StopDuringDownloadReportsBackupStopped` (W01 shapes).
  - `TestExecHypervCheckpointRestore_VTPMWarning`.
  - `TestSweepOrphanedHypervStaging_SkipsPinnedDirs`: an old `breeze-hyperv-restore-*` dir listed as pinned survives the sweep; an unlisted one is removed.
  - `TestRecoverRestoreJournal_ImportedButUnverified` (table): no VM under `Dest` → both removed; VM verifies → VM kept, staging removed; VM fails verification and is removed → both removed; removal fails → entry `pinned`, nothing removed; lock busy → untouched.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervCheckpointRestore|TestSweepOrphanedHypervStaging|TestRecoverRestoreJournal' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): restore Hyper-V checkpoint snapshots; a registered VM never depends on removable staging (#13228)`

---

### Task 5: Advertise checkpoint capability 1

The write protocol stays 2 (an API that predates it reads an unknown write protocol as 0 and refuses every S3 backup, `apps/api/src/services/backupHelperProtocols.ts:47-51`). The capability is a separate field the API reads only for checkpoint payloads (W05a Task 2).

**Files:**
- Modify: `agent/internal/backupipc/types.go:39` (the `ProtocolInfo` struct: `BackupHypervCheckpointProtocolVersion int \`json:"backupHypervCheckpointProtocolVersion"\``)
- Modify: `agent/cmd/breeze-backup/storage_session.go:52-60` (`printProtocolInfo` sets it from `const hypervCheckpointProtocolVersion = 1` in `exec_hyperv_checkpoint.go`)
- Modify: `agent/internal/heartbeat/heartbeat.go:182-186` (`BackupHypervCheckpointProtocolVersion *int \`json:"backupHypervCheckpointProtocolVersion"\``), `backup_version.go:398-411,475-495` (`setBackupProtocols` sets it with the others, null when unknown; `parseBackupProtocols`: absent → 0, null or negative → whole output unknown, as for the other fields)
- Test: `agent/cmd/breeze-backup/protocol_info_test.go:50-56`, `agent/internal/heartbeat/backup_protocols_test.go`

Helper `--protocol-info` reports `backupHypervCheckpointProtocolVersion: 1`; the heartbeat forwards it as a number, absent = 0, `null` when unknown. This task is added last, after the lab proof below passes.

- [ ] **Step 1: Write the failing tests:** `TestProtocolVersionsThisBuildImplements` expects write `2` (unchanged) and checkpoint `1`; `TestParseBackupProtocols_CheckpointField` (absent → 0; `1` → 1; `null` → unknown); `TestSetBackupProtocols_CheckpointNullWhenUnknown`.
- [ ] **Step 2: Run** `cd agent && go test -race ./cmd/breeze-backup/ ./internal/heartbeat/ -run 'TestProtocolVersionsThisBuildImplements|TestParseBackupProtocols|TestSetBackupProtocols' -v`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd agent && go test -race ./cmd/breeze-backup/ ./internal/heartbeat/ ./internal/backupipc/ ./internal/backup/storagesession/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): advertise the Hyper-V checkpoint capability separately from the write protocol (#13228)`

---

### Task 6: Lab round trip (Sonnet)

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_lab_test.go`

**Interfaces:**
- Produces three lab tests, all driving `hyperv_restore` through `executeCommand`:
  - `TestLabHypervCheckpointRestore`: env `BREEZE_LAB_HV_STORE`, `_SNAPSHOT`, `_RESTORE_NAME`, `_DATA_DIR`, `_STAGING`; optional `_EXPECT=success|refused`, `_EXPECT_ERROR`, `_VM`, `_FAIL_AFTER_IMPORT=1` (a lab-only seam that makes the finish step fail), `_KILL_AFTER_IMPORT=1` (kills the helper right after `Import-VM` registered the VM), `_STOP_AFTER_BOOT=1`. Success: the VM exists, every drive's chain equals the manifest graph (leaf under `Virtual Hard Disks`, ancestors under `Parents`), `Start-VM` reaches heartbeat `Ok*` within 300 s, the checkpoint type equals the manifest's original, no `breeze-hyperv-checkpoint-restore-*` directory remains. With the fail seam: no VM of that name, no destination folder, and the SHA-256 of every disk of the source VM (`_VM`) equals its value before the run.
  - `TestLabHypervCheckpointRestoreRecovery`: env `_DATA_DIR`, `_STAGING`, `_EXPECT_RECOVERY=kept|removed`; optional `_RESTORE_NAME`, `_RECOVERY_FAIL_VERIFY=1` (forces verification to fail). Runs start-up recovery over a journal left by the kill variant.
  - `TestLabHypervExportRestore`: restores a `hyperv_export` snapshot with this build.

- [ ] **Step 1: Write and cross-compile** (`GOOS=windows GOARCH=amd64 go test -c -tags lab …`).
- [ ] **Step 2: Commit** `test(agent): lab round trip of a Hyper-V checkpoint restore (#13228)`

---

## Lab proof (required before merge)

Nested lab host; results carry no host names, and timings are nested, so they show correctness, not speed. Pass condition: restored VM boots to heartbeat, every chain matches the manifest, no staging left, the source VM untouched. All runs go through the agent code (the three lab tests of Task 6).

Required:

1. Linux guest, app-consistent backup, restore, boot, marker and `fsck` check.
2. Windows Server 2022 with SQL Server Express (100,000 rows), app-consistent backup, restore, boot, `DBCC CHECKDB` on every database.
3. Differencing-disk VM (no user checkpoint): restore puts the leaf under `Virtual Hard Disks` and the base under `Parents`; boots; markers match.
4. vTPM VM, same host: restore boots, TPM present; warning in the result.
5. Backup refusals: a VM with a user checkpoint; Linux without `hv_vss_daemon` (`hyperv_checkpoint_consistency`).
6. Restore refusals: a crash-consistent snapshot; a user-checkpoint manifest (crafted by renaming the disk to `.avhdx`); a corrupted object (flipped byte in the stored `.vmcx`): refused naming the file, no VM, no folder left.
7. `BREEZE_LAB_HV_FAIL_AFTER_IMPORT=1`: the imported VM is removed and the source disk SHA-256 is unchanged.
8. `BREEZE_LAB_HV_KILL_AFTER_IMPORT=1`: journal `prepared`, staging kept; start-up recovery verifies and keeps the VM (it then boots); with verification forced to fail it removes the VM and both folders.
9. `hyperv_export` snapshot backed up and restored with this build: boots.

Results (verified, nested):

| Scenario | Result |
|---|---|
| Linux app-consistent backup, restore | boots (heartbeat Ok in 6 s, nested); 3/3 markers match; `fsck` clean |
| Windows Server 2022 + SQL Server Express, app-consistent backup | SQL events 3197 then 3198 on all four databases, 1.1 s apart |
| Same VM, restore | 2m11s (nested); boots; `DBCC CHECKDB` clean on master, model, msdb and w06db; 100,000 rows |
| Differencing-disk VM, restore | leaf under `Virtual Hard Disks`, base under `Parents`; boots; markers match |
| vTPM VM (same host), restore | boots; guest `TpmPresent=True`; warning in the result |
| Backup of a VM with a user checkpoint | refused (`hyperv_checkpoint_unsupported:`) |
| Backup of Linux without `hv_vss_daemon` | refused (`hyperv_checkpoint_consistency`) |
| Restore of a crash-consistent snapshot | refused before any download |
| Restore of a user-checkpoint manifest (disk renamed to `.avhdx`) | refused before any download |
| Restore with a corrupted object (flipped byte in the stored `.vmcx`) | refused naming the file; no VM; no folder left |
| Fail after import | imported VM removed; source disk SHA-256 unchanged |
| Helper killed right after `Import-VM` registered the VM | journal `prepared`, staging kept |
| Start-up recovery after that kill | verified and kept the VM (then booted); with verification forced to fail, removed the VM and both folders |
| `hyperv_export` snapshot backed up and restored with this build | boots |

Not run:

- Old helper against a W05a server: no server in the lab; deferred to W07a's lab proof.
- A second VM with a same-named disk: only the source VM, with its disks at their recorded paths, was present. Review Focus 1 is pinned by the script tests, not by a lab case.

## Execution split and parallelism

Single part (agent), from `main` to `main`, after W05b merges. Can run in parallel with W07a and W07b. Can merge before or after W05a: a W06 helper next to a server without W05a keeps write protocol 2 and its capability field is ignored (the heartbeat schema strips unknown keys, `apps/api/src/routes/agents/schemas.ts:208-589`).

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| 0 | Step 0 (lab) | none committed |
| A | 1 ∥ 3 | `exec_hyperv.go`, `exec_hyperv_checkpoint_restore.go` / `hyperv/checkpoint_import*.go` |
| B | 2 alone | `exec_hyperv_checkpoint_restore.go`, `hyperv/preflight*.go`, `exec_hyperv_preflight.go`, `exec_hyperv_staging.go` |
| C | 4 alone | wiring, restore journal, sweep, seams |
| D | 5 ∥ 6 | `backupipc`, `storage_session.go`, `heartbeat/*`, protocol tests / lab test |

**Sonnet:** Task 6. Opus: Tasks 1 to 5 (Task 5 touches heartbeat parsing that ships to every agent). Task 5 is last in code order: never merge a build that advertises the capability without Tasks 1 to 4.

## Verification before PR

```bash
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/
```

- PR body: Step 0 results (a, b, c and the user-checkpoint row), the crash switch's value (`false`) and why, lab results, the export preflight fix called out as a behaviour change (it may now refuse an export restore whose `VirtualMachinePath` volume is short).

## Decisions made in this plan

1. **The manifest decides the reader;** the payload's kind is a cross-check.
2. **Canonical validation before any I/O;** `configDiskPath` is informational only.
3. **Ancestors go straight to their final folder, `<dest>\Parents`;** `Import-VM -Copy` puts only the leaves into `<dest>\Virtual Hard Disks`. Nothing is relocated after the import, so no file outside the new folder is ever moved and no registered VM depends on staging once verified. (`Virtual Hard Disks` was rejected: `Compare-VM` fails on an existing file there.)
4. **Every slot is bound to its manifest leaf** and every chain is checked node by node against the graph.
5. **Staging and the destination are journaled and pinned** until the VM is verified or removed; both cleaners honour the pin.
6. **The restored VM gets the source VM's original checkpoint type back.**
7. **vTPM VMs restore with a warning** (overview decision 5).
8. **The capability is its own field;** the write protocol stays 2.
9. **The export restore's preflight checks the volume it really writes to** (pre-existing bug, fixed here because the checkpoint path needs the same seam).
10. **A VM with its own checkpoints is refused at backup time, and a crash-consistent or checkpoint-disk manifest is refused at restore.** Neither restores in this wave; `checkpointCrashConsistentRestorable` stays `false`.
11. **Restore recovery runs in the background after the start-up sweep,** not before it; the sweep skips pinned folders, so the order does not matter for safety.
