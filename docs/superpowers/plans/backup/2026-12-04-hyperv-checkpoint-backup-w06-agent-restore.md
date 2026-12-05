---
title: Hyper-V checkpoint backup W06, agent restore and the checkpoint capability
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W06
wave_issue: LanternOps/breeze#13228
depends_on: W05b merged (W05a merged is needed only for lab scenario 8, not for safety)
status: approved, revised after review (2026-12-04)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W06: Agent Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a `hyperv_restore` of a `hyperv_checkpoint` snapshot validates the manifest canonically, places every ancestor disk directly in the new VM's own folder, downloads the leaves and configuration into staging, verifies every file, re-parents and checks each chain against the manifest graph, imports with `Import-VM -Copy -GenerateNewId -VhdSourcePath` with every drive bound to its manifest leaf by controller slot, and proves each imported chain is exactly the graph under the new folder. No registered VM ever depends on staging, and nothing outside the new VM's folder is moved or deleted. `hyperv_export` snapshots restore as today. The helper then advertises checkpoint capability 1.

**Architecture:** `execHypervRestore` reads the manifest bytes once (attestation-checked as today), chooses the reader from the manifest's kind, and refuses a payload `backupKind` that disagrees. The checkpoint reader runs `Validate(p.SnapshotID)` before any path reaches the filesystem or PowerShell. It creates the destination folder `<root>\<dirName>` itself (root = the host's `VirtualMachinePath`), journals it under a per-restore file lock, downloads ancestors to `<dest>\Virtual Hard Disks\<name>` and leaves plus configuration to `<staging>\vm\…`, and hands PowerShell two scripts: **import** (re-parent, verify each chain's parent paths, `Compare-VM`, bind every drive by slot, `Import-VM -CompatibilityReport`, print the new id) and **finish** (rename, verify every imported chain node by node against the graph, reset the checkpoint type). `-Copy` copies the leaves into `<dest>\Virtual Hard Disks`; their parents are already there, so nothing is relocated. A failure after the import removes the VM by id; if that fails the journal pins both folders, and both staging cleaners skip pinned folders until recovery resolves them.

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
- `CheckpointManifest.Validate(p.SnapshotID)` passes before any manifest-derived path is used. `configDiskPath` is never passed to the filesystem or PowerShell.
- Every downloaded file is checked against its manifest `size` and `checksum` **before** any `Set-VHD`, attested or not.
- Ancestors are written only under `<dest>\Virtual Hard Disks`; leaves and configuration only under `<staging>\vm`. No script moves a file; no script removes anything except the VM it imported (by id) and `<dest>` (by literal path).
- Before `Compare-VM`, every child's `ParentPath` equals its parent node's planned path exactly (case-insensitive). After the import, every imported drive's chain equals the manifest graph for its slot, node by node, all under `<dest>\Virtual Hard Disks`, and `Test-VHD` is true.
- Every drive in the compatibility report is bound to the manifest attachment with the same controller slot; a drive with no attachment, or an attachment with no drive, fails the restore.
- Staging is removed only when no VM from this restore is registered, or when the finish script's chain verification passed. Otherwise the journal pins it and both cleaners skip it.
- The restored VM's checkpoint type is set back to the manifest's `originalCheckpointType`.
- A payload `backupKind` that differs from the manifest's kind is refused before any download.
- Capability 1 is advertised in this wave and only once Tasks 1 to 4 are in. The write protocol stays 2.

## Review Focus

1. **A leaf resolved to a same-named disk elsewhere** (the source VM's own disk, another restore's file). Expected: impossible to pass: every slot is bound to its manifest leaf, every chain is compared node by node with the graph. Pinned by Task 3 (`TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf`, `TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph`) and lab scenario 5.
2. **Helper killed right after `Import-VM` registered the VM.** Expected: staging and the destination are pinned by the journal; start-up recovery finds the VM by its path under `<dest>`, verifies or removes it, and only then removes staging. Pinned by Task 4 (`TestRecoverRestoreJournal_ImportedButUnverified`, `TestSweepOrphanedHypervStaging_SkipsPinnedDirs`) and lab scenario 9.
3. **`Remove-VM` fails after a failed verification.** Expected: the VM stays registered with its files; `<dest>` and staging are kept and pinned; the job's error names the VM and the folder. Pinned by Task 4 (`TestExecHypervCheckpointRestore_RemoveVMFailurePinsEverything`).
4. **A crafted manifest path** (`..`, separators, aliases, a disk file whose `sourcePath` differs from its `restorePath`, another snapshot's id). Expected: refused before any download, mkdir or script. Pinned by Task 1 (`TestExecHypervRestore_CheckpointManifestValidatedBeforeAnyIO`).
5. **Destination and staging on different volumes.** Expected: each volume is preflighted for what lands on it. Pinned by Task 2 (`TestPreflightCheckpointRestore_SplitVolumes`).

---

### Step 0: Lab check (before Task 1)

On the lab Hyper-V host with W05b's lab build:

- **(a) Crash-consistent restore.** Take a W05b checkpoint backup with `allowCrashConsistent: true` and `checkpointCrashConsistentRestorable` set true in a local build only (Standard checkpoint, `IsSaved = True`, no `.VMRS` uploaded). Run Tasks 2 to 3's layout and scripts by hand. Record whether `Compare-VM` accepts a configuration whose saved-state file is absent, and if it reports an incompatibility, whether `Remove-VMSavedState -VM $report.VM` lets `Import-VM -CompatibilityReport` succeed and the VM boot. **If it works**, Task 4 changes `checkpointCrashConsistentRestorable`'s initial value to `true` and Task 3 handles that incompatibility. **If not**, it stays `false`, the PR body says so (W07b then skips its checkbox; file a follow-up issue).
- **(b) Re-parent on downloaded copies.** `Set-VHD -Path <child copy> -ParentPath <parent copy>` succeeds without `-IgnoreIdMismatch` on byte-identical copies, with the child in staging and the parent in `<dest>\Virtual Hard Disks`.
- **(c) Parents placed before import.** With ancestors in `<dest>\Virtual Hard Disks` and leaves in staging, `Import-VM -Copy -VhdDestinationPath <dest>\Virtual Hard Disks -VhdSourcePath <staging>\vm\Virtual Hard Disks` copies each leaf into `<dest>\Virtual Hard Disks`, the copy's `ParentPath` is the ancestor in `<dest>`, `Test-VHD` is true, and the VM boots after staging is deleted.

Write the three results into the PR body. If (b) or (c) fails, stop and report: the restore needs another way to place the chain.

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

- [ ] **Step 1: Write the failing tests**
  - `TestHypervManifestKind` (table): export manifest → export; fixture → checkpoint; `backupKind: "hyperv_future"` → newer-agent error; schema 2 → newer-agent error.
  - `TestExecHypervRestore_KindMismatchRefused`: export manifest + payload `hyperv_checkpoint` → mismatch copy, nothing downloaded; and the reverse.
  - `TestExecHypervRestore_ExportManifestKeepsTodaysPath`: existing `TestExecHypervRestore*` unchanged, plus payload `backupKind: "hyperv_export"` → same result as without it.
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
  - `type checkpointRestorePlan struct { Dest, VHDDest, StagingTree string; Ancestors, Leaves, Config []hyperv.CheckpointFile }` — leaves = files of attachment leaf nodes; ancestors = other disk files.
  - `func planCheckpointRestore(m *hyperv.CheckpointManifest, root, dirName, restoreDir string) (checkpointRestorePlan, error)` — paths built only from validated `restorePath` / `sourcePath`; every target re-checked to sit under `Dest` or `StagingTree` after `filepath.Clean`.
  - `func createRestoreDest(dest string) error` — refuses an existing path (as `psCreateRestoreDir` does).
  - Preflight: staging volume needs leaves + config + headroom; destination volume needs all disks (ancestors written there, leaves copied there) + config + headroom; one volume → the sum.
  - `func downloadCheckpointFiles(ctx context.Context, provider providers.BackupProvider, files []hyperv.CheckpointFile, target func(hyperv.CheckpointFile) string, expect *integrity.Expectation) ([]string, error)` — attested → `StageAndPublish` with `{Size, SHA256}`; otherwise download, hash, compare, remove on mismatch; error names the `sourcePath`.

- [ ] **Step 1: Write the failing tests**
  - `TestPlanCheckpointRestore_AncestorsInDestLeavesInStaging`: fixture → `APP01.vhdx` (the only ancestor) under `Dest\Virtual Hard Disks`; the three leaves (`APP01_<guid>.avhdx`, `data.vhdx`, `data~<n>.vhdx`) and three config files under `StagingTree`.
  - `TestDownloadCheckpointFiles_VerifiesEveryFileBeforeReparent`: one altered object → error names it; no file of that name remains; the import seam is never called (asserted in Task 4's wiring test).
  - `TestDownloadCheckpointFiles_UnattestedStillChecksHashes`: `expect == nil` and a wrong byte → error.
  - `TestPreflightCheckpointRestore_SplitVolumes`: staging on stub E:, destination root on stub D:; D: short by 1 GiB of all-disk bytes → refusal names D:; E: short of leaves + config → refusal names E:.
  - `TestHypervImportTargetDir_IsTheVirtualMachinePath`: the export restore's destination need is checked on the `VirtualMachinePath` stub, not `VirtualHardDiskPath` (existing export preflight tests updated to the new seam).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestPlanCheckpointRestore|TestDownloadCheckpointFiles|TestPreflightCheckpointRestore|TestHypervImportTargetDir|TestResolveHypervRestoreStaging|TestExecHypervRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): place checkpoint ancestors in the new VM's folder and verify every download; preflight the real import volume (#13228)`

---

### Task 3: Import and finish scripts

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_import.go` (no build tag: params, script builders, parsers), `checkpoint_import_test.go`
- Create: `agent/internal/backup/hyperv/checkpoint_import_windows.go` (runners), `checkpoint_import_stub.go`

**Interfaces:**
- Produces:
  - `type CheckpointImportParams struct { VMName, Dest, VHDDest, StagingVHD, ConfigPath, OriginalCheckpointType string; Nodes []PlannedNode; Slots []PlannedSlot }`
  - `type PlannedNode struct { NodeID, ParentNodeID, Path string }` (`Path` = where the file is now: `VHDDest\name` for ancestors, `StagingVHD\name` for leaves)
  - `type PlannedSlot struct { ControllerType string; ControllerNumber, ControllerLocation int; LeafPath string; ExpectedChain []string }` (`ExpectedChain` = leaf to base, every element `VHDDest\name`, the leaf's copied path first)
  - `func buildCheckpointImportScript(p CheckpointImportParams) (string, error)` — `$ErrorActionPreference = 'Stop'`, `psRequireVMNameFree`, then:
    1. For each node with a parent: `Set-VHD -Path <node path> -ParentPath <parent path>`; then for each node `(Get-VHD).ParentPath` equals the planned parent path (case-insensitive), else throw naming the node.
    2. `$report = Compare-VM -Path $config -Copy -GenerateNewId -VirtualMachinePath $dest -SnapshotFilePath $dest -SmartPagingFilePath $dest -VhdDestinationPath $vhdDest -VhdSourcePath $stagingVhd`.
    3. For **every** hard disk drive of `$report.VM`: find the planned slot with the same `ControllerType`/`ControllerNumber`/`ControllerLocation`; none → throw; `Set-VMHardDiskDrive -VMHardDiskDrive $d -Path <slot leaf path>`; every planned slot bound exactly once, else throw.
    4. Re-run the compatibility check (`$report.Incompatibilities`); any remaining → throw listing `MessageId: Message`.
    5. `$imported = Import-VM -CompatibilityReport $report`; exactly one; print `{"Id": …}`.
  - `func buildCheckpointFinishScript(vmID string, p CheckpointImportParams) (string, error)` — `Get-VM -Id`; rename to `VMName`; for each imported drive: its slot's `ExpectedChain` equals the walk of `Get-VHD` `ParentPath` from the drive's path, element by element (case-insensitive), same length, every element under `$vhdDest\`, `Test-VHD` true; else throw naming the slot; `Set-VM -CheckpointType <OriginalCheckpointType>` when it is one of `Disabled`, `Production`, `ProductionOnly`, `Standard`; print `{"Id","Name","Path"}` (the shape `parseImportVMOutput` reads).
  - `func buildRemoveImportedVMScript(vmID, dest string) (string, error)` — `Remove-VM -VM (Get-VM -Id $vmId) -Force`, then `Remove-Item -LiteralPath $dest -Recurse -Force`; prints `{"vmRemoved":…,"destRemoved":…}`.
  - `func buildFindVMsUnderScript(dest string) (string, error)` — VMs whose `Path` or `ConfigurationLocation` starts with `$dest\` (recovery).
  - Runners: `ImportCheckpointTree(ctx, p) (vmID string, err error)`, `FinishCheckpointImport(ctx, vmID, p) (*RestoreResult, error)`, `RemoveImportedVM(ctx, vmID, dest) (vmRemoved, destRemoved bool, err error)`, `FindVMsUnder(ctx, dest) ([]string, error)`; all called on a non-cancelled context.

- [ ] **Step 1: Write the failing tests** (script text, all OSes; fixture-derived params)
  - `TestBuildCheckpointImportScript_ReparentsAndVerifiesBeforeCompare`: every `Set-VHD … -ParentPath` and the `ParentPath` comparison appear before `Compare-VM`.
  - `TestBuildCheckpointImportScript_UsesVhdSourcePath`: `-Copy -GenerateNewId`, `-VhdSourcePath`, `-VhdDestinationPath`, `Import-VM -CompatibilityReport`.
  - `TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf`: the loop covers every drive of `$report.VM` (not only incompatible ones); for the fixture, `SCSI 0:0` → `APP01_<guid>.avhdx`, `SCSI 0:1` → `data.vhdx` and `SCSI 0:2` → `data~<n>.vhdx` (two different files whose original names were both `data.vhdx`); a drive with no planned slot throws.
  - `TestBuildCheckpointImportScript_OtherIncompatibilityFails`.
  - `TestBuildCheckpointImportScript_NeverMovesOrDeletes`: no `Move-Item`, `Copy-Item`, `Remove-Item`, `Remove-VM` in the import script.
  - `TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph`: the `ExpectedChain` literals for each slot, an element-by-element comparison, a length check, the `StartsWith($vhdDest` check, `Test-VHD`.
  - `TestBuildCheckpointFinishScript_ResetsCheckpointType`: `'Production'` → `Set-VM … -CheckpointType 'Production'`; unknown → no `Set-VM`.
  - `TestBuildRemoveImportedVMScript_OnlyTheVMAndDest`: `Get-VM -Id`, `Remove-Item -LiteralPath $dest`; nothing else removed.
  - `TestCheckpointImportScripts_QuoteEveryPath`: a name with `'` is `psQuote`d everywhere.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCheckpointImportScript|TestBuildCheckpointFinishScript|TestBuildRemoveImportedVMScript|TestCheckpointImportScripts' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces; fold in Step 0(a)'s saved-state handling if it passed.**
- [ ] **Step 4: Run** the same command and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): import a checkpoint tree with every slot bound to its manifest leaf and every chain verified (#13228)`

---

### Task 4: Restore wiring, restore journal and pinned staging

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, test file
- Create: `agent/cmd/breeze-backup/exec_hyperv_restore_journal.go`, `exec_hyperv_restore_journal_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:368-415` (`sweepOrphanedHypervStaging` skips pinned directories), `exec_hyperv_staging.go:494` (start-up: recovery runs before the sweep)
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:20-27` (seams for the four runners)
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint.go` (`checkpointCrashConsistentRestorable` per Step 0(a))

**Interfaces:**
- Consumes: Tasks 1 to 3; `resolveHypervRestoreStaging`, `watchVolumesSpace`, `finishHypervStaging`, `hypervStoppedResult`, `hypervRestoreVMName`, `backup.AcquireFileLock`.
- Produces:
  - `type restoreJournalEntry struct { SnapshotID, Dest, Staging, VMName, VMID, State string; StartedAt time.Time }` (`State` ∈ `prepared`, `imported`, `verified`, `pinned`); path `filepath.Join(config.GetDataDir(), "backup", "hyperv-restore-journal.json")`, 0600, temp + rename; lock per entry `hyperv-restore-<dirName>.lock` held for the run.
  - `func restoreJournalPinned() (map[string]bool, error)` — `Dest` and `Staging` of every entry not `verified`.
  - `func recoverRestoreJournal(ctx context.Context) (int, error)` — for each entry whose lock is obtained: `FindVMsUnder(Dest)`; none → remove `Dest` and `Staging`, drop the entry; one VM → run the finish script's verification; passes → leave the VM (log: a restore completed but was not reported), remove `Staging`, drop the entry; fails → `RemoveImportedVM`; removed → remove `Staging`, drop the entry; else keep `pinned`.
  - `execHypervCheckpointRestore` complete: validate → plan → lock + journal `prepared` → `createRestoreDest` → preflight → staging dir → guard (`watchVolumesSpace` over staging and destination) → downloads → stop guard → stop check (removes `Dest` and staging, drops the entry) → `ImportCheckpointTree` → journal `imported` with `VMID` → `FinishCheckpointImport` → journal `verified` → remove staging → drop the entry → result. Finish failure → `RemoveImportedVM`; both removed → staging removed, entry dropped, error `…; the imported VM was removed`; VM not removed → entry `pinned`, staging kept, error `…; the imported VM %q (%s) could not be removed and still uses files in %s and %s. Remove it in Hyper-V Manager; the agent then cleans up both folders.`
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
- Produces: `TestLabHypervCheckpointRestore` — env `BREEZE_LAB_HV_SNAPSHOT`, `BREEZE_LAB_HV_RESTORE_NAME`, optional `BREEZE_LAB_HV_FAIL_AFTER_IMPORT=1` (a lab-only seam that makes the finish step fail); runs `hyperv_restore` through `executeCommand` with `backupKind: "hyperv_checkpoint"`. Success: the VM exists, every drive's chain equals the manifest graph under its folder, `Start-VM` reaches heartbeat `Ok*` within 300 s, the checkpoint type equals the manifest's original, no `breeze-hyperv-restore-*` directory remains. With the fail seam: no VM of that name, no destination folder, and the SHA-256 of every disk of the source VM (`BREEZE_LAB_HV_VM`) equals its value before the run.

- [ ] **Step 1: Write and cross-compile** (`GOOS=windows GOARCH=amd64 go test -c -tags lab …`).
- [ ] **Step 2: Commit** `test(agent): lab round trip of a Hyper-V checkpoint restore (#13228)`

---

## Lab proof (required before merge)

Same lab host; record results without host names. Pass condition: restored VM boots to heartbeat, every chain matches the manifest under its folder, no staging left, the source VM untouched.

1. **Windows + SQL** (W05b scenario 1's snapshot): restore boots; attach the database files and run `DBCC CHECKDB` (clean).
2. **User checkpoint chain of two** (W05b scenario 3): restore boots; the restored VM has no checkpoints; its disk is a chain of **three** files (the copied leaf and two ancestors), all under the new folder.
3. **Linux guest** (Secure Boot with the Microsoft UEFI CA template): restore boots (#13219's path B is not used).
4. **vTPM VM, same host:** restore boots, TPM present; warning in the result.
5. **Original VM still present, disks at their recorded paths, and a second VM with a disk of the same file name:** the restore's chains point only at files in the new folder.
6. **Corrupted object** (flip a byte in the local store): refused naming the file; no VM created; no destination folder left.
7. **`hyperv_export` snapshot restored with this build:** today's lab cell passes; its preflight now checks the `VirtualMachinePath` volume.
8. **Old helper:** with the last release's helper and a server with W05a, a checkpoint restore is refused with the update-the-agent message (if W05a is not deployed on the lab server yet, record as deferred to W07a's lab proof).
9. **Crash after registration:** `BREEZE_LAB_HV_FAIL_AFTER_IMPORT` variant that kills the helper instead of failing; restart → recovery verifies and keeps the VM, or removes it; staging removed only after that (helper log).
10. **Rollback leaves the source untouched:** `BREEZE_LAB_HV_FAIL_AFTER_IMPORT=1` → the lab test's source-hash assertion passes.

## Execution split and parallelism

Single part (agent), from `main` to `main`, after W05b merges. Can run in parallel with W07a and W07b. Can merge before or after W05a: a W06 helper next to a server without W05a keeps write protocol 2 and its capability field is ignored (the heartbeat schema strips unknown keys, `apps/api/src/routes/agents/schemas.ts:208-589`).

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| 0 | Step 0 (lab) | none committed |
| A | 1 ∥ 3 | `exec_hyperv.go`, `exec_hyperv_checkpoint_restore.go` / `hyperv/checkpoint_import*.go` |
| B | 2 alone | `exec_hyperv_checkpoint_restore.go`, `hyperv/preflight*.go`, `exec_hyperv_preflight.go`, `exec_hyperv_staging.go` |
| C | 4 alone | wiring, restore journal, sweep, seams, the crash switch |
| D | 5 ∥ 6 | `backupipc`, `storage_session.go`, `heartbeat/*`, protocol tests / lab test |

**Sonnet:** Task 6. Opus: Tasks 1 to 5 (Task 5 touches heartbeat parsing that ships to every agent). Task 5 is last in code order: never merge a build that advertises the capability without Tasks 1 to 4.

## Verification before PR

```bash
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/
```

- PR body: Step 0 results (a, b, c), the crash switch's value and why, lab results, the export preflight fix called out as a behaviour change (it may now refuse an export restore whose `VirtualMachinePath` volume is short).

## Decisions made in this plan

1. **The manifest decides the reader;** the payload's kind is a cross-check.
2. **Canonical validation before any I/O;** `configDiskPath` is informational only.
3. **Ancestors go straight to their final folder;** nothing is relocated after the import, so no file outside the new folder is ever moved and no registered VM depends on staging once verified.
4. **Every slot is bound to its manifest leaf** and every chain is checked node by node against the graph.
5. **Staging and the destination are journaled and pinned** until the VM is verified or removed; both cleaners honour the pin.
6. **The restored VM gets the source VM's original checkpoint type back.**
7. **vTPM VMs restore with a warning** (overview decision 5).
8. **The capability is its own field;** the write protocol stays 2.
9. **The export restore's preflight checks the volume it really writes to** (pre-existing bug, fixed here because the checkpoint path needs the same seam).
