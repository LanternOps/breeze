---
title: Hyper-V checkpoint backup W05b, agent backup engine (dark)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W05b (agent part; W05a is the API part)
wave_issue: LanternOps/breeze#13227
depends_on: main (copies the W05a fixture verbatim)
status: approved, revised after review (2026-12-04); revised after the W06 lab (2026-12-05)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W05b: Agent Backup Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a `hyperv_backup` with `backupMethod: "checkpoint"` takes a `ProductionOnly` checkpoint of the VM, uploads the checkpoint's disks with their whole parent chain and the checkpoint's own configuration files straight from the host's volumes, publishes an attested v1 manifest, and deletes the checkpoint. It refuses unsupported VMs up front, guards the volumes the differencing disks grow on, never deletes a checkpoint it cannot prove it created, and never leaves its own checkpoint behind for long. Dark: the helper does not advertise the checkpoint capability (W06 does), so no server dispatches it.

**Architecture:** Pure script builders and parsers in `agent/internal/backup/hyperv` (no build tag, tested on every OS) drive PowerShell through `runPSContext`; Windows-only runners sit behind seams. After resolving the VM once by exact name, every script addresses it by VM id. Ownership of a backup checkpoint is proven by a per-host journal: a create intent written before `Checkpoint-VM`, then the checkpoint's GUID. Liveness of the run that owns an entry is an operating-system file lock per VM (the `LockFileEx` pattern of `internal/backup/journal_lock_windows.go:11`), never a PID. The command composes: lock → sweep own leftovers → probe → refusals → preflight → intent → create → capture → guard → in-place uploads → manifest → attest → delete → merge wait → journal clear. Uploads use `backup.UploadSourceInPlace`, which never stages a copy, hashes exactly the bytes it sends, and checks size and modification time against a baseline taken after the capture.

**Tech Stack:** Go 1.26, PowerShell 5.1 / Hyper-V module and CIM (`root\virtualization\v2`), existing `providers.DigestUploader`, `integrity` attestation, `golang.org/x/sys/windows`.

**Spec:** spec Part 4 and "Decisions after the spike"; spike result conditions 1 to 4 and 6; overview "Shared contract" and "Review record".

**Baseline:** `main` with #13125 W01 to W03 merged (they are). Step 0: `git fetch origin main && git rebase origin/main`; confirm `grep -n "func watchStagingSpace" agent/cmd/breeze-backup/exec_hyperv_guard.go`, `grep -n "func backupSnapshotID" agent/cmd/breeze-backup/storage_session.go` and `grep -n "func lockJournalFile" agent/internal/backup/journal_lock_windows.go` hit.

## Code facts this plan builds on (verified on main)

- `uploadWithDigest` falls back to a **full private copy in the staging directory** when the provider is not a `DigestUploader` or answers `ErrDigestUnavailable` (`agent/internal/backup/upload_digest.go:45-60,154-170`). `FallbackProvider.UploadWithDigest` delegates to its primary and answers `ErrDigestUnavailable` only when the primary is not a `DigestUploader` (`providers/fallback.go:58-65`).
- S3's **immutable** path hashes one read and then uploads a second, concurrent ranged read, checking only size and modification time afterwards (`providers/s3.go:335-363`): a same-size rewrite that keeps the modification time yields a digest that does not describe the stored bytes. S3's non-immutable path hashes the bytes it sends (`s3.go:296-308`, `newSequentialDigestReader`). Task 2 uses the latter.
- Brokered writes accept only keys under the session's snapshot id (`storagesession/write_provider.go:384-399`); today's Hyper-V export picks its id with `backupSnapshotID(provider, mint)` (`exec_hyperv.go:346`, `storage_session.go:245`).
- `attestProviderBackedSnapshot` returns no attestation, silently, when the payload has no `jobId` (`exec_hyperv.go:774-786`); the payload field is `jobId` (`exec_hyperv.go:257`). The AI tool sends `backupJobId` instead (`apps/api/src/services/aiToolsHyperv.ts:370`); W07a fixes the API side, this wave refuses a checkpoint run without one.
- `processAlive` in `cmd/breeze-backup` is a stub that always answers true on Windows (`recovery_console_lock_windows.go:13`), so it cannot prove a journal owner dead. A PID can also be reused. This plan uses a file lock instead.
- `buildCheckpointScript` (`hyperv/vmselect.go:230-257`) selects the VM by exact **name**; the new scripts bind by VM id after one name resolution (`resolveVMIDWith`, `vmselect.go:55`). The API's own checkpoint route lets an operator create a checkpoint with any name (`apps/api/src/routes/backup/schemas.ts:668-671`), so a name pattern is never proof of ownership.
- `Checkpoint-VM` takes the VM's configured checkpoint type; the spike set it with `Set-VM -CheckpointType` first (spike A.8).
- `watchStagingSpace` watches one directory (`exec_hyperv_guard.go:99-150`) and the guard's abort message is fixed text returned by `hypervStoppedResult` (`exec_hyperv_guard.go:179-187`).
- The export estimate sums file sizes of the whole chain but reports no per-file sizes (`hyperv/preflight_parse.go:41-60`).
- Windows CI runs named tests only (`.github/workflows/ci.yml:3184` for `./internal/backup`); `cmd/breeze-backup` and `internal/backup/hyperv` are not in it.

## No migration

Agent only.

## Global Constraints

