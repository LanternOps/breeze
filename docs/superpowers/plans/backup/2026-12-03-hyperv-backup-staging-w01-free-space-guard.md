---
title: Hyper-V backup staging W01, free-space guard (spec Part 1)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
wave: W01
status: drafted
---

# Hyper-V Backup Staging W01: Free-Space Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Hyper-V backup or restore never drives its staging volume to zero: it refuses up front with stricter headroom, aborts cleanly when free space falls below a floor while it runs, can be stopped by `backup_stop`, and reports a `staging_volume_low` failure the console classifies on its own.

**Architecture:** A new leaf package `agent/internal/volinfo` answers "which volume holds this path, how much is free, how big is it, is it the system volume", walking up to the nearest existing ancestor (the algorithm `rebuild` already uses, which now delegates to it). The helper's preflight (`exec_hyperv_preflight.go`) becomes a pure evaluator over that answer plus the spec's headroom rules. Export-VM moves onto the cancellable PowerShell runner and takes a context; a guard goroutine samples free space every 10 s and cancels that context with a typed cause, after which the export job is stopped in VMMS, a crash-mode VM is restarted, and the staging directory is removed. The failure text carries a fixed `staging_volume_low` token that the shared read-side classifier maps to a new category.

**Tech Stack:** Go 1.26 (agent, `golang.org/x/sys/windows`, gopsutil v3), PowerShell/CIM (Hyper-V WMI v2), TypeScript (`@breeze/shared` classifier, Vitest), React locales, Starlight MDX.

**Spec:** `docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md`, Part 1 and the Docs and Testing sections.

**Baseline:** written against `main` at `77a0f584ba`. Every `file:line` below was read on that tree. Step 0 of the wave: `git fetch origin main && git rebase origin/main`, then re-check the anchors in Tasks 3 to 7 (they move if anything touched `exec_hyperv*.go`).

## Global Constraints

- Preflight headroom: the larger of **10 GiB** and **10%** of the volume; on the system volume the larger of **20 GiB** and **15%**. Replaces the flat 1 GiB (`exec_hyperv_preflight.go:31`).
- Size unknown or free space unreadable: **refuse** when staging is on the system volume; elsewhere proceed with a warning, as today.
- Free space is read from the **nearest existing ancestor** of the staging directory, never the drive root.
- The estimate resolves the VM by **exact name** (`-eq`), matching the export; never `Get-VM -Name`.
- Live guard: sample the staging volume every **10 seconds** while Export-VM runs, while the upload runs, and while a Hyper-V restore downloads.
- Guard floor: the larger of **5 GiB** and **5%** of the volume. Below it: stop the export, remove the staging directory, restart the VM if crash mode saved it, fail with failure category **`staging_volume_low`**.
- The failure summary states the volume, the free space at abort, the amount needed, and the two fixes (free space, or set a staging location).
- `backup_stop` cancels a running Hyper-V backup or restore.
- New web locale keys go in all 8 locales: `en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR` (verified on disk under `apps/web/src/locales/`).
- Agent code ships to customer machines: full rigor, tests first, one independent review round.
- Never commit lab hostnames, IPs or tailnet names (public repo).

## Review Focus

1. **VMMS keeps writing after `powershell.exe` is killed.** Export-VM is a VMMS job; killing the client process is not known to stop it (inferred, not verified). Expected: the job is terminated through CIM before the directory is removed, and removal retries. Pinned by Task 4 (`TestExportVMWith_CancelledExportStopsTheVMMSJobThenRestartsTheVM`) and Task 5 (`TestRemoveHypervStagingDir_RetriesUntilRemoved`), and by lab scenario 3.
2. **A crash-consistent VM left Saved after an abort or a stop.** The restart must not run on the cancelled context (it would never start). Pinned by Task 4 (`...ThenRestartsTheVM` asserts the Start-VM context is live).
3. **A transient free-space read error mid-run.** Expected: logged, sampling continues, no abort. Pinned by Task 5 (`TestWatchStagingSpace_ReadErrorDoesNotTrip`).
4. **Staging on a volume mounted as a folder on C:.** Expected: the mounted volume is measured and named, and it is not treated as the system volume. Pinned by Task 3 (`TestExecHypervBackup_MountedVolumeIsMeasuredNotTheDriveRoot`).
5. **`backup_stop` for an on-demand Hyper-V job.** The route and AI tool dispatch with a command id that differs from the backup job id the stop names. Expected: the stop still finds the run. Pinned by Task 7 (`TestExecuteCommand_BackupStopByJobIDStopsHypervBackup`).

---

### Task 1: `volinfo` package (volume of a path, nearest existing ancestor, system volume)

**Files:**
- Create: `agent/internal/volinfo/volinfo.go`, `volinfo_windows.go`, `volinfo_other.go` (`//go:build !windows`)
- Create: `agent/internal/volinfo/volinfo_test.go`, `volinfo_windows_test.go` (`//go:build windows`)
- Modify: `agent/internal/backup/rebuild/winsystem_windows.go:738-757` (`FreeSpace` delegates to `volinfo.Space(dir)` and returns `.Free`)
- Modify: `.github/workflows/ci.yml` (job `test-agent-windows`, step "Run Windows Go tests", ~line 2773): add `./internal/volinfo` to the `go test` package list

