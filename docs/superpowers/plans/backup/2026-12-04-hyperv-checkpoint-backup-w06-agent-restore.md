---
title: Hyper-V checkpoint backup W06, agent restore and write protocol 3
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W06
depends_on: W05a merged (server reads write protocol 3), W05b merged
status: drafted
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W06: Agent Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a `hyperv_restore` of a `hyperv_checkpoint` snapshot downloads the snapshot into an export-shaped tree, verifies every file, re-parents the chains, imports with `Import-VM -Copy -GenerateNewId` and `-VhdSourcePath`, moves every ancestor under the new VM's folder and proves each chain resolves there before staging is removed. `hyperv_export` snapshots restore exactly as today. The helper then reports write protocol 3.

**Architecture:** `execHypervRestore` reads the manifest bytes once (attestation-checked as today), decides the kind from the manifest (`backupKind` present → checkpoint reader; absent → today's export reader), and refuses a payload `backupKind` that disagrees. The checkpoint reader validates the graph (W05b's `Validate`), resolves staging and runs the W01 guard as today, downloads each file to `<restoreDir>\vm\<restorePath>` with a size and SHA-256 check, then hands one PowerShell script the tree: re-parent, `Compare-VM` with `-VhdSourcePath`, re-point any disk the report cannot find by controller slot, `Import-VM -CompatibilityReport`, rename by id, relocate ancestors into the destination, verify, reset the checkpoint type. A failure after the import removes the imported VM and its folder.

**Tech Stack:** Go 1.26, PowerShell 5.1 Hyper-V module, existing `integrity` and staging code.

**Spec:** spec Part 4; spike Q2 (path A) and condition 5; overview "Shared contract".

**Baseline:** `main` with W05a and W05b merged. Step 0: rebase; confirm `grep -n "WriteProtocolVersion = 2" agent/internal/backup/storagesession/descriptor.go` and `grep -n "HYPERV_CHECKPOINT: 3" apps/api/src/services/backupHelperProtocols.ts` both hit. If the second does not, stop: the server change must land first.

## No migration

Agent only.

## Global Constraints

- `hyperv_export` manifests take today's path, byte for byte (`exec_hyperv.go:451-531`).
- Every downloaded file is checked against its manifest `size` and `checksum` **before** any `Set-VHD`, attested or not (v1 checksums are mandatory).
- `Import-VM -Copy -GenerateNewId` with `-VhdSourcePath <tree>\Virtual Hard Disks` and the destination flags of today's script (`restore_identity.go:121-127`).
- Staging is removed only after every imported chain resolves under the destination; a failure after the import removes the imported VM (by its new id) and its folder.
- The restored VM's checkpoint type is set back to the manifest's `originalCheckpointType`.
- A payload `backupKind` that differs from the manifest's kind is refused before any download.
- Write protocol 3 is advertised in this wave and only once Tasks 1 to 4 are in.

## Review Focus

1. **A re-parented child whose parent is missing at import** (a renamed collision, a shared base). Expected: `Compare-VM` 40010 re-pointed by controller slot; any other incompatibility fails with the list. Pinned by Task 3 (`TestBuildCheckpointImportScript_RepointsMissingDiskBySlot`, `..._OtherIncompatibilityFails`).
2. **An imported leaf still pointing into staging** (spike: `-Copy` copies only the leaf). Expected: ancestors moved under `$dest\Virtual Hard Disks`, children re-parented, every chain path verified under `$dest`, else the import is undone. Pinned by Task 3 (`TestBuildCheckpointImportScript_UsesVhdSourcePathAndRelocatesChains`) and lab scenario 2.
3. **Two attachments sharing one base.** Expected: the base moves once and both children are re-parented to it. Pinned by Task 3 (`..._SharedBaseMovedOnce`).
4. **A corrupt or swapped object in storage.** Expected: refused before re-parenting, naming the file. Pinned by Task 2 (`TestRestoreCheckpointTree_VerifiesEveryFileBeforeReparent`).
5. **An export snapshot restored by this helper with a payload saying `hyperv_checkpoint`** (or the reverse). Expected: refused before download. Pinned by Task 1 (`TestExecHypervRestore_KindMismatchRefused`).

---

### Step 0: Lab check (before Task 1)

On the lab Hyper-V host with W05b's lab build:

- **(a) Crash-consistent restore.** Take a W05b checkpoint backup of a running VM with `consistencyType: crash` (Standard checkpoint, `IsSaved = True`, `.VMRS` not uploaded; set `checkpointCrashConsistentRestorable` true in a local build only). Lay out the tree as Task 2 does and run Task 3's script. Record whether `Compare-VM` accepts a configuration whose saved state file is absent, and if it reports an incompatibility, whether removing the saved state from `$report.VM` (`Remove-VMSavedState -VM $report.VM`) lets `Import-VM -CompatibilityReport` succeed and the VM boot. **If it works**, Task 4 changes `checkpointCrashConsistentRestorable`'s initial value to `true` and handles that incompatibility in Task 3's script. **If not**, the constant stays `false`, and the PR body says so (W07b then skips its checkbox; file a follow-up issue).
- **(b) Re-parent on downloaded copies.** `Set-VHD -Path <child copy> -ParentPath <parent copy>` succeeds without `-IgnoreIdMismatch` on byte-identical copies.
- **(c) Relocation.** After `Import-VM -Copy`, `Move-Item` of an ancestor into `$dest\Virtual Hard Disks` then `Set-VHD -ParentPath` on the imported child leaves `Test-VHD` true for the chain and the VM boots.

Write the three results into the PR body. If (b) or (c) fails, stop and report: the restore design needs another way to place the chain (merge after download was the alternative considered).

---

### Task 1: Kind dispatch and checkpoint manifest reading

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:451-475` (the anonymous payload struct becomes `hypervRestorePayload` and gains `BackupKind string \`json:"backupKind"\``; manifest read split so the bytes are parsed once by kind), `:624-641` (`downloadHypervSnapshotManifestChecked` returns the raw bytes too)
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, `exec_hyperv_checkpoint_restore_test.go`

**Interfaces:**
- Produces:
  - `func hypervManifestKind(data []byte) (string, error)` — `"hyperv_checkpoint"` when the JSON has `backupKind` equal to it, `"hyperv_export"` when it has none; an unknown `backupKind` or a `checkpointSchemaVersion` above `hyperv.CheckpointSchemaVersion` → error `this snapshot was written by a newer Breeze agent (backupKind %q, schema %d); update the agent on this device`.
  - `func execHypervCheckpointRestore(ctx context.Context, p hypervRestorePayload, m *hyperv.CheckpointManifest, provider providers.BackupProvider, mgr *backup.BackupManager, expect *integrity.Expectation, warnings []string) backupipc.BackupCommandResult` (Tasks 2 to 4 fill it).
  - Mismatch copy: `Hyper-V restore: the snapshot is a %s backup but the restore asked for %s; nothing was restored`.