- Checkpoint type `ProductionOnly`; **never** `Production`. A `Standard` checkpoint is taken only when the payload's `allowCrashConsistent` is `true` **and** `checkpointCrashConsistentRestorable` is `true` (ships `false`; W06 decides). The payload's `consistencyType` never selects the checkpoint type in this engine. A `Standard` checkpoint's `.VMRS` is never uploaded.
- A production checkpoint is accepted only when the create script reports `isSaved` as the JSON boolean `false` (CIM `Msvm_VirtualSystemSettingData.IsSaved`, `InstanceID='Microsoft:<checkpointId>'`). Missing, null or `true` → treated as not production.
- Upload set from `Get-VMSnapshot | Get-VMHardDiskDrive` of the checkpoint (by GUID), full parent chain, plus the checkpoint's own `.vmcx`, `.vmgs`, `.VMRS`; never the live configuration and never a live differencing disk.
- Wait until the named checkpoint is listed **and** every live drive has switched to a new differencing disk before capturing (spike: up to 3.6 s; poll 500 ms, give up at 60 s).
- Refuse up front: pass-through disks, shared VHDX (`SupportPersistentReservations`), VHD Set (`.vhds`), `ReplicationMode` other than `None`, checkpoint type `Disabled`, VM state other than `Running` or `Off`, configuration not `.vmcx` (configuration version below 6.2), a destination that cannot upload in place, a payload without `jobId`.
- **Ownership:** this helper deletes a checkpoint only if (a) its GUID is in the journal, or (b) the journal holds a create intent for that VM without a GUID, the checkpoint's name equals the intent's name exactly, exactly one checkpoint has that name, and its `CreationTime` is not earlier than the intent's time minus 60 s. Nothing else, whatever its name. Unowned checkpoints named like ours are logged and left.
- **Liveness:** one exclusive file lock per VM, `filepath.Join(config.GetDataDir(), "backup", "hyperv-vm-<vmId>.lock")`, held for the whole run (lock → … → journal clear). An entry is recovered only by a caller that obtains that VM's lock.
- Journal: `filepath.Join(config.GetDataDir(), "backup", "hyperv-checkpoint-journal.json")`, mode 0600, written by temp file + rename under its own file lock. Entry states `creating` → `live` → `merging` → removed.
- Guard every volume that holds one of the checkpoint's differencing disks, every 10 s, floor = W01's `hypervGuardFloor`. Abort: stop uploading, delete the checkpoint by GUID on a non-cancelled context, wait for the merge, then fail with `staging_volume_low` text that states what cleanup actually achieved.
- Preflight per volume: free ≥ `hypervHeadroom(total, system)` + growth estimate; growth estimate = `min(sum of the virtual sizes of the VM's disks on that volume, (sum of the write rates of the VM's disks on that volume) × upload seconds)`; upload seconds = unique upload bytes ÷ `hypervCheckpointAssumedUploadRate` (6,250,000 B/s). Unique upload bytes = the sum of `FileSize` of every distinct file in the current disks' chains (case-insensitive path), plus 64 MiB for configuration files. Unknown write rate: refuse on the system volume; elsewhere warn and use the virtual-size bound. A `Standard` attempt also needs the VM's assigned memory free on the volume of its `SnapshotFileLocation`.
- Snapshot id: `backupSnapshotID(provider, func() string { return newHypervSnapshotID(p.VMName) })`. A successful checkpoint backup always carries a bound attestation.
- Checkpoint name: `breeze-backup-` + 32 lowercase hex.
- No helper protocol change in this wave (W06 advertises the capability).
- Manifest v1 exactly as the overview's shared contract; the Go validator passes the shared fixture and rejects every path the overview's path rules reject.
- Agent code ships to customer machines: full rigor, tests first, one review round. No lab hostnames, IPs or names in the repo.

## Review Focus

1. **The VM's own checkpoint type left at `ProductionOnly`** after a crash between `Set-VM` and its restore. Expected: the create script restores it in `finally`; the journal's `creating` entry carries the original so recovery restores it too. Pinned by Task 4 (`TestBuildCreateBackupCheckpointScript_RestoresTypeInFinally`, `TestRecoverCheckpointJournal_RestoresOriginalType`).
2. **An operator's checkpoint that looks like ours.** Expected: never deleted, whatever its name or age. Pinned by Task 4 (`TestRecoverCheckpointJournal_NeverDeletesUnjournaledCheckpoints`, `TestRecoverCheckpointJournal_IntentWithoutGUIDNeedsExactNameAndCreationTime`).
3. **A crashed run on Windows.** Expected: its journal entry is recovered by the next caller that obtains the VM's lock (start-up or the next run), not left forever because a PID looked alive. Pinned by Task 4 (`TestVMLock_ReleasedWhenTheHolderExits` in Windows CI, `TestRecoverCheckpointJournal_RecoversWhenLockObtained`).
4. **A source disk rewritten during upload with its size and time kept.** Expected: the recorded checksum is the SHA-256 of the stored bytes, or the upload fails. Pinned by Task 2 (`TestUploadSourceInPlace_DigestIsOfTheStoredBytes`, `TestUploadSourceInPlace_DoesNotMarkImmutableSource`).
5. **The abort's delete or merge does not finish.** Expected: the job's error says exactly that, the journal keeps the entry, this helper retries within the same process and recovery retries later; a new run of that VM is refused while it is unresolved. Pinned by Task 6 (`TestExecHypervCheckpointBackup_GuardAbortReportsActualCleanup`, `TestExecHypervCheckpointBackup_UnresolvedLeftoverRefusesRun`, `TestCheckpointCleanupRetrier_RetriesInProcess`).

---

### Task 1: Manifest v1 types and validator (Go)

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_manifest.go`, `checkpoint_manifest_test.go` (no build tag)
- Create: `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json` **only if W05a has not merged**: copied verbatim from W05a's pushed branch

**Interfaces:**
- Produces (package `hyperv`):
  - `const BackupKindCheckpoint = "hyperv_checkpoint"`, `const CheckpointSchemaVersion = 1`
  - `type CheckpointManifest struct { ID, BackupKind string; CheckpointSchemaVersion int; VMID, VMName, CheckpointID, CheckpointName, CheckpointType, ConsistencyType, OriginalCheckpointType string; Generation int; ConfigurationVersion string; VTPM bool; Timestamp time.Time; Size int64; Disks []CheckpointDisk; Attachments []CheckpointAttachment; Files []CheckpointFile }` with the overview's JSON names.
  - `type CheckpointDisk struct { NodeID string; ParentNodeID *string; BlobSHA256, DiskFormat, DiskType, RestorePath string; VirtualSize int64 }` (`ParentNodeID` is JSON `null` for a base).
  - `type CheckpointAttachment struct { ControllerType string; ControllerNumber, ControllerLocation int; ConfigDiskPath, LeafNodeID string }`
  - `type CheckpointFile struct { Role, NodeID, SourcePath, BackupPath string; Size int64; ModTime time.Time; Checksum string }` (`NodeID` `omitempty`).
  - `func (m *CheckpointManifest) Validate(expectedID string) error` — every invariant and path rule of the overview's shared contract, errors joined; `expectedID` must equal `m.ID` (restore passes the requested snapshot id; backup passes its own id).
  - `func ValidDiskFileName(name string) error` — the overview's single-component rule (no separator, no `:`, no control character, not `.` or `..`, no trailing dot or space, not a device name via `securefs`, 1 to 255 bytes, disk extension).
  - `func AssignRestorePaths(disks []CheckpointDisk, names []string) []CheckpointDisk` — `Virtual Hard Disks/<name>`, collisions `<stem>~<n><ext>`.
  - `const RoleDisk, RoleVMCX, RoleVMGS, RoleVMRS = "disk", "vmcx", "vmgs", "vmrs"`.

- [ ] **Step 1: Write the failing tests**
  - `TestCheckpointManifest_SharedFixtureValidates`: reads `../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`, `Validate(fixture.ID) == nil`; round-trip equal (`reflect.DeepEqual`).
  - `TestCheckpointManifest_Validate` (table, the W05a Task 1 mutations plus): `restorePath` `Virtual Hard Disks/../x.vhdx`; `Virtual Hard Disks/./x.vhdx`; `Virtual Hard Disks/sub/x.vhdx`; `Virtual Hard Disks\x.vhdx`; `C:/x.vhdx`; `Virtual Hard Disks/x.vhdx:ads`; `Virtual Hard Disks/CON.vhdx`; `Virtual Hard Disks/x.vhdx.` ; a disk file whose `sourcePath` differs from its node's `restorePath` by one character; a `vmcx` `sourcePath` with another GUID or another extension; two files whose `sourcePath`s differ only by case; two attachments on the same controller slot; two attachments with the same `leafNodeId`; an attachment leaf that is another node's parent; a node no leaf reaches; `id` ≠ `expectedID`. Each → a non-nil error naming the field and value.
  - `TestValidDiskFileName` (table): `APP01.vhdx`, `APP01_6A1B….avhdx`, `data~2.vhdx` ok; the rejects above plus `a/b.vhdx`, `x.txt`, a 256-byte name, a name with `\x01`.
  - `TestAssignRestorePaths_RenamesCaseInsensitiveCollisions`: `APP01.vhdx`, `data.vhdx`, `DATA.vhdx` → `Virtual Hard Disks/APP01.vhdx`, `Virtual Hard Disks/data.vhdx`, `Virtual Hard Disks/DATA~2.vhdx`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestCheckpointManifest|TestValidDiskFileName|TestAssignRestorePaths' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint manifest v1 types and canonical validator (#13227)`