**Interfaces:**
- Produces:
  - `type Info struct { Root string; Free, Total int64 }`
  - `func NearestExistingDir(dir string) (string, error)` — walks `dir` upward until `os.Stat` reports a directory; error `no existing directory above <dir>` at the filesystem root. Same algorithm as `rebuild/winsystem_windows.go:740-756`.
  - `func VolumeRoot(dir string) (string, error)` — Windows: `windows.GetVolumePathName` of `NearestExistingDir(dir)` (so `D:\mnt\data\x`, with a volume mounted at `D:\mnt\data`, returns `D:\mnt\data\`). Elsewhere: `NearestExistingDir(dir)`.
  - `func Space(dir string) (Info, error)` — `disk.Usage(NearestExistingDir(dir))`, `Root` from `VolumeRoot`.
  - `func IsSystemVolume(root string) bool` — Windows: true when `root` equals (case-insensitive, `filepath.Clean`) the `VolumeRoot` of `windows.GetSystemWindowsDirectory()`; if that lookup fails, true (fail safe). Elsewhere: false.

- [ ] **Step 1: Write the failing tests** (`volinfo_test.go`, all OSes)
  - `TestNearestExistingDir_WalksUpToExistingAncestor`: `NearestExistingDir(filepath.Join(tmp, "a", "b", "c"))` == `tmp`.
  - `TestNearestExistingDir_SkipsAFileComponent`: a regular file `tmp/f`; `NearestExistingDir(tmp/f/child)` == `tmp`.
  - `TestSpace_ReadsTheNearestExistingAncestor`: `Space(tmp/missing/x)` returns `Free > 0`, `Total >= Free`, `Root != ""`.
  - `volinfo_windows_test.go`: `TestVolumeRoot_MissingSubdirOfTempResolvesToItsDrive` (`VolumeRoot(os.TempDir()+`\breeze-missing\x`)` == `VolumeRoot(os.TempDir())`, ends in `\`), `TestIsSystemVolume_SystemDriveTrueOtherFalse` (`IsSystemVolume(VolumeRoot(windir))` true; `IsSystemVolume("Q:\\")` false).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/volinfo/ -run 'TestNearestExistingDir|TestSpace' -v`
  Expected: FAIL, package does not exist.
- [ ] **Step 3: Implement the package per the Interfaces block; make `rebuild`'s `FreeSpace` call `volinfo.Space(dir)`.**
- [ ] **Step 4: Run and verify**
  Run: `cd agent && go test -race ./internal/volinfo/ -v && go test -race ./internal/backup/rebuild/ -run FreeSpace -v && GOOS=windows go vet ./internal/volinfo/ ./internal/backup/rebuild/`
  Expected: PASS; vet clean. The Windows tests run in CI only (`test-agent-windows`, which also runs the existing `TestWinSystem_FreeSpaceWalksUpToAnExistingDir` that guards the rebuild delegation).
- [ ] **Step 5: Commit** `feat(agent): volinfo package for staging volume probing (#<wave>)`

---

### Task 2: Exact-name, cancellable size estimate

**Files:**
- Modify: `agent/internal/backup/hyperv/preflight_parse.go:1-42` (no build tag: add `ExportEstimate`, `buildEstimateExportScript`; `parseExportEstimate` returns the struct)
- Modify: `agent/internal/backup/hyperv/preflight.go:18-48` (`EstimateExportBytes` → `EstimateExport`), `preflight_stub.go:6-8`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:22` (seam `estimateHypervExportBytes` → `estimateHypervExport`), `:140` (the one caller uses `context.Background()` and `.Bytes` until Task 3 moves the call), `exec_hyperv_preflight_test.go:43-49` (`stubHypervSeams` wraps its `estimate func(string) (int64, error)` into the new seam)
- Test: `agent/internal/backup/hyperv/preflight_parse_test.go`

**Interfaces:**
- Produces:
  - Seam `estimateHypervExport func(ctx context.Context, vmName string) (hyperv.ExportEstimate, error) = hyperv.EstimateExport` in `cmd/breeze-backup`.
  - `type ExportEstimate struct { Bytes int64; VHDPaths []string }` — `VHDPaths` are the VM's current disk paths (consumed by W02 to find the VM's volume).
  - `func buildEstimateExportScript(vmName string) (string, error)` — `buildSelectVMByNameScript(vmName, body)` (`vmselect.go:38`), body = today's script from `$queue` onward (`preflight.go:25-41`) with `$vm` already selected, plus `vhdPaths = @(Get-VMHardDiskDrive -VM $vm | Where-Object { $_.Path } | ForEach-Object { [string]$_.Path })` in the output object.
  - `func parseExportEstimate(out string) (ExportEstimate, error)` — `vhdPaths` accepted as a JSON array or a single string; missing → nil.
  - `func EstimateExport(ctx context.Context, vmName string) (ExportEstimate, error)` (Windows: `runPSContext(ctx, script, estimateExportTimeout)`; stub: `ErrHyperVNotSupported`), `const estimateExportTimeout = 2 * time.Minute`.

- [ ] **Step 1: Write the failing tests**
  - `TestBuildEstimateExportScript_SelectsVMByExactName`: script contains `Where-Object { $_.Name -eq $name }`; `selectsByNameParameter(script)` (`vmselect_test.go:11`) is false; for `it's*` the literal is `psQuote("it's*")`; empty name → error.
  - `TestParseExportEstimate_ReturnsDiskPaths`: `{"vhdBytes":10,"memoryBytes":5,"vhdPaths":["D:\\a.vhdx","E:\\b.vhdx"]}` → `Bytes 15`, two paths; `"vhdPaths":"D:\\a.vhdx"` → one path; field absent → `nil`.
  - Update the existing cases in `preflight_parse_test.go` to read `.Bytes`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestBuildEstimateExportScript|TestParseExportEstimate' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run the same command, then `cd agent && go test -race ./cmd/breeze-backup/ -run TestExecHyperv && GOOS=windows go vet ./internal/backup/hyperv/ ./cmd/breeze-backup/`.** Expected: PASS (the parse and script files have no build tag, so their tests run on every OS; `preflight.go` is Windows-only and is covered by the cross-compile vet).
- [ ] **Step 5: Commit** `fix(agent): resolve the Hyper-V size estimate by exact VM name (#<wave>)`

---

### Task 3: Stricter preflight

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:17-194` (seams, constants, `checkHypervSpace`, both preflights; delete `hypervStagingHeadroomBytes` `:31`, `diskFreeBytes` `:37-43`, `volumeProbeDir` `:80-85`)
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:274` (call shape)
- Test: `agent/cmd/breeze-backup/exec_hyperv_preflight_test.go` (extend `stubHypervSeams` `:34-64`; new and updated tests below)

**Interfaces:**
- Consumes: `volinfo.Space`, `volinfo.IsSystemVolume`, `volinfo.VolumeRoot` (Task 1); `hyperv.ExportEstimate`, `hyperv.EstimateExport` (Task 2).
- Produces (all in package `main`, `exec_hyperv_preflight.go`):
  - Seams: `hypervVolumeSpace = volinfo.Space` (replaces `volumeFreeBytes`), `hypervIsSystemVolume = volinfo.IsSystemVolume`, `hypervVolumeKey = stagingVolumeKey`; `estimateHypervExport` from Task 2.
  - `const hypervHeadroomMinBytes = int64(10) << 30`, `hypervHeadroomPercent = 10`, `hypervSystemHeadroomMinBytes = int64(20) << 30`, `hypervSystemHeadroomPercent = 15`, `hypervStagingLowToken = "staging_volume_low"`.
  - `const hypervStagingRemedyAgentYAML = "Free up space on %s, or set backup_staging_dir in agent.yaml to a directory on a volume with more room"` (W03 replaces this text).
  - `func hypervHeadroom(total int64, system bool) int64`
  - `func stagingVolumeKey(dir string) string` — `volinfo.VolumeRoot(dir)`, upper-cased on Windows only; on error, the old `volumeKey(dir)`.
  - `type hypervVolumeVerdict struct { Key, Root, Dir string; What []string; Need, Headroom, Free, Total int64; System, Readable bool; ReadErr error }` with `func (v hypervVolumeVerdict) Shortfall() int64` (`Need + Headroom - Free`; `<= 0` fits).
  - `func evaluateHypervSpace(needs []hypervSpaceNeed) []hypervVolumeVerdict` — groups by `hypervVolumeKey`, reads `hypervVolumeSpace(firstDir)` once per group, sets `System` from `hypervIsSystemVolume(info.Root)`; unreadable → `Readable=false`, `System` from `hypervIsSystemVolume(hypervVolumeKey(dir))`.
  - `func checkHypervSpace(operation, remedy string, needs []hypervSpaceNeed) ([]string, error)`
  - `func preflightHypervExport(vmName string, estimate int64, estimateErr error, stagingBase string) ([]string, error)`
  - `func preflightHypervRestore(manifest *hypervSnapshotManifest, stagingBase string) ([]string, error)` (signature unchanged)
- Exact refusal copy (the classifier corpus in Task 8 uses these; `%s` sizes via `formatGiB`):
  - Shortfall: `staging_volume_low: not enough free space for %s: %s (volume %s) needs about %s (%s, plus %s headroom) but has only %s free. ` + remedy(root)
  - Unknown size, system volume: `staging_volume_low: refusing %s: its size cannot be read (%v) and staging is on the system volume %s. Set backup_staging_dir in agent.yaml to a directory on another volume`
  - Unreadable free space, system volume: `staging_volume_low: refusing %s: free space on the system volume %s cannot be read (%v). ` + remedy(root)
  - Non-system unknowns keep today's warnings (`free-space preflight skipped ...`).

- [ ] **Step 1: Extend the stub and write the failing tests**
  `stubHypervSeams` keeps its parameters; its `free` func is wrapped into `hypervVolumeSpace` returning `volinfo.Info{Root: dir, Free: n, Total: 0}`, its `estimate` wrapper stays as Task 2 left it, and it sets `hypervIsSystemVolume` to `false`. Add `stubVolume(t, total int64, system bool)` overriding `Total` and `System` for the test. New tests:
  - `TestHypervHeadroom` (table): `(0,false)→10 GiB`, `(50 GiB,false)→10 GiB`, `(200 GiB,false)→20 GiB`, `(0,true)→20 GiB`, `(100 GiB,true)→20 GiB`, `(200 GiB,true)→30 GiB`.
  - `TestExecHypervBackup_SystemVolumeUsesLargerHeadroom`: estimate 10 GiB, free 25 GiB, total 100 GiB; subtest `data volume` succeeds (`exportCalls == 1`), subtest `system volume` fails with `exportCalls == 0` and `Stderr` containing `20.0 GiB headroom`.
  - `TestExecHypervBackup_UnknownEstimateRefusedOnSystemVolume`: estimate error `Get-VHD not recognized`, system true → `!Success`, `exportCalls == 0`, `Stderr` contains `staging_volume_low`, `cannot be read`, `Get-VHD not recognized`, `backup_staging_dir`.
  - `TestExecHypervBackup_UnreadableFreeSpaceRefusedOnSystemVolume`: free err `access denied`, system true → refused, contains `staging_volume_low` and `cannot be read`.
  - `TestExecHypervBackup_MountedVolumeIsMeasuredNotTheDriveRoot`: stub `hypervVolumeSpace` records its argument and returns `Root: "<tmp>/mnt/data"`, free 5 GiB; estimate 12 GiB; asserts the recorded argument equals the staging base (not a drive root), `hypervIsSystemVolume` was asked about `<tmp>/mnt/data` (the stub answers true only for a `C:` root, so the 10 GiB rule applies), and `Stderr` names `<tmp>/mnt/data` and `10.0 GiB headroom`.
  - `TestExecHypervBackup_RefusalCarriesStagingVolumeLowToken`: the existing too-small case; `strings.HasPrefix(result.Stderr, "staging_volume_low: ")`.
  - `TestExecHypervRestore_UnknownSizeRefusedOnSystemVolume`: manifest with no sizes, system true → refused, `importCalls == 0`.
  - `TestStagingVolumeKey_OffWindowsIsTheNearestExistingDir` (replaces `TestVolumeKeyAndProbeDir` `:601-611`).
  Update for the new headroom (each currently passes only with 1 GiB headroom): `TestExecHypervRestore_ProceedsWhenImportTargetIsOnAnotherVolume` and `TestExecHypervRestore_ImportTargetLookupFailureFailsOpenWithWarning` free 20 → 25 GiB; `TestExecHypervRestore_FailsFastWhenStagingAndImportShareATooSmallVolume` free 20 → 30 GiB with a comment (30 holds one 12 GiB copy plus headroom, not two). `TestExecHypervBackup_PreflightInputFailureFailsOpenWithWarning` stays green unchanged (stub volume is non-system) — it now pins the non-system half of the rule.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervHeadroom|TestExecHypervBackup|TestExecHypervRestore|TestStagingVolumeKey' -v`
  Expected: FAIL (undefined `hypervHeadroom`, `stubVolume`; new assertions red).
- [ ] **Step 3: Implement per Interfaces.** `execHypervBackup` calls `est, estErr := estimateHypervExport(ctx, p.VMName)` then `preflightHypervExport(p.VMName, est.Bytes, estErr, hypervStagingBase(mgr))` (until Task 5 lands, pass `context.Background()`).
- [ ] **Step 4: Run the same command.** Expected: PASS. These run on macOS/Linux through the seams; `cmd/breeze-backup` is not in the Windows CI list, so Windows coverage is compile-only: `GOOS=windows go vet ./cmd/breeze-backup/`.
- [ ] **Step 5: Commit** `feat(agent): stricter Hyper-V staging preflight (#<wave>)`

---

### Task 4: Cancellable Export-VM, VMMS job stop, VM restart after abort

**Lab check result (2026-12-03, Windows 11 Pro 25H2 host, powered-off 39 GiB VM exported to a data volume). The lab check step of this task is done; build on these facts:**

- Killing the `powershell.exe` client does **not** stop the export. The `Msvm_ConcreteJob` stayed in `JobState` 4 (running) and `PercentComplete` went from 31 to 62 after the kill.
- The export job is `Caption` "Exporting", **`JobType` 62**, `Cancellable` true.
- `RequestStateChange(RequestedState = 4)` on that job returned 4096 (accepted, asynchronous). Within 10 seconds the job was gone and **the service had deleted its own partial export files**. The staging directory was then removable on the first attempt.
- `Export-VM` **allocates each virtual disk at full size at the start** (the 39.1 GiB file existed at full length within 20 seconds, at 31% complete). Free space on the staging volume therefore drops by the whole export almost at once, not gradually. The preflight is the primary protection; the live guard catches a low volume within one sample and protects against other writers.
- Not yet checked: a running VM (application-consistent mode), and a crash-consistent run where the VM was saved first.

**Files:**
- Modify: `agent/internal/backup/hyperv/vmselect.go:105-154` (`exportVMWith`)
- Create: `agent/internal/backup/hyperv/export_cancel.go` (no build tag: `buildStopVMExportScript`, constants)
- Modify: `agent/internal/backup/hyperv/backup.go:35-81` (`ExportVM` takes ctx, passes `runPSContext`), `backup_stub.go:6`
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:20` (seam type), `exec_hyperv.go:296`
- Test: `agent/internal/backup/hyperv/vmselect_test.go:71-270`, `restore_identity_test.go:15-33` (`fakePS` gains `runCtx`), `agent/cmd/breeze-backup/exec_hyperv_preflight_test.go` (`stubHypervSeams` export param gains `ctx`)

**Interfaces:**
- Consumes: `psContextRunner` (`vmcreate_script.go:46`), `runPSContext` (`discovery.go:214`).
- Produces:
  - `func exportVMWith(ctx context.Context, run psContextRunner, vmName, exportPath, consistencyType string) (string, []string, error)`
  - `func ExportVM(ctx context.Context, vmName, exportPath, consistencyType string) (*BackupResult, error)`; seam `exportHypervVM func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error)`.
  - `func buildStopVMExportScript(vmID string) (string, error)` (refuses `!validVMID(vmID)`).
  - `const psStepTimeout = 5 * time.Minute` (resolve, state, Save-VM, Start-VM), Export-VM runs with timeout 0 (ctx only); `const exportCleanupTimeout = 5 * time.Minute`; `const hypervExportJobType = <value recorded in Step 0>`.
- Behaviour: when Export-VM fails and `ctx.Err() != nil`, build `cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), exportCleanupTimeout)`; run the stop script, then (if `plan.restart`) `Start-VM`, both on `cleanupCtx`. Errors from either are appended to the returned error, never replace it. The returned error wraps `context.Cause(ctx)` (runCmdContext already does, `ps_context.go:44`) so callers can `errors.As` the guard's cause.
- Stop script (exact; it must never terminate a non-export job, such as a checkpoint merge):

```powershell
$ErrorActionPreference = 'Stop'
$cs = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "Name='<vmID>'"
$live = { @(Get-CimAssociatedInstance -InputObject $cs -Association Msvm_AffectedJobElement -ResultClassName Msvm_ConcreteJob |
  Where-Object { $_.JobType -eq <hypervExportJobType> -and $_.JobState -in 2,3,4,5,6 }) }
