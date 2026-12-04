---
title: Hyper-V checkpoint backup W05b, agent backup engine (dark)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W05b (agent part; W05a is the API part)
depends_on: main (copies the W05a fixture verbatim)
status: drafted
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W05b: Agent Backup Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a `hyperv_backup` with `backupMethod: "checkpoint"` takes a `ProductionOnly` checkpoint of the VM, uploads the checkpoint's disks with their whole parent chain and the checkpoint's own configuration files straight from the host's volumes, publishes an attested v1 manifest, and deletes the checkpoint; it refuses unsupported VMs up front, guards the volumes the differencing disks grow on, and never leaves a checkpoint behind for long. Dark: the helper still reports write protocol 2, so no server dispatches it.

**Architecture:** Pure script builders and parsers in `agent/internal/backup/hyperv` (no build tag, tested on every OS) drive PowerShell through `runPSContext`; Windows-only runners sit behind seams. After resolving the VM once by exact name, every script addresses it by VM id. A per-host journal records each live backup checkpoint so a start-up sweep and a per-run sweep can delete leftovers and restore the VM's checkpoint type. The helper's new `execHypervCheckpointBackup` composes: probe → refusals → parent-volume preflight → create → capture → guard → in-place uploads → manifest → delete. Uploads use a new `backup.UploadSourceInPlace` that never stages a copy and checks the file's size and modification time against a baseline taken after the capture.

**Tech Stack:** Go 1.26, PowerShell 5.1 / Hyper-V module and CIM (`root\virtualization\v2`), existing `providers.DigestUploader`, `integrity` attestation.

**Spec:** spec Part 4 and "Decisions after the spike"; spike result conditions 1 to 4 and 6; overview "Shared contract".

**Baseline:** `main` with #13125 W01 to W03 merged (they are). Step 0: `git fetch origin main && git rebase origin/main`; confirm `grep -n "func watchStagingSpace" agent/cmd/breeze-backup/exec_hyperv_guard.go` and `grep -n "WriteProtocolVersion = 2" agent/internal/backup/storagesession/descriptor.go` hit.

## Code facts this plan builds on (verified on main)

- Today's upload falls back to a **full private copy in the staging directory** when a provider cannot report a digest (`agent/internal/backup/upload_digest.go:45-60,154-170`; `FallbackProvider` always answers `ErrDigestUnavailable`, `providers/fallback.go:58-65`). Only S3's immutable path checks size and modification time after the read (`providers/s3.go:351-361`); the brokered writer checks only that the bytes sent equal the size at open (`storagesession/write_provider.go:809-810`); the local provider checks neither. The checkpoint path therefore needs its own in-place upload with its own unchanged check (Task 2).
- `buildCheckpointScript` (`hyperv/vmselect.go:230-257`) selects the VM by exact **name** and deletes by exact checkpoint name; the new scripts bind by VM id after one name resolution (`resolveVMIDWith`, `vmselect.go:55`).
- `Checkpoint-VM` takes the VM's configured checkpoint type; the spike set it with `Set-VM -CheckpointType` first (spike A.8). The checkpoint's configuration then records `ProductionOnly` (spike A.5, `checkpointType=ProductionOnly` on the restored VM).
- `watchStagingSpace` watches one directory (`exec_hyperv_guard.go:99-150`); the differencing disks can sit on several volumes.

## No migration

Agent only.

## Global Constraints

- Checkpoint type `ProductionOnly`; **never** `Production`. Crash-consistent only as a deliberate `Standard` checkpoint, only when the payload's `allowCrashConsistent` is true **and** `checkpointCrashConsistentRestorable` is true (ships `false`; W06 decides). Its `.VMRS` is never uploaded.
- `IsSaved` must be `False` for a production checkpoint (CIM `Msvm_VirtualSystemSettingData`, `InstanceID='Microsoft:<checkpointId>'`).
- Upload set from `Get-VMSnapshot | Get-VMHardDiskDrive` of the named checkpoint, full parent chain, plus the checkpoint's own `.vmcx`, `.vmgs`, `.VMRS`; never the live configuration.
- Wait until the named checkpoint is listed **and** every live drive has switched to a new differencing disk before capturing (spike: up to 3.6 s; poll 500 ms, give up at 60 s).
- Refuse up front: pass-through disks, shared VHDX (`SupportPersistentReservations`), VHD Set (`.vhds`), `ReplicationMode` other than `None`, checkpoint type `Disabled`, VM state other than `Running` or `Off`, configuration not `.vmcx` (XML, configuration version below 6.2).
- Guard every volume that holds one of the checkpoint's differencing disks, every 10 s, floor = W01's `hypervGuardFloor`. Abort: stop uploading, delete the checkpoint by exact name on a non-cancelled context, fail with `staging_volume_low` naming the volume.
- Preflight per such volume: free ≥ `hypervHeadroom(total, system)` + `min(sum of the virtual sizes of the VM's disks on that volume, writeRate × expected upload seconds)`; expected upload seconds = bytes to upload ÷ `hypervCheckpointAssumedUploadRate` (6,250,000 B/s). Unknown write rate: refuse on the system volume, warn and use the virtual-size bound elsewhere.
- Checkpoint name: `breeze-backup-` + 32 lowercase hex. Journal: `filepath.Join(config.GetDataDir(), "backup", "hyperv-checkpoint-journal.json")`.
- One checkpoint backup per VM at a time in this helper.
- Write protocol stays **2** in this wave.
- Manifest v1 exactly as the overview; the Go validator passes the shared fixture.
- Agent code ships to customer machines: full rigor, tests first, one review round. No lab hostnames, IPs or names in the repo.