---

### Task 2: In-place upload that hashes the bytes it sends

**Files:**
- Create: `agent/internal/backup/upload_inplace.go`, `upload_inplace_test.go`

**Interfaces:**
- Produces (package `backup`):
  - `var ErrInPlaceUploadUnsupported = errors.New("this backup destination cannot upload a file in place")`
  - `var ErrSourceChanged = errors.New("source file changed during the upload")`
  - `type SourceBaseline struct { Size int64; ModTime time.Time }`; `func StatBaseline(path string) (SourceBaseline, error)`
  - `func UploadSourceInPlace(ctx context.Context, provider providers.BackupProvider, localPath, remotePath string, base SourceBaseline) (providers.UploadDigest, error)` — requires `CanUploadInPlace(provider)`; calls `UploadWithDigest` with ctx **as given** (never `providers.WithImmutableSource`), so S3 takes its sequential path and every provider's digest is of the bytes it sent; `ErrDigestUnavailable` → `ErrInPlaceUploadUnsupported` (wrapped with the provider type), never a staged copy; after success re-stats and compares to `base`, and checks `digest.Size == base.Size`, else `ErrSourceChanged` (wrapped with the path). A cancelled ctx returns `ctx.Err()`.
  - `func CanUploadInPlace(provider providers.BackupProvider) bool` — a `DigestUploader`; for a `*providers.FallbackProvider`, the answer for its primary (`fallback.go:58-65` delegates there).