- [ ] **Step 1: Write the failing tests**
  - `TestHypervManifestKind` (table): export manifest → export; fixture → checkpoint; `backupKind: "hyperv_future"` → newer-agent error; schema 2 → newer-agent error.
  - `TestExecHypervRestore_KindMismatchRefused`: export manifest + payload `hyperv_checkpoint` → mismatch copy, nothing downloaded; and the reverse.
  - `TestExecHypervRestore_ExportManifestKeepsTodaysPath`: the existing restore tests run unchanged (run `TestExecHypervRestore`), plus one with payload `backupKind: "hyperv_export"` → same result as without it.
  - `TestExecHypervRestore_InvalidCheckpointManifestRefused`: fixture with a cycle → refused with the validator's message, nothing downloaded.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervManifestKind|TestExecHypervRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V restore chooses its reader from the manifest's kind (#<wave>)`

---

### Task 2: Verified tree download

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, test file
- Modify: `agent/cmd/breeze-backup/exec_hyperv_staging.go:416` (`resolveHypervRestoreStaging` takes a size and a description instead of `*hypervSnapshotManifest`; the export caller passes `hypervManifestSize(manifest)`)

**Interfaces:**
- Consumes: `downloadHypervFile` (`exec_hyperv.go:701`), `integrity.StageAndPublish`, `watchStagingSpace`, `resolveHypervRestoreStaging`.
- Produces:
  - `const checkpointTreeDir = "vm"`
  - `func restoreCheckpointTree(ctx context.Context, provider providers.BackupProvider, m *hyperv.CheckpointManifest, restoreDir string, expect *integrity.Expectation) (treeRoot string, warnings []string, err error)` — `PrepareDownloads` for every key; per file: target `restoreDir\vm\<sourcePath>` (under-root check as today), attested → `StageAndPublish` with `{Size, SHA256}`; otherwise download then hash and compare, removing the file on mismatch. Error names the `sourcePath`.

- [ ] **Step 1: Write the failing tests**
  - `TestRestoreCheckpointTree_LaysOutTheExportShape`: fixture-shaped manifest over a local provider → files at `vm/Virtual Machines/<id>.vmcx` and `vm/Virtual Hard Disks/...`.
  - `TestRestoreCheckpointTree_VerifiesEveryFileBeforeReparent`: one stored disk altered → error names it; no file of that name remains in the tree; (the import seam is never called — asserted in Task 4's wiring test).
  - `TestRestoreCheckpointTree_UnattestedStillChecksHashes`: `expect == nil` and a wrong byte → error.
  - `TestResolveHypervRestoreStaging_TakesASize`: the export restore tests stay green.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestRestoreCheckpointTree|TestResolveHypervRestoreStaging|TestExecHypervRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): download a checkpoint snapshot into a verified export-shaped tree (#<wave>)`

---

### Task 3: Re-parent, import and relocate (PowerShell)

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_import.go` (no build tag: params, script builder, parser), `checkpoint_import_test.go`
- Create: `agent/internal/backup/hyperv/checkpoint_import_windows.go` (`ImportCheckpointTree`), `checkpoint_import_stub.go`

**Interfaces:**
- Produces:
  - `type CheckpointImportParams struct { TreeRoot, VMName, RestoreRoot, DirName, OriginalCheckpointType string; Disks []CheckpointDisk; Attachments []CheckpointAttachment; ConfigPath string }`
  - `func buildCheckpointImportScript(p CheckpointImportParams) (string, error)` — one script, `$ErrorActionPreference = 'Stop'`, in this order:
    1. `psRequireVMNameFree`, `psCreateRestoreDir` (`vmselect.go:26-37`).
    2. For each node with a parent: `Set-VHD -Path <tree child> -ParentPath <tree parent>`; then `Test-VHD` on every leaf; failure → throw naming the node.
    3. `$report = Compare-VM -Path $config -Copy -GenerateNewId -VirtualMachinePath $dest -SnapshotFilePath $dest -SmartPagingFilePath $dest -VhdDestinationPath $vhdDest -VhdSourcePath $treeVhd`; for each incompatibility with `MessageId 40010` whose `Source` is a hard disk drive, find the attachment with the same `ControllerType`/`ControllerNumber`/`ControllerLocation` and `Set-VMHardDiskDrive -VMHardDiskDrive $inc.Source -Path <tree path of its leaf>`; any other incompatibility → throw listing `MessageId: Message` for each.
    4. `$imported = Import-VM -CompatibilityReport $report`; exactly one; rename by id (as `buildImportVMScript`).
    5. Relocate: for each imported drive, walk `Get-VHD` `ParentPath`; each ancestor outside `$dest` is moved once (a map by full path, case-insensitive) to `$vhdDest\<name>` (collision → `<stem>~<n><ext>`) and the child in `$dest` re-parented to it.
    6. Verify: every path of every chain starts with `$dest\` (case-insensitive) and `Test-VHD` is true; else throw.
    7. `Set-VM -VM $vm -CheckpointType <OriginalCheckpointType>` when it is one of `Disabled`, `Production`, `ProductionOnly`, `Standard`.
    8. Any throw after step 4: `Remove-VM -VM (Get-VM -Id $vmId) -Force`, remove `$dest`, rethrow with `the imported VM was removed` appended.
    9. Print `{"Id","Name","Path"}` (the shape `parseImportVMOutput` reads).
  - `func ImportCheckpointTree(ctx context.Context, p CheckpointImportParams) (*RestoreResult, error)` with timeout 0 (ctx only; the caller passes a non-cancelled context: an import is never interrupted, as today).

- [ ] **Step 1: Write the failing tests** (script text assertions, all OSes; fixture-derived params)
  - `TestBuildCheckpointImportScript_UsesVhdSourcePathAndRelocatesChains`: contains `-VhdSourcePath`, `-Copy -GenerateNewId`, `Import-VM -CompatibilityReport`, the relocation loop, the `StartsWith($dest` check, `Test-VHD`.
  - `TestBuildCheckpointImportScript_ReparentsBeforeCompare`: every `Set-VHD -Path … -ParentPath` appears before `Compare-VM`.
  - `TestBuildCheckpointImportScript_RepointsMissingDiskBySlot`: for the fixture's renamed `data~2.vhdx` the script maps `SCSI 0:1` to its tree path.
  - `TestBuildCheckpointImportScript_OtherIncompatibilityFails`: a `throw` lists non-40010 incompatibilities.
  - `TestBuildCheckpointImportScript_SharedBaseMovedOnce`: params with two leaves on one base → the move map is keyed by path.
  - `TestBuildCheckpointImportScript_UndoesImportOnFailure`: `Remove-VM` by id and `Remove-Item -LiteralPath $dest` in the catch after step 4.
  - `TestBuildCheckpointImportScript_ResetsCheckpointType`: `Set-VM … -CheckpointType 'Production'` for `OriginalCheckpointType: "Production"`; an unknown value → no `Set-VM` line.
  - `TestBuildCheckpointImportScript_QuotesEveryPath`: a name with `'` is `psQuote`d everywhere.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCheckpointImportScript' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces; fold in Step 0(a)'s saved-state handling if it passed.**
- [ ] **Step 4: Run** the same command and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): import a checkpoint tree with -VhdSourcePath and relocate its chains under the new VM (#<wave>)`

---

### Task 4: Restore wiring

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_restore.go`, test file
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:20-27` (seam `importCheckpointTree = hyperv.ImportCheckpointTree`)
- Modify: `agent/cmd/breeze-backup/exec_hyperv_checkpoint.go` (`checkpointCrashConsistentRestorable` per Step 0(a))

**Interfaces:**
- Consumes: Tasks 1 to 3; `resolveHypervRestoreStaging`, `watchStagingSpace`, `finishHypervStaging`, `hypervStoppedResult`, `hypervRestoreVMName`.
- Produces: `execHypervCheckpointRestore` complete: staging for `m.Size` → guard over the download only → `restoreCheckpointTree` → stop guard → stop check → `importCheckpointTree` on `context.WithoutCancel(ctx)` → result with warnings. vTPM warning when `m.VTPM`: `This VM has a virtual TPM. It starts on the Hyper-V host that took the backup; on another host it starts only if that host trusts the source host's guardian key. Restoring vTPM VMs to another host is not yet certified.`

- [ ] **Step 1: Write the failing tests**
  - `TestExecHypervCheckpointRestore_ImportsTheTreeAndRemovesStaging`: stubbed import receives `TreeRoot` under the staging dir, `ConfigPath` = the vmcx, the manifest's disks and attachments, `OriginalCheckpointType`; staging gone afterwards; result `Status: completed`.
  - `TestExecHypervCheckpointRestore_BadFileNeverReachesImport`: altered object → failure naming it; import stub not called; staging gone.
  - `TestExecHypervCheckpointRestore_GuardAbortsDownload` and `..._StopDuringDownloadReportsBackupStopped` (W01 shapes).
  - `TestExecHypervCheckpointRestore_VTPMWarning`.
  - `TestExecHypervCheckpointRestore_ImportFailureKeepsNoStaging`: import stub fails → error returned, staging removed (the script already removed the VM).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervCheckpointRestore' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): restore Hyper-V checkpoint snapshots (#<wave>)`

---

### Task 5: Advertise write protocol 3 (Sonnet)

**Files:**
- Modify: `agent/internal/backup/storagesession/descriptor.go:46-58` (`WriteProtocolVersion = 3`; comment: 3 = also takes checkpoint-based Hyper-V backups (`backupMethod: "checkpoint"`) and restores `hyperv_checkpoint` snapshots; release order as for 2)
- Test: `agent/cmd/breeze-backup/protocol_info_test.go:50-56`, `agent/internal/heartbeat/backup_protocols_test.go` only if it pins 2

- [ ] **Step 1: Change the expectation** in `TestProtocolVersionsThisBuildImplements` to `WriteProtocolVersion == 3`.
- [ ] **Step 2: Run** `cd agent && go test -race ./cmd/breeze-backup/ -run TestProtocolVersionsThisBuildImplements -v`. Expected: FAIL (2).
- [ ] **Step 3: Bump the constant and its comment.**
- [ ] **Step 4: Run** `cd agent && go test -race ./cmd/breeze-backup/ ./internal/heartbeat/ ./internal/backup/storagesession/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): report write protocol 3 for Hyper-V checkpoint backups (#<wave>)`

---

### Task 6: Lab round trip (Sonnet)

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_lab_test.go`

**Interfaces:**
- Produces: `TestLabHypervCheckpointRestore` — env `BREEZE_LAB_HV_SNAPSHOT` (a snapshot id in `BREEZE_LAB_HV_STORE`, from `TestLabHypervCheckpointBackup`), `BREEZE_LAB_HV_RESTORE_NAME`; runs `hyperv_restore` through `executeCommand` with `backupKind: "hyperv_checkpoint"`; asserts the VM exists, every drive's chain is under its folder (`Get-VHD` walk), `Start-VM` reaches heartbeat `Ok*` within 300 s, the checkpoint type equals the manifest's original, and no `breeze-hyperv-restore-*` directory remains. Leaves the VM for inspection; removal is a manual step.

- [ ] **Step 1: Write and cross-compile** (`GOOS=windows GOARCH=amd64 go test -c -tags lab …`).
- [ ] **Step 2: Commit** `test(agent): lab round trip of a Hyper-V checkpoint restore (#<wave>)`

---

## Lab proof (required before merge)

Same lab host; record results without host names. Pass condition: restored VM boots to heartbeat, every chain under its folder, no staging left, the source VM untouched.

1. **Windows + SQL** (W05b scenario 1's snapshot): restore boots; attach the database files and run `DBCC CHECKDB` (clean).
2. **User checkpoint chain of two** (W05b scenario 3): restore boots; the restored VM has no checkpoints; its disk is a chain of four files, all under the new folder.
3. **Linux guest** (Secure Boot with the Microsoft UEFI CA template): restore boots (#13219's path B is not used).
4. **vTPM VM, same host:** restore boots, TPM present; warning in the result.
5. **Original VM still present with its disks at their recorded paths:** the restore uses the downloaded files (check the imported chain paths), not the originals.
6. **Corrupted object** (flip a byte in the local store): refused naming the file; no VM created.
7. **`hyperv_export` snapshot restored with this build:** unchanged behaviour (today's lab cell).
8. **Old helper:** with the last release's helper (write protocol 2), the server refuses a checkpoint restore (needs W05a and a server build; run with W07a if available, else record as deferred to W07a's lab proof).

## Execution split and parallelism

Single part (agent), from `main` to `main`, after W05a and W05b merge. Can run in parallel with W07a and W07b.

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| 0 | Step 0 (lab) | none committed |
| A | 1 ∥ 3 | `exec_hyperv.go`, `exec_hyperv_checkpoint_restore.go` / `hyperv/checkpoint_import*.go` |
| B | 2 alone | `exec_hyperv_checkpoint_restore.go`, `exec_hyperv_staging.go` |
| C | 4 alone | wiring, seam, the crash constant |
| D | 5 ∥ 6 | `descriptor.go`, `protocol_info_test.go` / lab test |

**Sonnet:** Tasks 5 and 6. Opus: Tasks 1 to 4. Task 5 is last in code order: never merge a build that reports 3 without Tasks 1 to 4.

## Verification before PR

```bash
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/
```

- PR body: Step 0 results (a, b, c), the crash constant's value and why, lab results, and the release-order line: "requires the server change from W05a (merged in <PR>)".

## Decisions made in this plan

1. **The manifest decides the reader;** the payload's kind is a cross-check, not the switch.
2. **Hashes are always checked before re-parenting**, attested or not.
3. **Collision-renamed leaves are re-pointed by controller slot** from the compatibility report, never by file name.
4. **Ancestors are moved, not copied,** into the new VM's folder after the import; the staging tree is deleted next anyway.
5. **A failed relocation or verification undoes the import** (removes the VM just created), so a restore never leaves a VM whose disks point into a deleted staging folder.
6. **The restored VM gets the source VM's original checkpoint type back.**
7. **vTPM VMs restore with a warning**, not a refusal (overview decision 5).