foreach ($j in (& $live)) { [void](Invoke-CimMethod -InputObject $j -MethodName RequestStateChange -Arguments @{ RequestedState = [uint16]4 }) }
$deadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $deadline) { if ((& $live).Count -eq 0) { 'stopped'; return }; Start-Sleep -Seconds 2 }
throw 'the Hyper-V export job did not stop within 60 seconds'
```

- [ ] **Step 0: Lab measurement (before code).** On the lab Hyper-V host, start `Export-VM -Name <test VM> -Path <data volume>\x` and in a second session run `Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ConcreteJob | Where-Object JobState -eq 4 | Select-Object JobType, Caption, Description, Cancellable`. Record the export job's `JobType` as `hypervExportJobType` (comment the date and host OS build) and confirm `Cancellable` is `True`. If it is `False`, or `RequestStateChange(4)` does not stop the export, stop and report: the spec's "stops the export" needs another mechanism.
- [ ] **Step 1: Write the failing tests** (`vmselect_test.go`, all OSes; existing exportVMWith tests move to `exportVMWith(context.Background(), ps.runCtx, ...)`)
  - `fakePS.runCtx(ctx, script, timeout)` records `ctx.Err()` and `timeout` per call into `ctxErrs`/`timeouts`, and takes an optional `onRun func(i int, ctx context.Context) (string, error)`.
  - `TestExportVMWith_CancelledExportStopsTheVMMSJobThenRestartsTheVM`: crash mode, state `Running`; `onRun` for the Export-VM call cancels the parent ctx and returns `context.Canceled`; asserts scripts are `[resolve, state, Save-VM, Export-VM, stop-script, Start-VM]` and `ctxErrs[4] == nil && ctxErrs[5] == nil`.
  - `TestExportVMWith_CancelledApplicationExportStopsJobWithoutStart`: application mode → `[resolve, Export-VM, stop-script]`, no `Start-VM`.
  - `TestExportVMWith_ErrorCarriesTheCancelCause`: parent from `context.WithCancelCause`, cause `errSentinel`; `errors.Is(err, errSentinel)`.
  - `TestExportVMWith_StepsUseBoundedTimeouts`: Export-VM call timeout `0`, every other call `psStepTimeout`.
  - `TestBuildStopVMExportScript_TargetsOnlyExportJobsOfThatVM`: contains `Name='<testVMID>'`, `Msvm_AffectedJobElement`, `$_.JobType -eq <hypervExportJobType>`, `RequestedState = [uint16]4`; `buildStopVMExportScript("x'; Remove-VM")` errors.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/backup/hyperv/ -run 'TestExportVMWith|TestBuildStopVMExportScript' -v`
  Expected: FAIL (signature mismatch, undefined script builder).