## Review Focus

1. **The VM's own checkpoint type left at `ProductionOnly`** after a crash between `Set-VM` and the restore. Expected: the create script restores it in `finally`; the journal records the original so the start-up sweep restores it too. Pinned by Task 4 (`TestBuildCreateBackupCheckpointScript_RestoresTypeInFinally`, `TestSweepBackupCheckpoints_RestoresOriginalType`).
2. **A second run of the same VM deletes the first run's live checkpoint** in its per-run sweep. Expected: the second run is refused while the first holds the VM's lock; the sweep skips entries owned by a live run. Pinned by Task 6 (`TestExecHypervCheckpointBackup_ConcurrentRunOfSameVMRefused`) and Task 4 (`TestSweepBackupCheckpoints_SkipsLiveOwner`).
3. **A destination that cannot upload in place silently stages a VM-sized copy** (the fallback in `upload_digest.go`). Expected: refused before the checkpoint is taken. Pinned by Task 2 (`TestUploadSourceInPlace_RefusesStagedFallback`) and Task 6 (`TestExecHypervCheckpointBackup_FallbackProviderRefusedBeforeCheckpoint`).
4. **The abort's checkpoint delete itself fails near the floor.** Expected: the failure is reported in the job's error, the journal keeps the entry, and the next run or start-up deletes it; a run refuses to stack a second checkpoint while the first cannot be deleted. Pinned by Task 6 (`TestExecHypervCheckpointBackup_AbortDeleteFailureIsReportedAndJournaled`, `TestExecHypervCheckpointBackup_UndeletableLeftoverRefusesRun`).
5. **`backup_stop` mid-upload.** Expected: the upload stops, the checkpoint is deleted on a fresh bounded context, the result starts `backup stopped:`. Pinned by Task 6 (`TestExecHypervCheckpointBackup_StopDeletesCheckpoint`).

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
  - `func (m *CheckpointManifest) Validate() error` — every overview invariant, errors joined; paths through `securefs.ValidateWindowsComponents`.
  - `func AssignRestorePaths(disks []CheckpointDisk, names []string) []CheckpointDisk` — `Virtual Hard Disks/<name>`, collisions `<stem>~<n><ext>`.
  - `const RoleDisk, RoleVMCX, RoleVMGS, RoleVMRS = "disk", "vmcx", "vmgs", "vmrs"`.