- [ ] **Step 1: Write the failing tests**
  - `TestUploadSourceInPlace_RefusesStagedFallback`: provider answers `ErrDigestUnavailable` → `errors.Is(err, ErrInPlaceUploadUnsupported)`; the temp dir holds no `breeze-upload-*` file.
  - `TestUploadSourceInPlace_FailsWhenSourceChanged`: the fake's upload appends a byte to the source → `errors.Is(err, ErrSourceChanged)`; a variant that only bumps the mtime fails the same way.
  - `TestUploadSourceInPlace_DigestIsOfTheStoredBytes`: local provider into a temp store; a hook rewrites the source mid-upload with different bytes of the same length and restores its mtime with `os.Chtimes`. Assert: either an error, or `sha256(stored object) == digest.SHA256`. Same assertion against the S3 provider through the package's existing fake S3 server harness (find with `grep -ln "httptest" agent/internal/backup/providers/s3*_test.go`).
  - `TestUploadSourceInPlace_DoesNotMarkImmutableSource`: the fake sees `providers.IsImmutableSource(ctx) == false` (use the package's accessor; add an exported test accessor only if none exists).
  - `TestCanUploadInPlace`: local and fake digest uploader → true; `NewFallbackProvider(local, x)` → true; `NewFallbackProvider(plain, x)` → false; plain `BackupProvider` → false.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/ ./internal/backup/providers/ -run 'TestUploadSourceInPlace|TestCanUploadInPlace' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && go test -race ./internal/backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): in-place upload that hashes the bytes it sends and never stages a copy (#13227)`

---

### Task 3: Probe and up-front refusals

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_probe.go` (no build tag: script builder, parser, refusal), `checkpoint_probe_test.go`
- Create: `agent/internal/backup/hyperv/checkpoint_run_windows.go` (`ProbeCheckpointVM`), `checkpoint_run_stub.go` (`//go:build !windows`, `ErrHyperVNotSupported`)

**Interfaces:**
- Produces:
  - `type CheckpointProbe struct { VMID, Name, State, CheckpointType, ReplicationMode, ConfigurationVersion, ConfigurationFile, GuestOS, SnapshotFileLocation string; Generation int; VTPM bool; MemoryAssigned int64; PassThroughDisks, SharedVHDX, VHDSets int; Disks []ProbeDisk; WriteBytesPerSec map[string]float64 }` (`WriteBytesPerSec` keyed by disk path; nil when the counter could not be read).
  - `type ProbeDisk struct { Path string; Chain []ProbeVHD }` (current drive; `Chain[0]` is the current file, last is the base).
  - `type ProbeVHD struct { Path string; FileSize, VirtualSize int64 }`
  - `func (p CheckpointProbe) UniqueUploadBytes() int64` — sum of `FileSize` over distinct chain paths (case-insensitive) plus 64 MiB.
  - `func buildCheckpointProbeScript(vmName string) (string, error)` — `psEstimateSelectVM` (`preflight_parse.go`) then one JSON line; per-disk write rate from `Get-Counter '\Hyper-V Virtual Storage Device(*)\Write Bytes/sec' -SampleInterval 5 -MaxSamples 12`, each instance matched to one disk path by the rule recorded in Step 0 and averaged over the samples **per instance** (never across instances); any counter error → `writeBytesPerSec: null`.
  - `func parseCheckpointProbe(out string) (CheckpointProbe, error)` (last JSON line; `vmSelection` handling as `parseExportEstimate`).
  - `func ProbeCheckpointVM(ctx context.Context, vmName string) (CheckpointProbe, error)`; timeout `checkpointProbeTimeout = 3 * time.Minute`.
  - `func CheckpointRefusal(p CheckpointProbe) error` — first matching rule, exact copy below, wraps `ErrCheckpointUnsupported`.
  - `const hypervCheckpointUnsupportedToken = "hyperv_checkpoint_unsupported"`
- Exact copy (`%q` VM name):
  - pass-through: `hyperv_checkpoint_unsupported: VM %q has %d pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.`
  - shared: `hyperv_checkpoint_unsupported: VM %q has a shared virtual hard disk (shared VHDX or VHD Set), which checkpoint backups do not support yet. Back it up with the export method.`
  - replica: `hyperv_checkpoint_unsupported: VM %q takes part in Hyper-V Replica (replication mode %s), which checkpoint backups do not support yet. Back it up with the export method.`
  - disabled: `hyperv_checkpoint_unsupported: checkpoints are disabled for VM %q. Enable production checkpoints for it in Hyper-V Manager, or back it up with the export method.`
  - state: `hyperv_checkpoint_unsupported: VM %q is %s; a checkpoint backup needs it Running or Off. Start or shut down the VM, or back it up with the export method.`
  - xml: `hyperv_checkpoint_unsupported: VM %q uses configuration version %s, which stores its configuration as XML; checkpoint backups need version 6.2 or later. Upgrade its configuration version, or back it up with the export method.`

- [ ] **Step 0: Lab measurement (before code).** On the lab Hyper-V host, with a test VM with two disks writing (diskspd on both), run `Get-Counter -ListSet 'Hyper-V Virtual Storage Device' | Select-Object -ExpandProperty PathsWithInstances` and record how an instance name is derived from a disk path (the spike did not record it). Also record: the time from `Checkpoint-VM` returning to the named checkpoint listed and every drive switched (three tries), and whether `ProductionOnly` on an **Off** VM succeeds with `IsSaved = False`. Write the matching rule and results into a comment on `buildCheckpointProbeScript` (date, host OS build; no host names). If instances cannot be matched to disks, stop and report: the preflight then uses the virtual-size bound for every VM.
- [ ] **Step 1: Write the failing tests** (all OSes)
  - `TestBuildCheckpointProbeScript_SelectsByExactNameAndReportsFacts`: contains `$_.Name -eq $name`, `SupportPersistentReservations`, `.vhds`, `ReplicationMode`, `CheckpointType`, `ConfigurationVersion`, `SnapshotFileLocation`, `MemoryAssigned`, `Get-Counter`, `Msvm_KvpExchangeComponent`, a per-disk `ParentPath` walk emitting `FileSize` and `Size` per file; `selectsByNameParameter(script)` false; empty name errors.
  - `TestParseCheckpointProbe`: full JSON → struct (two disks sharing one base); `writeBytesPerSec: null` → nil map; single-element arrays rendered as objects; not_found / ambiguous → the estimate sentinels.
  - `TestCheckpointProbe_UniqueUploadBytes`: two disks whose chains share a base (spelled with different case) → the base counted once, plus 64 MiB.
  - `TestCheckpointRefusal` (table): one row per rule with the exact string; a supported Running VM and a supported Off VM → nil; rule order (pass-through wins over state).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCheckpointProbeScript|TestParseCheckpointProbe|TestCheckpointProbe_|TestCheckpointRefusal' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/`. Expected: PASS, vet clean.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint backup probe and up-front refusals (#13227)`

---

### Task 4: Lifecycle scripts, VM lock, ownership journal and recovery

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_lifecycle.go` (no build tag: script builders, parsers), `checkpoint_lifecycle_test.go`
- Modify: `agent/internal/backup/hyperv/checkpoint_run_windows.go`, `checkpoint_run_stub.go` (runners)
- Create: `agent/internal/backup/filelock.go`, `filelock_windows.go`, `filelock_unix.go`, `filelock_test.go` (exported lock built on `lockJournalFile` / `unlockJournalFile`, `journal_lock_*.go`)
- Modify: `.github/workflows/ci.yml:3184` (append `VMLock_ExcludesASecondHolder|VMLock_ReleasedWhenTheHolderExits` to the `./internal/backup` Windows list)
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_journal.go`, `exec_hyperv_checkpoint_journal_test.go`
- Modify: `agent/cmd/breeze-backup/main.go:298` (start-up recovery, beside `sweepOrphanedHypervStagingAtStartup`)

**Interfaces:**
- Produces (package `backup`):
  - `var ErrLockBusy = errors.New("lock is held by another run")`
  - `func AcquireFileLock(path string) (release func(), err error)` — creates the parent dir 0700, opens or creates `path` (refusing a non-regular file as `acquireJournalLock` does), takes the exclusive non-blocking OS lock; a second caller in this or another process gets `ErrLockBusy`.
- Produces (package `hyperv`):
  - `type CheckpointRequest struct { VMID, Name, Type string }` (`Type` is `ProductionOnly` or `Standard`; anything else is an error, and `Production` is rejected by name).
  - `type CreatedCheckpoint struct { CheckpointID, OriginalCheckpointType string; IsSaved *bool; LiveDiskPaths []string }` (`IsSaved` nil when the script did not report a boolean).
  - `func buildCreateBackupCheckpointScript(r CheckpointRequest) (string, error)` — `Get-VM -Id`; `$orig = $vm.CheckpointType`; `try { Set-VM -VM $vm -CheckpointType <Type>; Checkpoint-VM -VM $vm -SnapshotName $cpName } finally { Set-VM -VM $vm -CheckpointType $orig }`; poll every 500 ms up to 60 s until exactly one `Get-VMSnapshot -VM $vm` has `Name -eq $cpName` **and** no live drive path is the same as before; then `IsSaved` from CIM by the checkpoint's GUID; one JSON line with `checkpointId`, `originalCheckpointType`, `isSaved`, `liveDiskPaths`.
  - `func parseCheckpointCreated(out string) (CreatedCheckpoint, error)`
  - `func buildFindOwnedCheckpointScript(vmID, name string, notBefore time.Time) (string, error)` — exact-name match; prints `{"count":n,"checkpointId":…,"creationTime":…}`; the caller applies the ownership rule.
  - `func buildCaptureCheckpointScript(vmID, checkpointID string) (string, error)` — `Get-VMSnapshot -Id`; drives from `Get-VMHardDiskDrive -VMSnapshot $cp`; each path's `Get-VHD` chain via `ParentPath` (path, `VhdFormat`, `VhdType`, `FileSize`, `Size`); configuration files from CIM `ConfigurationDataRoot` + `ConfigurationFile` and the same stem's `.vmgs` / `.VMRS`; `vtpm` from `Get-VMSecurity`; JSON.
  - `type CapturedCheckpoint struct { Attachments []CapturedAttachment; Chains map[string][]CapturedVHD; ConfigFiles []string; Generation int; ConfigurationVersion string; VTPM bool }`; `func parseCapturedCheckpoint(out string) (CapturedCheckpoint, error)`
  - `func buildDeleteBackupCheckpointScript(vmID, checkpointID string) (string, error)` — `Get-VMSnapshot -Id <checkpointID>` whose VM id equals `vmID` (refuses otherwise), `Remove-VMSnapshot`; prints `{"deleted":true}`.
  - `func buildMergeStatusScript(vmID string, checkpointLeafPaths []string) (string, error)` — prints `{"merging":<bool>}` (VM status not merging **and** no live drive is one of the checkpoint's differencing disks).
  - `func buildRestoreCheckpointTypeScript(vmID, checkpointType string) (string, error)`
  - Runners (Windows; stubs elsewhere): `CreateBackupCheckpoint`, `FindOwnedCheckpoint`, `CaptureCheckpoint`, `DeleteBackupCheckpoint`, `CheckpointMerging`, `RestoreCheckpointType`.
  - `const CheckpointNamePrefix = "breeze-backup-"`; `func NewBackupCheckpointName() string`.
- Produces (package `main`):
  - `type checkpointJournalEntry struct { VMID, VMName, CheckpointName, CheckpointID, OriginalCheckpointType, State string; IntentAt time.Time; LeafPaths []string }` (`State` ∈ `creating`, `live`, `merging`).
  - `var hypervCheckpointJournalPath`, `var hypervVMLockPath func(vmID string) string` (seams).
  - `func journalPut(e checkpointJournalEntry) error`, `func journalRemove(vmID string) error`, `func journalGet(vmID string) (checkpointJournalEntry, bool, error)`, `func journalEntries() ([]checkpointJournalEntry, error)` (one entry per VM: a VM has at most one backup checkpoint of ours).
  - `func recoverCheckpointEntry(ctx context.Context, e checkpointJournalEntry) error` — called only by a holder of that VM's lock: `creating` without GUID → `FindOwnedCheckpoint` with the ownership rule, delete if owned; with GUID → delete by GUID (absent = already gone); restore `OriginalCheckpointType` when the VM's current type differs; then wait for the merge (`merging` until `CheckpointMerging` is false, up to `hypervCheckpointMergeWait`); remove the entry only when the merge is over. Never lists checkpoints by pattern.
  - `func recoverCheckpointJournal(ctx context.Context) (recovered int, err error)` — for each entry, `AcquireFileLock(hypervVMLockPath(vmID))`; `ErrLockBusy` → skip (owner alive); else `recoverCheckpointEntry`, release.
  - `type checkpointCleanupRetrier` — after a failed recovery in a live run, retries `recoverCheckpointEntry` every 5 min for up to 2 h in this process (holding no lock between attempts; each attempt takes the VM lock), stops on success or on helper exit.
  - Start-up: on Windows, `go recoverCheckpointJournal(ctxWithTimeout(45*time.Minute))` after the staging sweep; logs counts and errors.
- Seams for tests in `cmd/breeze-backup`: `createBackupCheckpoint`, `findOwnedCheckpoint`, `captureCheckpoint`, `deleteBackupCheckpoint`, `checkpointMerging`, `restoreCheckpointType`, `probeCheckpointVM`, `acquireFileLock`.

- [ ] **Step 1: Write the failing tests**
  - `TestVMLock_ExcludesASecondHolder` (`filelock_test.go`, all OSes and Windows CI): second `AcquireFileLock` on the same path → `ErrLockBusy`; after `release()`, succeeds.
  - `TestVMLock_ReleasedWhenTheHolderExits` (Windows CI and Linux): re-exec the test binary as a child that takes the lock and exits without releasing; the parent then obtains the lock.
  - `TestBuildCreateBackupCheckpointScript_UsesProductionOnlyNeverProduction`: `Type: "ProductionOnly"` → `-CheckpointType ProductionOnly`, never `-CheckpointType Production\b`; `Type: "Production"` → error; invalid VM id → error.
  - `TestBuildCreateBackupCheckpointScript_RestoresTypeInFinally`: the `Set-VM … $orig` sits inside a `finally` that follows `Checkpoint-VM`.
  - `TestBuildCreateBackupCheckpointScript_WaitsUntilListedAndSwitched`: the `Name -eq $cpName` poll, 500 ms sleep, 60 s deadline, live-path comparison.
  - `TestParseCheckpointCreated_IsSavedMustBeAnExplicitBoolean`: `"isSaved":false` → `*false`; `true` → `*true`; missing, `null`, `"False"` → nil.
  - `TestBuildCaptureCheckpointScript_ReadsDisksFromTheCheckpointObject`: `Get-VMSnapshot -Id`, `Get-VMHardDiskDrive -VMSnapshot`, `ParentPath`, `ConfigurationDataRoot`; never `Get-VMHardDiskDrive -VM `.
  - `TestParseCapturedCheckpoint`: two attachments, a three-file chain on one and a base on the other.
  - `TestBuildDeleteBackupCheckpointScript_ByGUIDOnly`: contains `Get-VMSnapshot -Id`, the VM-id equality check; no `-Name`, no wildcard, no `Where-Object { $_.Name -like`.
  - Journal and recovery (`exec_hyperv_checkpoint_journal_test.go`, temp paths, stubbed seams): `TestCheckpointJournal_PutGetRemoveRoundTrip`; `TestRecoverCheckpointJournal_RecoversWhenLockObtained` (deleted by GUID, entry removed after merge reported over); `TestRecoverCheckpointJournal_SkipsWhenLockBusy` (no delete, entry kept); `TestRecoverCheckpointJournal_IntentWithoutGUIDNeedsExactNameAndCreationTime` (table: one exact match created after intent → deleted; created 2 min before intent → kept; two matches → kept, error); `TestRecoverCheckpointJournal_NeverDeletesUnjournaledCheckpoints` (stub host lists `breeze-backup-<32 hex>` checkpoints of all ages with no entry → no delete call at all); `TestRecoverCheckpointJournal_RestoresOriginalType`; `TestRecoverCheckpointJournal_KeepsEntryUntilMergeEnds` (merge still running at the deadline → entry state `merging` kept); `TestRecoverCheckpointJournal_ReportsDeleteError` (entry kept).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/ -run 'TestVMLock' -v && go test -race ./internal/backup/hyperv/ -run 'TestBuildCreateBackupCheckpointScript|TestParseCheckpointCreated|TestBuildCaptureCheckpointScript|TestParseCapturedCheckpoint|TestBuildDeleteBackupCheckpointScript' -v && go test -race ./cmd/breeze-backup/ -run 'TestCheckpointJournal|TestRecoverCheckpointJournal' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same commands and `cd agent && GOOS=windows go vet ./internal/backup/... ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V backup checkpoint lifecycle, VM lock and ownership journal (#13227)`

---

### Task 5: Parent-volume preflight and multi-volume guard

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_space.go`, `exec_hyperv_checkpoint_space_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_guard.go:99-150` (`watchStagingSpace` becomes a one-target call of the new function; behaviour unchanged)

**Interfaces:**
- Consumes: `hypervVolumeSpace`, `hypervIsSystemVolume`, `hypervVolumeKey`, `hypervHeadroom`, `hypervGuardFloor`, `formatGiB`, `hypervStagingLowToken`; `CheckpointProbe` (Task 3).
- Produces:
  - `const hypervCheckpointAssumedUploadRate = int64(6_250_000)` (bytes per second; overview decision 4; W08 recalibrates).
  - `type checkpointVolumeNeed struct { Dir string; VirtualBytes int64; WriteRate *float64 }` — one per volume holding a current VM disk; `WriteRate` is the **sum** of that volume's disks' rates (nil when any of them is unknown).
  - `func checkpointVolumeNeeds(p hyperv.CheckpointProbe) []checkpointVolumeNeed` (grouped by `hypervVolumeKey`).
  - `func preflightCheckpointVolumes(vmName string, needs []checkpointVolumeNeed, uploadBytes int64) (warnings []string, err error)` — per volume as the Global Constraints rule; refusal copy: `staging_volume_low: not enough free space for the checkpoint backup of VM %q: %s (the volume holding its virtual disks) needs about %s (an estimated %s of changes while it uploads, plus %s headroom) but has only %s free. Free up space on %s, or back this VM up with the export method.`; unknown rate on the system volume: `staging_volume_low: refusing the checkpoint backup of VM %q: the write rate of its disks cannot be read and they are on the system volume %s. Back this VM up with the export method.`
  - `func preflightSavedMemory(vmName, snapshotDir string, memoryBytes int64) error` — before a `Standard` attempt only: free on that volume ≥ headroom + memory, else `staging_volume_low: not enough free space on %s to save the memory of VM %q for a crash-consistent checkpoint (needs about %s). Free up space there, or back this VM up with the export method.`
  - `type guardTarget struct { Dir, Operation string; Need int64; Low func(info volinfo.Info, floor int64) error }`
  - `func watchVolumesSpace(parent context.Context, targets []guardTarget) (ctx context.Context, stop func())` — samples each target's volume once per interval (deduplicated by `hypervVolumeKey`); the first below its floor cancels with the error its `Low` builds; read errors as today.
  - `type checkpointVolumeLowError struct { VMName, Root string; Free, Floor int64 }` — the trip cause only; its text is not the job's message.
  - `func checkpointVolumeLowMessage(low *checkpointVolumeLowError, cleanup checkpointCleanupOutcome) string` — `staging_volume_low: the checkpoint backup of VM %q was stopped because free space on %s (the volume holding its virtual disks) fell to %s, below the %s floor.` followed by exactly one of: deleted and merged → ` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on %s, or back this VM up with the export method.`; deleted, merge still running → ` The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on %s. Free up space there now.`; not deleted → ` The backup checkpoint %q could not be deleted (%s); its disk keeps growing on %s until it is. The agent retries; you can also delete it in Hyper-V Manager.`
  - `type checkpointCleanupOutcome struct { Deleted, Merged bool; DeleteErr error }`

- [ ] **Step 1: Write the failing tests**
  - `TestPreflightCheckpointVolumes_WriteRateRule` (table): rate 2 MB/s, upload 6.25 GB (1,000 s) → estimate 2 GB; rate 100 MB/s with virtual bytes 40 GiB → capped at 40 GiB; headroom per `hypervHeadroom`; shortfall → exact refusal; fits → nil.
  - `TestCheckpointVolumeNeeds_SumsConcurrentRatesPerVolume`: two disks on D: at 30 and 50 MB/s and one on E: at 10 → D: 80, E: 10; one unknown rate on D: → D: nil.
  - `TestPreflightCheckpointVolumes_UnknownRate`: system volume → refusal copy; data volume → warning and the virtual-size bound.
  - `TestPreflightCheckpointVolumes_ChecksEachVolume`: two volumes, the second short → refusal names the second root.
  - `TestPreflightSavedMemory`: 8 GiB assigned, free = headroom + 4 GiB → exact refusal; enough → nil.
  - `TestWatchVolumesSpace_TripsOnAnyVolume`: two targets on two stub roots; the second drops below floor → `context.Cause` is a `*checkpointVolumeLowError` naming the second root.
  - `TestCheckpointVolumeLowMessage` (table, three outcomes): exact strings.
  - Existing `TestWatchStagingSpace*` stay green.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestPreflightCheckpointVolumes|TestCheckpointVolumeNeeds|TestPreflightSavedMemory|TestWatchVolumesSpace|TestCheckpointVolumeLowMessage|TestWatchStagingSpace' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): free-space preflight and guard on the volumes a backup checkpoint grows on (#13227)`

---

### Task 6: The checkpoint backup command

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint.go`, `exec_hyperv_checkpoint_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:255-276` (the payload struct becomes `hypervBackupPayload` with `BackupMethod string \`json:"backupMethod"\`` and `AllowCrashConsistent bool \`json:"allowCrashConsistent"\``; after the provider and encryption checks, `if p.BackupMethod == "checkpoint" { return execHypervCheckpointBackup(ctx, p, payload, mgr, provider) }`; any other non-empty value other than `export` fails `unknown Hyper-V backup method %q`)

**Interfaces:**
- Consumes: Tasks 1 to 5; `backupSnapshotID` (`storage_session.go:245`), `newHypervSnapshotID`, `attestProviderBackedSnapshot` (`exec_hyperv.go:774`), `backup.PublishControlObject`, `hypervStoppedResult`, `appendHypervNotice`, `cleanupHypervSnapshot`.
- Produces:
  - `var checkpointCrashConsistentRestorable = false` (a package variable so tests can set it; production code never assigns it; W06 may change its initial value; overview decision 3).
  - `const hypervCheckpointMergeWait = 30 * time.Minute`, `const hypervCheckpointCleanupTimeout = 5 * time.Minute`, `const hypervCheckpointLongChainWarn = 5`.
  - `func execHypervCheckpointBackup(ctx context.Context, p hypervBackupPayload, payload json.RawMessage, mgr *backup.BackupManager, provider providers.BackupProvider) backupipc.BackupCommandResult`
  - Refusal copy (classified `configuration` by W05a):
    - in place: `hyperv_checkpoint_unsupported: this backup destination cannot read a VM disk in place (%T); the checkpoint method never stages a local copy. Use the export method for this destination.`
    - job id: `hyperv_checkpoint_unsupported: this backup was dispatched without a job id, so its snapshot could not be attested. Update the Breeze server, then try again.`
    - busy: `another backup of VM %q is running on this host; try again when it finishes` (no token).
    - unresolved leftover: `the previous backup checkpoint of VM %q is still being cleaned up (%s); this backup will run once it is gone` (no token).
  - Consistency copy:
    - refused: `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM %q: %s. %s` — cause = first meaningful line of the error; fix by `GuestOS`: Windows `Check that the Hyper-V Volume Shadow Copy Requestor integration service is enabled for the VM and running in the guest.`; Linux `Install and start hv_vss_daemon in the guest (on Ubuntu, the linux-cloud-tools package for the running kernel).`; unknown: both sentences, the second prefixed `If it is a Linux guest: `. Suffix when the crash-consistent fallback was not permitted or not available on this agent: ` Or back it up with the export method.`
    - not confirmed: `hyperv_checkpoint_consistency: Hyper-V did not confirm that the checkpoint of VM %q holds no saved memory, so it is not treated as a production checkpoint; it was deleted and nothing was uploaded.` (for `IsSaved` nil or true when production was asked)
  - Order of operations (each failure path in brackets):
    1. `p.JobID == ""` or agent id empty [refuse: job id]. `CanUploadInPlace(provider)` [refuse: in place].
    2. `probeCheckpointVM` → `CheckpointRefusal` [refuse].
    3. `acquireFileLock(hypervVMLockPath(vmID))` [`ErrLockBusy` → busy].
    4. Journal entry for the VM present → `recoverCheckpointEntry` [fails → unresolved leftover, start the retrier].
    5. `preflightCheckpointVolumes(checkpointVolumeNeeds(probe), probe.UniqueUploadBytes())` [refuse].
    6. Snapshot id `backupSnapshotID(provider, …)`. Journal put `creating` (name, `IntentAt`, the probe's checkpoint type as `OriginalCheckpointType`) **before** create.
    7. `createBackupCheckpoint` `ProductionOnly` [script error → `findOwnedCheckpoint` + delete if owned, then the consistency copy; `IsSaved` not `*false` → delete by GUID, not-confirmed copy]. Production refused **and** `p.AllowCrashConsistent && checkpointCrashConsistentRestorable` → `preflightSavedMemory` then a second create with `Standard` (journal entry rewritten first with the new name).
    8. Journal entry → `live` with `CheckpointID`.
    9. `captureCheckpoint`; build nodes base to leaf (dedupe by path case-insensitively), `AssignRestorePaths`, attachments; every captured file name passes `ValidDiskFileName` [else fail naming it]; warn when a chain exceeds `hypervCheckpointLongChainWarn`.
    10. `StatBaseline` every file **now** (after capture), then `watchVolumesSpace` on the volumes of `CreatedCheckpoint.LiveDiskPaths`.
    11. Upload configuration files, then disks base to leaf, each with `UploadSourceInPlace` to `snapshots/<id>/files/<sourcePath>`; skip `vmrs` when crash-consistent.
    12. Build the manifest, `Validate(id)`, publish, attest: no attestation envelope → fail (`snapshot could not be attested: %s`), uploaded objects removed.
    13. Stop the guard; journal → `merging`; `deleteBackupCheckpoint` by GUID on `context.WithTimeout(context.WithoutCancel(ctx), hypervCheckpointMergeWait+hypervCheckpointCleanupTimeout)`; poll `checkpointMerging` until false or `hypervCheckpointMergeWait`; journal remove only when the merge is over; merge still running → warning, entry kept, retrier started.
    - Any failure or stop after step 6: the same delete and merge wait, uploaded objects removed (`cleanupHypervSnapshot`), outcome recorded in a `checkpointCleanupOutcome`; a guard trip's message is `checkpointVolumeLowMessage(low, outcome)`; for other failures a failed delete appends ` The backup checkpoint %q could not be deleted (%s); the agent retries, and you can also delete it in Hyper-V Manager.`; failed delete or unfinished merge → entry kept, retrier started.
  - Result: `backupType: "application"`, metadata `backupKind: "hyperv_checkpoint"`, `vmId`, `vmName`, `checkpointType`, `consistencyType` (achieved), `checkpointSchemaVersion: 1`, `diskCount`, `vtpm`, `durationMs`, `storagePrefix`, `warnings`; `snapshot.files` = manifest files.

- [ ] **Step 1: Write the failing tests** (seams stubbed; local provider into a temp dir; source "disks" are temp files)
  - `TestExecHypervCheckpointBackup_UploadsEveryAncestorAndCheckpointConfig`: capture with a three-file chain + one base + three config files → stored objects are exactly the seven keys; no live AVHDX path among them; manifest validates; metadata `backupKind == "hyperv_checkpoint"`; attestation present.
  - `TestExecHypervCheckpointBackup_UsesTheBrokeredSessionSnapshotID`: a provider exposing a session snapshot id (as `backupSnapshotID` reads it) → every key is under that id.
  - `TestExecHypervCheckpointBackup_RequiresJobID`: payload without `jobId` → job-id copy; create never called.
  - `TestExecHypervCheckpointBackup_BaselineTakenAfterCapture`: the stubbed capture rewrites a source mtime; the upload still succeeds; a rewrite during upload fails with `ErrSourceChanged` text and the checkpoint is deleted.
  - `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause` (table: Windows, Linux, unknown) → exact copy; nothing uploaded; journal empty after the merge stub reports over.
  - `TestExecHypervCheckpointBackup_IsSavedNotConfirmedRefused` (table: `true`, nil) → not-confirmed copy; delete by GUID called.
  - `TestExecHypervCheckpointBackup_CreateErrorRecoversAnOwnedCheckpoint`: the create stub errors after "creating" one → find-owned then delete called.
  - `TestExecHypervCheckpointBackup_StandardNeedsPermissionAndRestorable` (table over `allowCrashConsistent` × `checkpointCrashConsistentRestorable` × `consistencyType` `application|crash`): a `Standard` create happens only in the `true × true` rows; `consistencyType: "crash"` alone never; in that row there is no `vmrs` object and `consistencyType: "crash"`.
  - `TestExecHypervCheckpointBackup_GuardAbortReportsActualCleanup` (table, three outcomes) → `checkpointVolumeLowMessage` text; uploaded objects removed.
  - `TestExecHypervCheckpointBackup_UnresolvedLeftoverRefusesRun`: journal holds an entry whose recovery fails → unresolved-leftover copy; create never called.
  - `TestExecHypervCheckpointBackup_ConcurrentRunOfSameVMRefused`: lock stub busy → busy copy.
  - `TestExecHypervCheckpointBackup_StopDeletesCheckpoint`: cancel mid-upload → `backup stopped:`; delete ran with a live context.
  - `TestExecHypervCheckpointBackup_MergeStillRunningKeepsJournal`: merge stub never finishes within a shortened wait → success with a warning; entry `merging`; retrier started.
  - `TestCheckpointCleanupRetrier_RetriesInProcess`: first two recoveries fail, third succeeds → entry removed; stops.
  - `TestExecHypervCheckpointBackup_FallbackProviderRefusedBeforeCheckpoint`: `NewFallbackProvider(plain, …)` → in-place copy; create never called.
  - `TestExecHypervBackup_ExportMethodUnchanged`: no `backupMethod` and `"export"` → today's path; `"other"` → `unknown Hyper-V backup method`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervCheckpointBackup|TestCheckpointCleanupRetrier|TestExecHypervBackup_ExportMethodUnchanged' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command, then `cd agent && go test -race ./cmd/breeze-backup/ ./internal/backup/...`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint backup command, dark behind backupMethod (#13227)`

---

### Task 7: Lab test (Sonnet)

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_lab_test.go` (`//go:build lab && windows`)

**Interfaces:**
- Produces: `TestLabHypervCheckpointBackup`, driven through `executeCommand` like `TestLabHypervBackup`, with env vars `BREEZE_LAB_HV_METHOD=checkpoint`, `BREEZE_LAB_HV_ALLOW_CRASH=1` (optional), `BREEZE_LAB_HV_JOB_ID` (default a fixed UUID), `BREEZE_LAB_HV_EXPECT_DISK_FILES` (optional, comma-separated file names expected as disk nodes) and `BREEZE_LAB_HV_EXPECT` values `success | hyperv_checkpoint_unsupported | hyperv_checkpoint_consistency | staging_volume_low | stopped`. On every outcome it asserts: no checkpoint whose GUID this run journaled remains, every checkpoint present before the run is still present, the VM's `CheckpointType` equals its value before the run, the journal holds no entry for the VM. On success: the manifest validates; every object it lists exists in the store; the disk nodes' file names equal `BREEZE_LAB_HV_EXPECT_DISK_FILES` when set; no file name of a drive's live path after the run appears in the manifest.

- [ ] **Step 1: Write the test; build it:** `cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/` (compiles; it runs only on the lab host).
- [ ] **Step 2: Commit** `test(agent): lab run of a Hyper-V checkpoint backup (#13227)`

---

## Lab proof (required before merge)

On the lab Hyper-V host (nested; timing is not the point). Record each result in the PR body without host names. Pass condition for every scenario: no checkpoint of ours left, every pre-existing checkpoint still present, each VM's checkpoint type unchanged, no VM-sized file written outside the VM's own folders.

1. **Windows guest with SQL Server, running:** `success`; manifest `consistencyType: application`; SQL events 3197/3198 at the checkpoint time.
2. **Linux guest with `hv_vss_daemon`:** `success`. **Linux guest without it:** `hyperv_checkpoint_consistency` naming the daemon.
3. **VM with a user checkpoint chain of two** (spike A.7 shape: base ← user-A's disk ← user-B's disk): `hyperv_checkpoint_unsupported:` naming the VM and its checkpoint count, raised by the probe before any checkpoint is taken; nothing is uploaded (no three-file upload); no checkpoint of ours is created; user-A and user-B and their files are untouched afterwards. Also check the backstops: a VM whose current disk chain contains a checkpoint disk file (`.avhdx` or `.avhd`) without a listed checkpoint (for example an unfinished merge) is refused by the probe, and a checkpoint created between probe and backup is refused by the upload plan. *Changed by W06 (2026-12-05):* this scenario first expected a successful three-file upload. The W06 lab showed that a snapshot of a VM with its own checkpoints cannot be restored (`Compare-VM` reports `40002: Missing Checkpoint present.`), so the checkpoint method now refuses such a VM at backup time. The probe counts `Get-VMSnapshot` (a required field) and the refusal copy is in the overview's failure-token table.
4. **VM Off:** record the outcome (overview "not established").
5. **Pass-through disk attached:** `hyperv_checkpoint_unsupported`, before any checkpoint.
6. **Guard:** start with enough free space to pass the preflight; mid-upload fill the VM's disk volume with `fsutil file createnew` to below the floor → `staging_volume_low` naming that volume; then delete the fill file and confirm the merge completes and the message matches the outcome (deleted and merged, or still merging).
7. **Stop:** `BREEZE_LAB_HV_STOP_AFTER` mid-upload → `stopped`; checkpoint gone.
8. **Crash between create and delete:** kill the helper mid-upload, restart it → start-up recovery deletes our checkpoint by GUID, restores the checkpoint type, waits for the merge (check the helper log).
9. **Operator checkpoint named like ours:** create `breeze-backup-` + 32 hex by hand, back up the VM, restart the helper → the hand-made checkpoint is still there.

## Execution split and parallelism

Agent part of W05 (W05a is the API part), from `main` to `main`. Owns `agent/**`, the one `.github/workflows/ci.yml` line above, and the fixture copy only if W05a has not merged. Can run in parallel with W05a and W07a.

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 ∥ 2 ∥ 3 | `hyperv/checkpoint_manifest.go` / `backup/upload_inplace.go` / `hyperv/checkpoint_probe.go` + `checkpoint_run_*.go` (Task 3 creates the run files) |
| B | 4 ∥ 5 | `hyperv/checkpoint_lifecycle.go`, `checkpoint_run_*.go`, `backup/filelock*.go`, `ci.yml`, journal, `main.go` / `exec_hyperv_checkpoint_space.go`, `exec_hyperv_guard.go` |
| C | 6 alone | `exec_hyperv_checkpoint.go`, `exec_hyperv.go` |
| D | 7 alone | lab test |

Task 3 Step 0 (lab) gates Task 3's counter rule only. **Sonnet:** Task 7. Opus: Tasks 1 to 6. Concurrent subagents never commit; one commit per group.

## Verification before PR

```bash
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/
```

- Windows CI runs `TestVMLock_*` (the ci.yml line); the rest of Windows coverage is the cross-compile vet plus the lab proof.
- If W05a has merged, `git diff origin/main -- packages/shared/src/validators/__fixtures__/` must be empty.
- PR body: "dark: the helper does not advertise the checkpoint capability", the lab results, the Task 3 Step 0 counter rule.

## Decisions made in this plan

1. **The checkpoint type is set with `Set-VM` for the duration of `Checkpoint-VM` and restored in `finally`**; the journal makes it crash-safe.
2. **VM bound by id** after one exact-name resolution; **checkpoint bound by GUID** once created.
3. **Ownership is proven by the journal (intent, then GUID), never by a name.** A name-pattern sweep was rejected: an operator can create any name through the API's checkpoint route.
4. **Liveness is a per-VM OS file lock**, not a PID: the Windows `processAlive` in `cmd/breeze-backup` is a stub and PIDs are reused.
5. **No staged copy, ever,** and **the digest is of the bytes sent** (no immutable-source marker).
6. **Guard watches every volume holding a new differencing disk**; preflight sums each volume's concurrent write rates and counts each ancestor once.
7. **The journal entry lives until the merge is over;** cleanup is retried in-process and at start-up; the job's message states what cleanup achieved.
8. **A `Standard` checkpoint needs both the payload's permission and the agent's restorable switch;** `consistencyType` never selects it.
9. **A successful checkpoint backup is always attested** and uses the session's snapshot id.