- [ ] **Step 3: Implement per Interfaces; update `stubHypervSeams`/`fakeExport` in `cmd/breeze-backup` to the ctx signature.**
- [ ] **Step 4: Run** the Step 2 command, then `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHyperv' -v && GOOS=windows go vet ./internal/backup/hyperv/ ./cmd/breeze-backup/`. Expected: PASS. `vmselect.go` and `export_cancel.go` carry no build tag, so their tests run on every OS; `backup.go` (Windows) is covered by the Windows cross-compile vet.
- [ ] **Step 5: Commit** `feat(agent): cancellable Hyper-V export that stops the VMMS job and restarts the VM (#<wave>)`

---

### Task 5: Live free-space guard and backup wiring

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_guard.go`, `exec_hyperv_guard_test.go`
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:251-398` (`execHypervBackup` takes ctx; guard around export and upload; `:329` upload ctx; `:288-292` removal)
- Modify every caller (23 call sites): `main.go:948,1075`, `storage_session.go:231`, `exec_hyperv_preflight_test.go`, `exec_attestation_test.go`, `hyperv_restore_integrity_test.go` (pass `context.Background()` in tests; production callers get Task 7's ctx, `context.Background()` until then)

**Interfaces:**
- Consumes: `hypervVolumeSpace` (Task 3), `exportHypervVM` with ctx (Task 4), `hypervStagingLowToken`, `hypervStagingRemedyAgentYAML`, `formatGiB`.
- Produces:
  - `var hypervStagingGuardInterval = 10 * time.Second`
  - `const hypervGuardFloorMinBytes = int64(5) << 30`, `hypervGuardFloorPercent = 5`; `func hypervGuardFloor(total int64) int64`
  - `type stagingVolumeLowError struct { Operation, Dir, Root string; Free, Floor, Need int64; Remedy string }` with `Error()`:
    `staging_volume_low: %s was stopped because free space on %s fell to %s, below the %s floor (staging in %s needs about %s). The partial copy was removed. ` + Remedy
  - `func watchStagingSpace(parent context.Context, dir, operation string, need int64, remedy string) (ctx context.Context, stop func())` — `context.WithCancelCause`; samples `hypervVolumeSpace(dir)` every interval; floor from the sample's `Total`; a read error is logged (`slog.Warn`, once per distinct error) and never trips; `stop` is idempotent and returns after the goroutine exits.
  - `func execHypervBackup(ctx context.Context, payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult`
  - `var hypervStagingRemoveRetry = struct{ Attempts int; Interval time.Duration }{6, 5 * time.Second}`, `var removeAllFn = os.RemoveAll`; `func removeHypervStagingDir(dir string) error`
- Result mapping in `execHypervBackup`: guard cause (`errors.As(context.Cause(guardCtx), &low)`) → `fail(low.Error())`; parent cancelled → `fail(fmt.Sprintf("backup stopped: the Hyper-V export of VM %q was cancelled; the partial export was removed", vm))` (the existing `cancelled` classifier rule matches `^backup stopped`); anything else unchanged.

- [ ] **Step 1: Write the failing tests** (`exec_hyperv_guard_test.go`; set `hypervStagingGuardInterval = 5*time.Millisecond` and `hypervStagingRemoveRetry.Interval = time.Millisecond` via `t.Cleanup`)
  - `TestHypervGuardFloor` (table): `0→5 GiB`, `50 GiB→5 GiB`, `200 GiB→10 GiB`.
  - `TestWatchStagingSpace_TripsBelowFloorAndCancelsWithCause`: space sequence free 100, 100, 3 GiB (total 50 GiB); ctx done within 1 s; `errors.As(context.Cause(ctx), &low)` with `low.Free == 3 GiB`, `low.Floor == 5 GiB`.
  - `TestWatchStagingSpace_ReadErrorDoesNotTrip`: errors for 20 samples then 100 GiB; ctx not done after 100 ms.
  - `TestWatchStagingSpace_StopEndsSampling`: after `stop()`, the sample counter does not advance over 50 ms; `stop()` twice is safe (run under `-race`).
  - `TestExecHypervBackup_GuardAbortsExportRemovesStagingAndReportsVolume`: export seam writes one file then blocks on `<-ctx.Done()` and returns `ctx.Err()`; space stub returns 100 GiB until the export has started, then 3 GiB; asserts `!Success`, `Stderr` has prefix `staging_volume_low: `, contains the stub root and `fell to 3.0 GiB`, `assertNoHypervStagingLeft`, returns within 2 s.
  - `TestExecHypervBackup_GuardAbortDuringUploadFailsTheJob`: export succeeds; the manager's provider is wrapped in a test `providers.DigestUploader` whose `UploadWithDigest` closes a `started` channel then waits for `ctx.Done()`; the space stub trips after `started`; asserts `staging_volume_low`, no staging left.
  - `TestExecHypervBackup_CancelledContextReportsBackupStopped`: cancel the parent while the export blocks → `Stderr` starts with `backup stopped:`; no staging left.
  - `TestRemoveHypervStagingDir_RetriesUntilRemoved`: `removeAllFn` fails twice then succeeds → `nil`, 3 calls; always failing → error after `Attempts` calls.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervGuardFloor|TestWatchStagingSpace|TestExecHypervBackup_Guard|TestExecHypervBackup_Cancelled|TestRemoveHypervStagingDir' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.** Start the guard after `MkdirTemp` with `need = est.Bytes` (0 when unknown; the message then says `unknown`), wrap both the export and the `WalkDir` upload loop in the guard ctx, pass that ctx to `UploadImmutableWithDigest` (`:329`), and replace the deferred `os.RemoveAll` (`:288-292`) with `removeHypervStagingDir` called after `stopHeartbeat` and the guard's `stop`.
- [ ] **Step 4: Run** the Step 2 command, then the whole package: `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS (runs on macOS/Linux through the seams).
- [ ] **Step 5: Commit** `feat(agent): live free-space guard for Hyper-V staging (#<wave>)`

---

### Task 6: Guard and cancellation during Hyper-V restore downloads

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go:400-466` (`execHypervRestore` takes ctx), `:585-631` (`restoreHypervSnapshotFiles` takes ctx; `:619` passes it to `integrity.StageAndPublish`; `:626` uses `providers.ContextDownloader` when the provider implements it)
- Modify callers: `main.go:967,1077`, `storage_session.go:160`, `hyperv_restore_integrity_test.go:252,277`, `hyperv_restore_plan_test.go:40,92`
- Test: `agent/cmd/breeze-backup/exec_hyperv_guard_test.go`

**Interfaces:**
- Consumes: `watchStagingSpace`, `removeHypervStagingDir`, `stagingVolumeLowError` (Task 5).
- Produces: `func execHypervRestore(ctx context.Context, payload json.RawMessage, mgr *backup.BackupManager) backupipc.BackupCommandResult`; `func restoreHypervSnapshotFiles(ctx context.Context, provider providers.BackupProvider, manifest *hypervSnapshotManifest, restoreDir string, expect *integrity.Expectation) ([]string, error)`.
- The guard covers the download only (`:443`), with `operation = fmt.Sprintf("the Hyper-V restore of snapshot %q", id)` and `need = manifest size`. `Import-VM` (`:461`) stays uncancellable (it writes to the host's VHD path, not staging).

- [ ] **Step 1: Write the failing tests**
  - `TestExecHypervRestore_GuardAbortsDownloadAndRemovesStaging`: provider wrapper implementing `providers.ContextDownloader` that signals `started` and blocks on `ctx.Done()`; space trips after `started` → `staging_volume_low` prefix, `importCalls == 0`, no `breeze-hyperv-restore-*` left.
  - `TestRestoreHypervSnapshotFiles_UsesContextDownloader`: cancelled ctx → returns an error wrapping `context.Canceled`; the plain `Download` was never called.
  - `TestExecHypervRestore_CancelledContextReportsBackupStopped`: cancel during the blocking download → `Stderr` starts `backup stopped:`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervRestore_Guard|TestRestoreHypervSnapshotFiles_UsesContextDownloader|TestExecHypervRestore_Cancelled' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the Step 2 command and `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): guard and cancel Hyper-V restore downloads (#<wave>)`

---

### Task 7: `backup_stop` reaches Hyper-V runs

**Files:**
- Modify: `agent/cmd/breeze-backup/main.go:84-191` (`activeCommandCanceller.alias`), `:940-967` and `:1074-1077` (Hyper-V cases), `agent/cmd/breeze-backup/storage_session.go:159-160, 217-231`
- Create: `agent/cmd/breeze-backup/exec_hyperv_cancel.go`, `exec_hyperv_cancel_test.go`

**Interfaces:**
- Consumes: `execHypervBackup(ctx, …)`, `execHypervRestore(ctx, …)` (Tasks 5, 6).
- Produces:
  - `func (c *activeCommandCanceller) alias(alias, commandID string) (release func())` — maps `alias` to `commandID`'s cancel func and done channel; no-op when `alias` is empty, equals `commandID`, is already tracked, or `commandID` is not tracked; `release` removes only the alias.
  - `func hypervJobAliases(payload json.RawMessage) []string` — non-empty `jobId`, `backupJobId`, `restoreJobId`.
  - `func runTrackedHyperv(req backupipc.BackupCommandRequest, c *activeCommandCanceller, run func(context.Context) backupipc.BackupCommandResult) backupipc.BackupCommandResult` — `c.track(req.CommandID)` (re-entrant: a queued run keeps the queue's context, `main.go:106-111`), aliases, runs, releases.
- Why the alias: the scheduled worker sends command id = job id (`backupWorker.ts:1709-1712`), but the on-demand route and AI tool send a fresh command id with `jobId`/`backupJobId` in the payload (`routes/backup/hyperv.ts:391`, `aiToolsHyperv.ts:368`), while the cancel path stops by job id (`commandQueue.ts:1220-1236`).
- `backup_stop`'s drain wait stays `backupipc.BackupStopDrainTimeout` (20 s). A crash-mode restart can outlast it; the reply is then `"drained":false`, as the comment at `main.go:835-838` already allows.

- [ ] **Step 1: Write the failing tests**
  - `TestActiveCommandCanceller_AliasCancelsAndJoins`: `track("cmd-1")`, `alias("job-1","cmd-1")`; `cancel("job-1") == true`; tracked ctx done; `waitDone("job-1", time.Second) == true` after the tracker's cleanup; `alias("", …)`, `alias("cmd-1","cmd-1")` and an alias of an untracked id are no-ops.
  - `TestHypervJobAliases`: payload with all three ids → three; empty strings dropped; invalid JSON → nil.
  - `TestExecuteCommand_BackupStopByJobIDStopsHypervBackup`: `executeCommand` in a goroutine for `hyperv_backup` (CommandID `cmd-9`, payload `{"jobId":"job-9","vmName":"Accounting VM","provider":"local","providerConfig":{"path":<tmp>}}`, `mgr == nil`) with an export seam that blocks on ctx; then `executeCommand(backup_stop {"jobId":"job-9"})` returns stdout `{"stopped":true,"drained":true}`; the backup result `Stderr` starts `backup stopped:`; no staging left.
  - `TestExecuteCommand_BackupStopByJobIDStopsHypervRestore`: same shape with a blocking `ContextDownloader` and `restoreJobId`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestActiveCommandCanceller_Alias|TestHypervJobAliases|TestExecuteCommand_BackupStopByJobID' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces; route all four Hyper-V call sites through `runTrackedHyperv` (the brokered read path already holds a tracked ctx at `storage_session.go:124`; pass it and add the aliases).**
- [ ] **Step 4: Run** the Step 2 command, then `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): backup_stop cancels Hyper-V backups and restores (#<wave>)`

---

### Task 8: `staging_volume_low` failure category (shared classifier, web copy, troubleshooting doc)

One PR with the agent work: `BACKUP_FAILURE_CATEGORIES` is iterated by a web test (`BackupFailureCategoryBadge.test.tsx:43`), so the shared change and the 8 locale entries cannot land apart.

**Files:**
- Modify: `packages/shared/src/utils/backupFailureCategory.ts:16-25` (add `'staging_volume_low'` after `'storage'`), `:50-92` (new first rule)
- Test: `packages/shared/src/utils/backupFailureCategory.test.ts` (`:160-164` list; `WRITER_CORPUS` rows)
- Modify: `apps/web/src/components/backup/BackupFailureCategoryBadge.tsx:10` (`CATEGORY_TONE` entry, same tone as `storage`), `BackupFailureCategoryBadge.test.tsx:7` (`EN_COPY` entry)
- Modify: `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/backup.json` (`failureCategory.staging_volume_low`, next to `storage` at `en/backup.json:1242`)
- Modify: `apps/docs/src/content/docs/backup/troubleshooting.mdx:21-30` (table row)
- Test: `apps/api/src/routes/backup/jobs.test.ts` (next to `GET /jobs/:id returns failureCategory`, `:343`) — the API's job responses classify through `classifyBackupFailureDetail` (`routes/backup/jobs.ts:782`), so this is the API mapping

**Interfaces:**
- Produces: category `staging_volume_low`; rule `{ category: 'staging_volume_low', pattern: /\bstaging_volume_low\b/ }` placed **first** in `RULES`, so it outranks `storage`'s `no space left on device`.
- en copy: label `Staging drive low on space`; hint `The Hyper-V host ran out of room for the temporary copy it makes of each VM before uploading. Free up space on the volume named in the message, or move staging to a volume with more room (see the Hyper-V backup docs).`

- [ ] **Step 1: Write the failing tests**
  - Update `declares the eight categories` to nine, with `'staging_volume_low'` after `'storage'`.
  - `WRITER_CORPUS` rows (status `failed`, expected `staging_volume_low`), each the exact agent copy from Tasks 3 and 5 with sample values: the shortfall refusal, the unknown-size refusal, the unreadable-free refusal, the live-abort message (export and restore operations).
  - A row proving `Export-VM : There is not enough space on the disk` with no token is unchanged (`unknown`), and `no space left on device` stays `storage`.
  - `jobs.test.ts`: `GET /jobs/:id classifies a Hyper-V staging abort as staging_volume_low` (a failed row whose `errorLog` is the live-abort copy → `body.failureCategory === 'staging_volume_low'`).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd packages/shared && npx vitest run src/utils/backupFailureCategory.test.ts`
  Expected: FAIL (list mismatch; rows classify as `unknown`).
- [ ] **Step 3: Implement the category and rule; add `CATEGORY_TONE`, `EN_COPY` and the 8 locale entries (translated, not English copies).**
- [ ] **Step 4: Run**
  `cd packages/shared && npx vitest run src/utils/backupFailureCategory.test.ts && pnpm --filter @breeze/shared typecheck`
  `cd apps/web && npx vitest run src/components/backup/BackupFailureCategoryBadge.test.tsx src/components/backup/DeviceBackupTab.test.tsx src/components/backup/BackupJobList.test.tsx`
  `cd apps/api && npx vitest run src/routes/backup/jobs.test.ts src/routes/backup/dashboard.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(backup): staging_volume_low failure category (#<wave>)`

---

### Task 9: Docs correction

**Files:**
- Modify: `apps/docs/src/content/docs/backup/hyperv.mdx:58-60` (replace the "No export destination path" aside), `:91` (restore space budget)

- [ ] **Step 1: Replace the aside** with a "Where the export is staged" note: staging defaults to the OS temp folder on the system drive; `backup_staging_dir` in `agent.yaml` moves it (and applies to policy-managed devices); the space rule (VM size plus the larger of 10 GiB and 10%, or 20 GiB and 15% on the system drive); a run is refused on the system drive when the size or free space cannot be read; the run stops if free space falls below the larger of 5 GiB and 5% while it exports, uploads or restores; the job then fails with **Staging drive low on space**, the partial copy is removed, and a crash-consistent VM is restarted; **Stop** on the job cancels the export. Restore paragraph `:91`: the download needs the snapshot size plus headroom on the staging volume.
- [ ] **Step 2: Build the docs** — `pnpm --filter @breeze/docs build`. Expected: success, no broken links.
- [ ] **Step 3: Commit** `docs(backup): Hyper-V staging space rules and the staging_volume_low failure (#<wave>)`

---

## Lab proof (required before merge)

On the lab Hyper-V host (two fixed volumes, C: and a data volume; a test VM larger than C:'s free space), using a dev build of the helper. Record each result in the PR body (no hostnames or IPs). Pass condition for every scenario: **C: ends with its free space within 1 GiB of where it started, and no `breeze-hyperv-*` directory remains anywhere.**

1. **VM larger than free space on C:, second volume available.** `backup_staging_dir` unset → the run is refused before Export-VM with a `staging_volume_low` message naming `C:\`, the need and the free space. Then set `backup_staging_dir` to the data volume → the run succeeds.
2. **Single-volume host that cannot fit the export.** Refused before any data is written; the job shows **Staging drive low on space** in the console.
3. **Drive filled by another process mid-export.** Start a backup staged on a volume with room; once Export-VM is writing, fill the volume with `fsutil file createnew` until below the floor. Within about 10 s the job fails with the live-abort message; the VMMS export job is gone (`Get-CimInstance ... Msvm_ConcreteJob` shows none running for that VM); the staging directory is removed. Repeat in **crash** mode with a Running VM: the VM is Running again afterwards.
4. **Cancelled job.** Stop a running scheduled Hyper-V backup and an on-demand one from the console (and one restore during its download): each ends cancelled within about a minute, staging is removed, a crash-mode VM is Running.
5. **Mounted-folder volume.** Stage on a volume mounted at `C:\mnt\data`: the preflight message names `C:\mnt\data\`, and the system-volume rules do not apply.

## Verification before PR

```bash
cd agent && go test -race ./... \
  && go vet ./... \
  && (cd .. && bash scripts/check-windows-vet.sh) \
  && GOOS=darwin go vet ./... \
  && golangci-lint run --new-from-rev=origin/main ./...
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/web && npx vitest run src/components/backup && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"
pnpm --filter @breeze/docs build
```

- `test-agent-windows` in CI runs `./internal/volinfo` (added in Task 1) and the rebuild Windows test that guards the `FreeSpace` delegation; nothing else in this wave executes on Windows before the lab.
- Run the **whole** web and shared suites after the last commit (`cd apps/web && npx vitest run`, `cd packages/shared && npx vitest run`): registry tests that iterate shared constants are easy to miss with a scoped run. This wave changes no API source, only an API test, but the shared constant feeds API responses and AI tools: run the whole API unit suite too (`cd apps/api && npx vitest run`), since registry and contract tests are easy to miss with a scoped run.
- Check `astro check`'s exit code, not its tail (heap OOM can print a clean tail).

## Decisions made in this plan

1. **New leaf package `agent/internal/volinfo`**, and `rebuild`'s `FreeSpace` delegates to it, instead of importing `rebuild` into the preflight or copying the walk. One implementation, guarded by the existing Windows CI test; the package joins the `test-agent-windows` list.
2. **"Is this the system volume"** compares volume roots (`GetVolumePathName`) with the volume of the Windows directory; when that cannot be determined the volume is treated as the system volume (stricter rules apply).
3. **The volume's size for the percentage rules comes from the same `disk.Usage` read as free space.** Unknown total (0) means the GiB minimum alone applies.
4. **Restore follows the same rules:** a manifest with no size, or an unreadable staging volume, is refused when staging is on the system volume. An unreadable import destination stays a warning (it is not staging).
5. **Preflight refusals carry the `staging_volume_low` token too**, not only live aborts: same cause, same remedy, one category to alert on.
6. **`staging_volume_low` is a new category, not a cause under `storage`.** `storage` means the backup destination; the staging volume is the host's own disk and has a different fix.
7. **The estimate also returns the VM's current disk paths** (`ExportEstimate.VHDPaths`), unused in W01, so W02 needs no second PowerShell round trip.
8. **The VMMS export job is stopped through CIM `RequestStateChange(4)`, filtered to the export job type recorded in the lab**, because killing `powershell.exe` is not known to stop it. Never terminates other job types.
9. **Cleanup after an abort runs on `context.WithoutCancel(ctx)` bounded by 5 minutes**; VM restart and job stop failures are appended to the error, never swallowed.
10. **Staging removal retries 6 times, 5 s apart**; a directory that still cannot be removed is left for the startup orphan sweep (its liveness marker has stopped).
11. **A user stop reports `backup stopped: …`**, so the existing `cancelled` classifier rule applies.
12. **`backup_stop` finds on-demand runs through job-id aliases** in the helper rather than changing the API to reuse the job id as the command id; it covers every existing server.
13. **The guard covers the restore download only**, not `Import-VM -Copy`, which writes to the host's VHD path.
14. **Guard read errors never abort**; they are logged once per distinct error.