- [ ] **Step 1: Write the failing tests**
  - `TestCheckpointManifest_SharedFixtureValidates`: reads `../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`, unmarshals, `Validate() == nil`, re-marshal and unmarshal round-trips equal (`reflect.DeepEqual`).
  - `TestCheckpointManifest_Validate` (table, same mutations as W05a Task 1's table) → each a non-nil error naming the id or path.
  - `TestAssignRestorePaths_RenamesCaseInsensitiveCollisions`: names `APP01.vhdx`, `data.vhdx`, `DATA.vhdx` → `Virtual Hard Disks/APP01.vhdx`, `Virtual Hard Disks/data.vhdx`, `Virtual Hard Disks/DATA~2.vhdx`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestCheckpointManifest|TestAssignRestorePaths' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint manifest v1 types and validator (#<wave>)`

---

### Task 2: In-place upload with an unchanged check

**Files:**
- Create: `agent/internal/backup/upload_inplace.go`, `upload_inplace_test.go`

**Interfaces:**
- Produces (package `backup`):
  - `var ErrInPlaceUploadUnsupported = errors.New("this backup destination cannot upload a file in place")`
  - `var ErrSourceChanged = errors.New("source file changed during the upload")`
  - `type SourceBaseline struct { Size int64; ModTime time.Time }`; `func StatBaseline(path string) (SourceBaseline, error)`
  - `func UploadSourceInPlace(ctx context.Context, provider providers.BackupProvider, localPath, remotePath string, base SourceBaseline) (providers.UploadDigest, error)` — requires `providers.DigestUploader`; calls it with `providers.WithImmutableSource(ctx)`; `ErrDigestUnavailable` → `ErrInPlaceUploadUnsupported` (wrapped with the provider type), never a staged copy; after success re-stats and compares to `base` and checks `digest.Size == base.Size`, else `ErrSourceChanged` (wrapped with the path). A cancelled ctx returns `ctx.Err()`.
  - `func CanUploadInPlace(provider providers.BackupProvider) bool` — true for a `DigestUploader` that is not a `*providers.FallbackProvider`.

- [ ] **Step 1: Write the failing tests** (fake `DigestUploader` providers)
  - `TestUploadSourceInPlace_RefusesStagedFallback`: provider returns `ErrDigestUnavailable` → `errors.Is(err, ErrInPlaceUploadUnsupported)`; the temp dir holds no `breeze-upload-*` file.
  - `TestUploadSourceInPlace_FailsWhenSourceChanged`: the fake's upload appends a byte to the source → `errors.Is(err, ErrSourceChanged)`; a variant that only bumps the mtime (`os.Chtimes`) fails the same way.
  - `TestUploadSourceInPlace_PassesUnchangedSource`: digest returned; baseline taken before matches.
  - `TestUploadSourceInPlace_MarksImmutableSource`: the fake sees `providers.IsImmutableSource(ctx) == true`.
  - `TestCanUploadInPlace`: local and fake digest uploader true; `providers.NewFallbackProvider(a, b)` false; a plain `BackupProvider` false.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/ -run 'TestUploadSourceInPlace|TestCanUploadInPlace' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && go test -race ./internal/backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): in-place upload that never stages a copy and checks the source did not change (#<wave>)`

---

### Task 3: Probe and up-front refusals

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_probe.go` (no build tag: script builder, parser, refusal), `checkpoint_probe_test.go`
- Create: `agent/internal/backup/hyperv/checkpoint_run_windows.go` (`ProbeCheckpointVM`), `checkpoint_run_stub.go` (`//go:build !windows`, `ErrHyperVNotSupported`)

**Interfaces:**
- Produces:
  - `type CheckpointProbe struct { VMID, Name, State, CheckpointType, ReplicationMode, ConfigurationVersion, ConfigurationFile, GuestOS string; Generation int; VTPM bool; PassThroughDisks, SharedVHDX, VHDSets int; Disks []ProbeDisk; WriteBytesPerSec *float64 }`
  - `type ProbeDisk struct { Path string; FileSize, VirtualSize int64; ChainPaths []string }` (current drives; `ChainPaths` leaf to base).
  - `func buildCheckpointProbeScript(vmName string) (string, error)` — `psEstimateSelectVM` (`preflight_parse.go`) then one JSON line; write rate from `Get-Counter '\Hyper-V Virtual Storage Device(*)\Write Bytes/sec' -SampleInterval 5 -MaxSamples 12`, averaged over instances whose name matches one of the VM's disk paths by the rule recorded in Step 0; any counter error → `writeBytesPerSec: null`.
  - `func parseCheckpointProbe(out string) (CheckpointProbe, error)` (last JSON line; `vmSelection` handling as `parseExportEstimate`).
  - `func ProbeCheckpointVM(ctx context.Context, vmName string) (CheckpointProbe, error)`; timeout `checkpointProbeTimeout = 3 * time.Minute`.
  - `func CheckpointRefusal(p CheckpointProbe) error` — first matching rule, exact copy below, error wraps `ErrCheckpointUnsupported`.
  - `const hypervCheckpointUnsupportedToken = "hyperv_checkpoint_unsupported"`
- Exact copy (`%q` VM name):
  - pass-through: `hyperv_checkpoint_unsupported: VM %q has %d pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.`
  - shared: `hyperv_checkpoint_unsupported: VM %q has a shared virtual hard disk (shared VHDX or VHD Set), which checkpoint backups do not support yet. Back it up with the export method.`
  - replica: `hyperv_checkpoint_unsupported: VM %q takes part in Hyper-V Replica (replication mode %s), which checkpoint backups do not support yet. Back it up with the export method.`
  - disabled: `hyperv_checkpoint_unsupported: checkpoints are disabled for VM %q. Enable production checkpoints for it in Hyper-V Manager, or back it up with the export method.`
  - state: `hyperv_checkpoint_unsupported: VM %q is %s; a checkpoint backup needs it Running or Off. Start or shut down the VM, or back it up with the export method.`
  - xml: `hyperv_checkpoint_unsupported: VM %q uses configuration version %s, which stores its configuration as XML; checkpoint backups need version 6.2 or later. Upgrade its configuration version, or back it up with the export method.`

- [ ] **Step 0: Lab measurement (before code).** On the lab Hyper-V host, with a test VM writing (diskspd), run `Get-Counter -ListSet 'Hyper-V Virtual Storage Device' | Select-Object -ExpandProperty PathsWithInstances` and record how an instance name is derived from the VM's disk path (the spike did not record it). Also record: the time from `Checkpoint-VM` returning to the named checkpoint listed and every drive switched (three tries), and whether `ProductionOnly` on an **Off** VM succeeds with `IsSaved = False`. Write the matching rule and the results into a comment on `buildCheckpointProbeScript` (date, host OS build; no host names). If the counter cannot be matched to a VM's disks, stop and report: the preflight falls back to the virtual-size bound for every VM.
- [ ] **Step 1: Write the failing tests** (all OSes)
  - `TestBuildCheckpointProbeScript_SelectsByExactNameAndReportsFacts`: contains `$_.Name -eq $name`, `SupportPersistentReservations`, `.vhds`, `ReplicationMode`, `CheckpointType`, `ConfigurationVersion`, `Get-Counter`, `Msvm_KvpExchangeComponent` (guest OS name); `selectsByNameParameter(script)` false; empty name errors.
  - `TestParseCheckpointProbe`: full JSON → struct; `writeBytesPerSec: null` → nil; single-element arrays rendered as objects; not_found / ambiguous → the estimate sentinels.
  - `TestCheckpointRefusal` (table): one row per rule with the exact string; a supported Running VM and a supported Off VM → nil; rule order (pass-through wins over state).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCheckpointProbeScript|TestParseCheckpointProbe|TestCheckpointRefusal' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/`. Expected: PASS, vet clean.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint backup probe and up-front refusals (#<wave>)`

---

### Task 4: Checkpoint lifecycle, capture, journal and sweeps

**Files:**
- Create: `agent/internal/backup/hyperv/checkpoint_lifecycle.go` (no build tag: script builders, parsers), `checkpoint_lifecycle_test.go`
- Modify: `agent/internal/backup/hyperv/checkpoint_run_windows.go`, `checkpoint_run_stub.go` (runners)
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_journal.go`, `exec_hyperv_checkpoint_journal_test.go`
- Modify: `agent/cmd/breeze-backup/main.go:298` (start-up sweep, beside `sweepOrphanedHypervStagingAtStartup`)

**Interfaces:**
- Produces (package `hyperv`):
  - `type CheckpointRequest struct { VMID, Name, Type string }` (`Type` is `ProductionOnly` or `Standard`; anything else is an error, and `Production` is rejected by name).
  - `type CreatedCheckpoint struct { CheckpointID, OriginalCheckpointType string; IsSaved bool; LiveDiskPaths []string }`
  - `func buildCreateBackupCheckpointScript(r CheckpointRequest) (string, error)` — `Get-VM -Id`; `$orig = $vm.CheckpointType`; `try { Set-VM -VM $vm -CheckpointType <Type>; Checkpoint-VM -VM $vm -SnapshotName $cpName } finally { Set-VM -VM $vm -CheckpointType $orig }`; then poll every 500 ms up to 60 s until exactly one `Get-VMSnapshot -VM $vm` has `Name -eq $cpName` **and** no live drive path is the same as before the checkpoint; then `IsSaved` from CIM; prints one JSON line.
  - `func parseCheckpointCreated(out string) (CreatedCheckpoint, error)`
  - `func buildCaptureCheckpointScript(vmID, checkpointID string) (string, error)` — `Get-VMSnapshot -Id`; drives from `Get-VMHardDiskDrive -VMSnapshot $cp` (controller type, number, location, path); for each path the `Get-VHD` chain via `ParentPath` (path, `VhdFormat`, `VhdType`, `FileSize`, `Size`); configuration files from CIM `ConfigurationDataRoot` + `ConfigurationFile` and the same stem's `.vmgs` / `.VMRS`; `vtpm` from `Get-VMSecurity`; JSON.
  - `type CapturedCheckpoint struct { Attachments []CapturedAttachment; Chains map[string][]CapturedVHD; ConfigFiles []string; Generation int; ConfigurationVersion string; VTPM bool }`; `func parseCapturedCheckpoint(out string) (CapturedCheckpoint, error)`
  - `func buildDeleteBackupCheckpointScript(vmID, name string, waitMerge time.Duration) (string, error)` — exact-name filter as `buildCheckpointScript`, `Remove-VMSnapshot`, then poll until the VM status is not merging and no live drive is the checkpoint's differencing disk, up to `waitMerge`; prints `{"deleted":true,"merged":<bool>}`.
  - `func buildRestoreCheckpointTypeScript(vmID, checkpointType string) (string, error)`
  - `func buildListBackupCheckpointsScript() string` — every VM's checkpoints whose name matches `^breeze-backup-[0-9a-f]{32}$`, with VM id, creation time.
  - Runners (Windows; stubs elsewhere): `CreateBackupCheckpoint(ctx, r)`, `CaptureCheckpoint(ctx, vmID, cpID)`, `DeleteBackupCheckpoint(ctx, vmID, name, waitMerge) (merged bool, err error)`, `RestoreCheckpointType(ctx, vmID, t)`, `ListBackupCheckpoints(ctx)`.
  - `const CheckpointNamePrefix = "breeze-backup-"`; `func NewBackupCheckpointName() string`.
- Produces (package `main`):
  - `type checkpointJournalEntry struct { VMID, VMName, CheckpointName, OriginalCheckpointType string; PID int; StartedAt time.Time }`
  - `var hypervCheckpointJournalPath = func() string` (seam; `config.GetDataDir()/backup/hyperv-checkpoint-journal.json`), file mode 0600, writes via temp + rename under a mutex.
  - `func journalAddCheckpoint(e checkpointJournalEntry) error`, `func journalRemoveCheckpoint(vmID, name string) error`, `func journalEntries() ([]checkpointJournalEntry, error)`
  - `func sweepBackupCheckpoints(ctx context.Context, vmID string, live func(vmID, name string) bool) (deleted int, err error)` — `vmID == ""` = every VM. Deletes journaled checkpoints whose owner is not live (`live` false and `processAlive(PID)` false), restores their `OriginalCheckpointType`, removes the entry; then, from `ListBackupCheckpoints`, deletes name-pattern matches with no journal entry that are older than 24 h. Returns the first delete error with the rest attempted.
  - Start-up: on Windows, `go sweepBackupCheckpoints(ctxWithTimeout(10*time.Minute), "", noneLive)` after the staging sweep; logs counts and errors.
- Seams for tests in `cmd/breeze-backup`: `createBackupCheckpoint`, `captureCheckpoint`, `deleteBackupCheckpoint`, `restoreCheckpointType`, `listBackupCheckpoints`, `probeCheckpointVM` (vars bound to the `hyperv` functions).

- [ ] **Step 1: Write the failing tests**
  - `TestBuildCreateBackupCheckpointScript_UsesProductionOnlyNeverProduction`: `Type: "ProductionOnly"` → contains `-CheckpointType ProductionOnly`, never `-CheckpointType Production\b`; `Type: "Production"` → error; invalid VM id → error.
  - `TestBuildCreateBackupCheckpointScript_RestoresTypeInFinally`: the `Set-VM … $orig` sits inside a `finally` block that follows the `Checkpoint-VM`.
  - `TestBuildCreateBackupCheckpointScript_WaitsUntilListedAndSwitched`: contains the `Name -eq $cpName` poll, the 500 ms sleep, a 60 s deadline and the live-path comparison.
  - `TestParseCheckpointCreated_IsSavedTrueRefused`: parse succeeds and `IsSaved` is reported; (the refusal itself is Task 6's).
  - `TestBuildCaptureCheckpointScript_ReadsDisksFromTheCheckpointObject`: contains `Get-VMHardDiskDrive -VMSnapshot`, `ParentPath`, `ConfigurationDataRoot`; never `Get-VMHardDiskDrive -VM ` for the upload set.
  - `TestParseCapturedCheckpoint`: a two-attachment fixture with a three-file chain on one and a base on the other.
  - `TestBuildDeleteBackupCheckpointScript_ExactNameOnly`: exact-name filter, refuses ambiguity, never a wildcard.
  - Journal (`exec_hyperv_checkpoint_journal_test.go`, temp path seam): `TestCheckpointJournal_AddRemoveRoundTrip`; `TestSweepBackupCheckpoints_DeletesOnlyDeadJournaledRuns` (dead PID deleted, live PID kept); `TestSweepBackupCheckpoints_SkipsLiveOwner` (`live` true kept); `TestSweepBackupCheckpoints_RestoresOriginalType`; `TestSweepBackupCheckpoints_DeletesOldUnjournaledPatternMatchesOnly` (25 h old pattern match deleted; 1 h old kept; a user checkpoint named `breeze-backup-x` kept); `TestSweepBackupCheckpoints_ReportsDeleteError` (entry kept).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildCreateBackupCheckpointScript|TestParseCheckpointCreated|TestBuildCaptureCheckpointScript|TestParseCapturedCheckpoint|TestBuildDeleteBackupCheckpointScript' -v && go test -race ./cmd/breeze-backup/ -run 'TestCheckpointJournal|TestSweepBackupCheckpoints' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same commands and `cd agent && GOOS=windows go vet ./internal/backup/hyperv/ ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V backup checkpoint lifecycle, capture, journal and sweeps (#<wave>)`

---

### Task 5: Parent-volume preflight and multi-volume guard

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint_space.go`, `exec_hyperv_checkpoint_space_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_guard.go:99-150` (`watchStagingSpace` becomes a one-target call of the new function; behaviour unchanged)

**Interfaces:**
- Consumes: `hypervVolumeSpace`, `hypervIsSystemVolume`, `hypervVolumeKey`, `hypervHeadroom`, `hypervGuardFloor`, `formatGiB`, `hypervStagingLowToken`.
- Produces:
  - `const hypervCheckpointAssumedUploadRate = int64(6_250_000)` (bytes per second; overview decision 4; W08 recalibrates).
  - `type checkpointVolumeNeed struct { Dir string; VirtualBytes int64 }` (one per volume holding a VM disk).
  - `func preflightCheckpointVolumes(vmName string, needs []checkpointVolumeNeed, uploadBytes int64, writeRate *float64) (warnings []string, err error)` — per volume as the Global Constraints rule; refusal copy: `staging_volume_low: not enough free space for the checkpoint backup of VM %q: %s (the volume holding its virtual disks) needs about %s (an estimated %s of changes while it uploads, plus %s headroom) but has only %s free. Free up space on %s, or back this VM up with the export method.`; unknown rate on the system volume: `staging_volume_low: refusing the checkpoint backup of VM %q: the write rate of its disks cannot be read and they are on the system volume %s. Back this VM up with the export method.`
  - `type guardTarget struct { Dir, Operation string; Need int64; Low func(info volinfo.Info, floor int64) error }`
  - `func watchVolumesSpace(parent context.Context, targets []guardTarget) (ctx context.Context, stop func())` — samples each target's volume once per interval (deduplicated by `hypervVolumeKey`); the first below its floor cancels with the error its `Low` builds; read errors as today.
  - `type checkpointVolumeLowError struct { VMName, Root string; Free, Floor int64 }` — `Error()`: `staging_volume_low: the checkpoint backup of VM %q was stopped because free space on %s (the volume holding its virtual disks) fell to %s, below the %s floor. The backup checkpoint was deleted, so its differencing disk merges back into the VM's disks. Free up space on %s, or back this VM up with the export method.`

- [ ] **Step 1: Write the failing tests**
  - `TestPreflightCheckpointVolumes_WriteRateRule` (table): rate 2 MB/s, upload 6.25 GB (1,000 s) → estimate 2 GB; rate 100 MB/s with virtual bytes 40 GiB → capped at 40 GiB; headroom per `hypervHeadroom`; shortfall → the exact refusal; fits → nil.
  - `TestPreflightCheckpointVolumes_UnknownRate`: system volume → refusal copy; data volume → warning and the virtual-size bound applied.
  - `TestPreflightCheckpointVolumes_ChecksEachVolume`: two volumes, the second short → refusal names the second root.
  - `TestWatchVolumesSpace_TripsOnAnyVolume`: two targets on two stub roots; the second drops below floor → `context.Cause` is a `*checkpointVolumeLowError` naming the second root.
  - `TestWatchStagingSpace_UnchangedBehaviour`: the existing guard tests stay green (run them).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestPreflightCheckpointVolumes|TestWatchVolumesSpace|TestWatchStagingSpace' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): free-space preflight and guard on the volumes a backup checkpoint grows on (#<wave>)`

---

### Task 6: The checkpoint backup command

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_checkpoint.go`, `exec_hyperv_checkpoint_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:255-276` (payload struct gains `BackupMethod string \`json:"backupMethod"\`` and `AllowCrashConsistent bool \`json:"allowCrashConsistent"\``; after the provider and encryption checks, `if p.BackupMethod == "checkpoint" { return execHypervCheckpointBackup(ctx, p, payload, mgr, provider) }`; any other non-empty value other than `export` fails `unknown Hyper-V backup method %q`)

**Interfaces:**
- Consumes: everything in Tasks 1 to 5; `attestProviderBackedSnapshot` (`exec_hyperv.go:774`), `backup.PublishControlObject`, `newHypervSnapshotID`, `hypervStoppedResult`, `appendHypervNotice`.
- Produces:
  - `var checkpointCrashConsistentRestorable = false` (a package variable so tests can set it; production code never assigns it; W06 may change its initial value; overview decision 3).
  - `const hypervCheckpointMergeWait = 30 * time.Minute`, `const hypervCheckpointCleanupTimeout = 5 * time.Minute`, `const hypervCheckpointLongChainWarn = 5`.
  - `var hypervCheckpointVMLocks` (per-VM-id `sync.Mutex` map with `TryLock`).
  - `func execHypervCheckpointBackup(ctx context.Context, p hypervBackupPayload, payload json.RawMessage, mgr *backup.BackupManager, provider providers.BackupProvider) backupipc.BackupCommandResult` (the payload struct is named `hypervBackupPayload` by this task).
  - Consistency copy (Task 5 of W05a classifies it):
    - refused: `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM %q: %s. %s` — cause = first meaningful line of the error; fix by `GuestOS`: Windows `Check that the Hyper-V Volume Shadow Copy Requestor integration service is enabled for the VM and running in the guest.`; Linux `Install and start hv_vss_daemon in the guest (on Ubuntu, the linux-cloud-tools package for the running kernel).`; unknown: both sentences, the second prefixed `If it is a Linux guest: `. Suffix when the fallback was not allowed or not available: ` Or back it up with the export method.`
    - saved: `hyperv_checkpoint_consistency: the checkpoint Hyper-V took of VM %q holds saved memory (IsSaved = True), so it is not a production checkpoint; it was deleted and nothing was uploaded.`
  - Order of operations (the plan's algorithm; each step's failure path in brackets):
    1. `CanUploadInPlace(provider)` [refuse `hyperv_checkpoint_unsupported: this backup destination cannot read a VM disk in place (%T); the checkpoint method never stages a local copy. Use the export method for this destination.`].
    2. `probeCheckpointVM` → `CheckpointRefusal` [refuse]; take the VM lock [refuse `another backup of VM %q is already running on this host`].
    3. `sweepBackupCheckpoints(ctx, vmID, live)` [an undeletable leftover refuses the run, naming it].
    4. `preflightCheckpointVolumes` with the probe's disks and rate [refuse].
    5. Journal add, `createBackupCheckpoint` with `ProductionOnly` (or `Standard` when the payload's `consistencyType` is `crash`, or on a production refusal when allowed and restorable) [production refused → consistency copy; `IsSaved` true when production asked → delete, consistency copy].
    6. `captureCheckpoint`; build nodes (base to leaf, dedupe by path case-insensitively), `AssignRestorePaths`, attachments; warn when a chain exceeds `hypervCheckpointLongChainWarn`.
    7. `StatBaseline` every file **now** (after capture), then start `watchVolumesSpace` on the volumes of `CreatedCheckpoint.LiveDiskPaths`.
    8. Upload: configuration files, then disks base to leaf, each with `UploadSourceInPlace` to `snapshots/<id>/files/<sourcePath>`; the `vmrs` file is skipped when crash-consistent.
    9. Build the manifest, `Validate()`, publish, attest.
    10. Stop the guard; `deleteBackupCheckpoint` with `hypervCheckpointMergeWait` on `context.WithTimeout(context.WithoutCancel(ctx), hypervCheckpointMergeWait+hypervCheckpointCleanupTimeout)`; journal remove on success; merge not finished in time → warning.
    - Any failure or stop after step 5: delete the checkpoint the same way, delete uploaded objects (`cleanupHypervSnapshot`), and append, if the delete failed: ` The backup checkpoint %q could not be deleted (%s); it will be removed before the next backup of this VM or when the backup service next starts.` (journal kept).
  - Result: `backupType: "application"`, metadata `backupKind: "hyperv_checkpoint"`, `vmId`, `vmName`, `checkpointType`, `consistencyType` (achieved), `checkpointSchemaVersion: 1`, `diskCount`, `vtpm`, `durationMs`, `storagePrefix`, `warnings`; `snapshot.files` = manifest files.

- [ ] **Step 1: Write the failing tests** (seams stubbed; local provider into a temp dir; source "disks" are temp files)
  - `TestExecHypervCheckpointBackup_UploadsEveryAncestorAndCheckpointConfig`: capture with a three-file chain + one base + three config files → stored objects are exactly the seven keys; manifest validates; every ancestor has a `files[]` entry; metadata `backupKind == "hyperv_checkpoint"`.
  - `TestExecHypervCheckpointBackup_BaselineTakenAfterCapture`: the stubbed capture rewrites a source file's mtime; the upload still succeeds (baseline after capture); a rewrite during upload fails with `ErrSourceChanged` text and the checkpoint is deleted.
  - `TestExecHypervCheckpointBackup_ProductionRefusedNamesGuestCause` (table: Windows, Linux, unknown) → exact consistency copy; no object uploaded; journal empty.
  - `TestExecHypervCheckpointBackup_IsSavedTrueRefused`: created with `IsSaved: true` → saved copy; delete called.
  - `TestExecHypervCheckpointBackup_CrashFallbackSkipsVMRS`: with `checkpointCrashConsistentRestorable` set `true` for the test (restored in `t.Cleanup`) and `allowCrashConsistent: true`, production refused → second create with `Standard`; no `vmrs` object; `consistencyType: "crash"`. With it `false` → consistency copy with the export suffix.
  - `TestExecHypervCheckpointBackup_GuardAbortDeletesCheckpoint`: upload blocks; a stub volume drops below floor → `staging_volume_low` prefix, copy names the root, delete called on a live context, uploaded objects removed.
  - `TestExecHypervCheckpointBackup_AbortDeleteFailureIsReportedAndJournaled`: delete fails → error contains the "could not be deleted" sentence; journal still has the entry.
  - `TestExecHypervCheckpointBackup_UndeletableLeftoverRefusesRun`: journal holds a dead entry for the VM whose delete fails → refused before create.
  - `TestExecHypervCheckpointBackup_StopDeletesCheckpoint`: cancel the parent mid-upload → `backup stopped:`; delete ran with a live context.
  - `TestExecHypervCheckpointBackup_ConcurrentRunOfSameVMRefused`.
  - `TestExecHypervCheckpointBackup_FallbackProviderRefusedBeforeCheckpoint`: `NewFallbackProvider` → refused; create never called.
  - `TestExecHypervBackup_ExportMethodUnchanged`: no `backupMethod` and `"export"` → today's path (export seam called, checkpoint seams not); `"other"` → `unknown Hyper-V backup method`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervCheckpointBackup|TestExecHypervBackup_ExportMethodUnchanged' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command, then `cd agent && go test -race ./cmd/breeze-backup/ ./internal/backup/...`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): Hyper-V checkpoint backup command, dark behind backupMethod (#<wave>)`

---

### Task 7: Lab test (Sonnet)

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_lab_test.go` (`//go:build lab && windows`)

**Interfaces:**
- Produces: `TestLabHypervCheckpointBackup`, driven through `executeCommand` like `TestLabHypervBackup`, with env vars `BREEZE_LAB_HV_METHOD=checkpoint`, `BREEZE_LAB_HV_ALLOW_CRASH=1` (optional), and `BREEZE_LAB_HV_EXPECT` values `success | hyperv_checkpoint_unsupported | hyperv_checkpoint_consistency | staging_volume_low | stopped`. On every outcome it asserts: no checkpoint named `breeze-backup-*` remains on the VM, the VM's `CheckpointType` equals its value before the run, and the journal holds no entry for the VM. On success it asserts the manifest validates and every object it lists exists in the store.

- [ ] **Step 1: Write the test; build it:** `cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/` (compiles; it runs only on the lab host).
- [ ] **Step 2: Commit** `test(agent): lab run of a Hyper-V checkpoint backup (#<wave>)`

---

## Lab proof (required before merge)

On the lab Hyper-V host (nested; timing is not the point). Record each result in the PR body without host names. Pass condition for every scenario: no `breeze-backup-*` checkpoint left, each VM's checkpoint type unchanged, no VM-sized file written outside the VM's own folders.

1. **Windows guest with SQL Server, running:** `success`; manifest `consistencyType: application`; SQL events 3197/3198 at the checkpoint time.
2. **Linux guest with `hv_vss_daemon`:** `success`. **Linux guest without it:** `hyperv_checkpoint_consistency` naming the daemon.
3. **VM with a user checkpoint chain of two:** `success`; the manifest lists four disk nodes for that drive; the user checkpoints and their files are untouched afterwards.
4. **VM Off:** record the outcome (overview "not established").
5. **Pass-through disk attached:** `hyperv_checkpoint_unsupported`, before any checkpoint.
6. **Guard:** fill the VM's disk volume with `fsutil file createnew` below the floor mid-upload → `staging_volume_low` naming that volume; checkpoint gone; merged.
7. **Stop:** `BREEZE_LAB_HV_STOP_AFTER` mid-upload → `stopped`; checkpoint gone.
8. **Crash between create and delete:** kill the helper mid-upload, restart it → the start-up sweep deletes the checkpoint and restores the checkpoint type (check the helper log).

## Execution split and parallelism

Agent part of W05 (W05a is the API part), from `main` to `main`. Owns `agent/**` (and the fixture copy only if W05a has not merged). Can run in parallel with W05a and W07a.

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 ∥ 2 ∥ 3 | `hyperv/checkpoint_manifest.go` / `backup/upload_inplace.go` / `hyperv/checkpoint_probe.go` + `checkpoint_run_*.go` (Task 3 creates the run files) |
| B | 4 ∥ 5 | `hyperv/checkpoint_lifecycle.go`, `checkpoint_run_*.go`, journal, `main.go` / `exec_hyperv_checkpoint_space.go`, `exec_hyperv_guard.go` |
| C | 6 alone | `exec_hyperv_checkpoint.go`, `exec_hyperv.go` |
| D | 7 alone | lab test |

Task 3 Step 0 (lab) gates Task 3's counter rule only; the rest of group A does not wait for it. **Sonnet:** Task 7. Opus: Tasks 1 to 6. Concurrent subagents never commit; one commit per group.

## Verification before PR

```bash
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
cd agent && GOOS=windows GOARCH=amd64 go test -c -tags lab -o /tmp/breeze-backup-lab.test.exe ./cmd/breeze-backup/
```

- `cmd/breeze-backup` and `internal/backup/hyperv` are not in the Windows CI test list; Windows coverage is the cross-compile vet plus the lab proof.
- If W05a has merged, `git diff origin/main -- packages/shared/src/validators/__fixtures__/` must be empty.
- PR body: "dark: write protocol stays 2", the lab results, the Task 3 Step 0 counter rule.

## Decisions made in this plan

1. **The checkpoint type is set with `Set-VM` for the duration of `Checkpoint-VM` and restored in `finally`**, the mechanism the spike verified; the journal makes it crash-safe. WMI recovery checkpoints were not tested and are out of scope.
2. **VM bound by id** after one exact-name resolution.
3. **No staged copy, ever:** a destination that cannot upload in place is refused before the checkpoint.
4. **The unchanged check is the helper's own** (size, modification time, digest length), on every provider.
5. **Guard watches every volume holding a new differencing disk**, deduplicated; preflight runs per volume holding the VM's disks.
6. **Delete waits for the merge** (up to 30 min) so the run's end means the volume is back to normal; a slow merge is a warning, not a failure.
7. **Leftovers are swept per VM before each run and for all VMs at start-up**, journal first, name pattern older than 24 h second.
8. **Saved, Paused, checkpoints-disabled and XML-configuration VMs are refused** (overview decision 6).
9. **Crash-consistent fallback is built but off** until W06 proves the restore.
