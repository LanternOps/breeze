---
title: Hyper-V backup staging W02, default staging location (spec Part 2)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
wave: W02
depends_on: W01
status: drafted
---

# Hyper-V Backup Staging W02: Default Staging Location Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When nothing configures a staging location, the helper picks one per VM that passes W01's preflight, preferring the volume holding the VM's disks, then the non-system volume with the most free space, then the system volume; it refuses with every volume's shortfall when none fits, and the startup sweep covers every volume's Breeze staging directory.

**Architecture:** `volinfo` (W01) gains the fixed-volume list and a fixed-drive check; `syscleanup` keeps its enumerator behaviour by calling the same pure function. A new helper file `exec_hyperv_staging.go` evaluates each candidate volume with W01's `evaluateHypervSpace`, ranks the ones that fit, creates the chosen `Breeze\backup-staging` directory as a private (SYSTEM + Administrators, protected, no reparse points) directory, and reports the choice in the job result. `agent.yaml`'s `backup_staging_dir`, when set, is still used as is and never overridden.

**Tech Stack:** Go 1.26 (agent), gopsutil v3 `disk.Partitions`, `golang.org/x/sys/windows` (`GetDriveType`), `internal/securefs`, Starlight MDX.

**Spec:** `docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md`, Part 2 and the Risks line "The job result records where staging went".

**Baseline:** `main` at `77a0f584ba` plus W01 merged. Step 0: `git fetch origin main && git rebase origin/main`; confirm `git grep -n "func evaluateHypervSpace" agent/cmd/breeze-backup` and `git grep -n "VHDPaths" agent/internal/backup/hyperv` both hit (W01 is in). If not, stop.

## Global Constraints

- Applies only when neither the console (W03) nor `agent.yaml` sets a staging location. A configured location is never relocated.
- Candidates are the host's local **fixed** volumes, from the existing enumerator (`syscleanup/volumes.go:60-94`).
- A candidate qualifies if it passes the **W01 preflight for this VM** (estimate plus headroom: 10 GiB/10%, 20 GiB/15% on the system volume).
- Preference: **the volume holding the VM's virtual disks**, then **the non-system volume with the most free space**, then **the system volume**.
- Directory: `<volume>\ProgramData\Breeze\backup-staging` on the system volume, `<volume>\Breeze\backup-staging` elsewhere, created with an ACL the Virtual Machine Management Service can write to (it performs the export).
- No candidate qualifies → refuse with a message listing **each volume and its shortfall**.
- The startup orphan sweep (`sweepOrphanedHypervStaging`) covers **every fixed volume's** Breeze staging directory.
- The job result records where staging went.
- Agent-shipped code: full rigor, tests first, one review round.

## Review Focus

1. **A user pre-creates `D:\Breeze` as a junction or with a permissive ACL** (a data volume root usually lets Users create folders). Expected: the helper refuses to stage through a reparse point and the staging directory ends up private, so local users cannot read exported VHDX files. Pinned by Task 3 (`TestEnsureDefaultStagingDir_UsesThePrivateDirCreator`) and lab scenario 4; the refusal itself is `securefs`'s own tested behaviour.
2. **`C:\ProgramData\Breeze` is the agent's own data tree.** Expected: creating `backup-staging` under it does not trip the agent's ProgramData trust checks or get swept by them. Reviewer: read `agent/internal/config/programdata_trust_windows.go` and confirm it ignores (or explicitly allows) a `backup-staging` child; add an allow entry and test there if it does not.
3. **Size unknown (estimate failed).** Expected: never pick the system volume; pick the VM's disk volume or the non-system volume with most free, with a warning; refuse if only the system volume exists. Pinned by Task 2 (`TestChooseDefaultHypervStaging_UnknownSizeNeverPicksSystemVolume`).
4. **Removable or network drives in the partition list.** Expected: skipped. Pinned by Task 2 (`TestChooseDefaultHypervStaging_SkipsNonFixedDrives`).
5. **Restore where the import destination shares a candidate volume.** Expected: that volume must hold both copies to qualify. Pinned by Task 3 (`TestExecHypervRestore_DefaultCountsTheImportCopyOnSharedVolume`).

---

### Task 1: Fixed volumes in `volinfo`

**Files:**
- Modify: `agent/internal/volinfo/volinfo.go`, `volinfo_windows.go`, `volinfo_other.go` (W01 files)
- Modify: `agent/internal/syscleanup/volumes.go:60-94` (`fixedVolumes` calls `volinfo.FixedMountsFrom` after `partitionsFn`; keeps its own error logging and seam)
- Test: `agent/internal/volinfo/volinfo_test.go`, `volinfo_windows_test.go`; `agent/internal/syscleanup/volumes_test.go:160-180` stays green unchanged

**Interfaces:**
- Produces:
  - `func FixedMountsFrom(partitions []disk.PartitionStat) []string` — the body of today's `fixedVolumes` loop (`volumes.go:66-93`), moved verbatim with `nonMeasurableFsTypes`.
  - `func FixedMounts() ([]string, error)` — `disk.Partitions(false)`; returns the partial list with a nil error when partitions came back with a warning aggregate (same rule as `volumes.go:61-65`).
  - `func IsFixedDrive(root string) bool` — Windows: `windows.GetDriveType(root) == windows.DRIVE_FIXED`; elsewhere `true`.
- Why a move, not an import of `syscleanup`: `syscleanup` imports `patching` and `maintenance`, which the backup helper binary does not link today.

- [ ] **Step 1: Write the failing tests**
  - `TestFixedMountsFrom_DedupesByDeviceAndSkipsPseudoFS`: input `/` (dev `/dev/sda1`), `/data` (dev `/dev/sdb1`), `/bind` (dev `/dev/sda1`), `/proc` (`proc`), a mount with empty mountpoint → `["/", "/data"]`.
  - `volinfo_windows_test.go`: `TestIsFixedDrive_SystemDriveIsFixed` (`IsFixedDrive(VolumeRoot(windir))`), `TestFixedMounts_IncludesTheSystemDrive`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./internal/volinfo/ -run 'TestFixedMountsFrom' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement; point `syscleanup.fixedVolumes` at `volinfo.FixedMountsFrom`.**
- [ ] **Step 4: Run** `cd agent && go test -race ./internal/volinfo/ ./internal/syscleanup/ -v && GOOS=windows go vet ./internal/volinfo/ ./internal/syscleanup/`. Expected: PASS. Windows tests run in CI (`test-agent-windows` lists `./internal/volinfo` since W01).
- [ ] **Step 5: Commit** `refactor(agent): share the fixed-volume enumerator through volinfo (#<wave>)`

---

### Task 2: Candidate evaluation and ranking

**Files:**
- Create: `agent/cmd/breeze-backup/exec_hyperv_staging.go`, `exec_hyperv_staging_test.go`

**Interfaces:**
- Consumes (W01): `hypervSpaceNeed`, `hypervVolumeVerdict` (+ `Shortfall()`), `evaluateHypervSpace`, `hypervVolumeKey`, `hypervIsSystemVolume`, `formatGiB`, `hypervStagingLowToken`, `hypervStagingRemedyAgentYAML`.
- Produces:
  - `type hypervStagingSource string`; `const hypervStagingSourceAgentYAML hypervStagingSource = "agent_yaml"`, `hypervStagingSourceDefault hypervStagingSource = "default"` (W03 adds `"policy"`).
  - `type hypervStagingNeed struct { Operation string; Bytes int64; BytesErr error; PreferredRoots []string; Extra []hypervSpaceNeed }` — `PreferredRoots` are the volume roots of `ExportEstimate.VHDPaths` (backup) and empty for restore; `Extra` is restore's Import-VM copy.
  - `type hypervStagingCandidate struct { Root, Dir string; Preferred bool; Verdict hypervVolumeVerdict }`
  - `type hypervStagingChoice struct { Base string; Source hypervStagingSource; Warnings []string }`
  - Seams: `var hypervFixedVolumes = volinfo.FixedMounts`, `var hypervIsFixedDrive = volinfo.IsFixedDrive`.
  - `func hypervDefaultStagingDir(root string, system bool) string` — `filepath.Join(root, "ProgramData", "Breeze", "backup-staging")` or `filepath.Join(root, "Breeze", "backup-staging")`.
  - `func evaluateHypervStagingCandidates(need hypervStagingNeed) ([]hypervStagingCandidate, error)` — one candidate per fixed mount (non-fixed skipped); each evaluated with `evaluateHypervSpace` over `{dir: candidateDir, bytes: need.Bytes}` plus `need.Extra`; the candidate's verdict is the one for its own volume key, and the candidate also fails if an `Extra` need on another volume does not fit. Error only when no volume can be enumerated.
  - `func rankHypervStagingCandidates(cands []hypervStagingCandidate) []hypervStagingCandidate` — keeps `Verdict.Readable && Shortfall() <= 0`; order: preferred (most free first), then non-system by `Free` descending, then system.
  - `func chooseDefaultHypervStaging(need hypervStagingNeed) (hypervStagingChoice, error)`
- Unknown size (`need.Bytes == 0 && need.BytesErr != nil`): rank ignores fit; first preferred non-system volume, else the non-system volume with most free; warning `staging location chosen without a size estimate (<err>): <dir>`; only the system volume available → W01's unknown-size refusal.
- Refusal copy (exact):
  `staging_volume_low: no volume on this host can stage %s (about %s): ` + `strings.Join(each "<root> needs %s more" or "<root> free space cannot be read", "; ")` + `. Free up space on one of them, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`

- [ ] **Step 1: Write the failing tests** (all OSes; stub `hypervFixedVolumes` to return temp-dir "roots", `hypervVolumeSpace` and `hypervIsSystemVolume` per root, `hypervVolumeKey` to the root)
  - `TestHypervDefaultStagingDir`: system → `<root>/ProgramData/Breeze/backup-staging`; non-system → `<root>/Breeze/backup-staging` (via `filepath.Join`).
  - `TestRankHypervStagingCandidates` (table):
    - VM disks on D (fits), E fits with more free → D.
    - VM disks on D (does not fit), E 200 GiB free, F 300 GiB free → F, then E.
    - Only C (system) fits → C.
    - VM disks on C (system, fits), D fits → C (preference order is the spec's, system or not).
    - Nothing fits → empty.
  - `TestChooseDefaultHypervStaging_RefusesListingEveryShortfall`: C short 30 GiB, D short 5 GiB → error with prefix `staging_volume_low: `, containing both roots and `30.0 GiB more`, `5.0 GiB more`.
  - `TestChooseDefaultHypervStaging_UnknownSizeNeverPicksSystemVolume`: C (system, 900 GiB free) and D (50 GiB) → D plus the warning; only C → refusal containing `cannot be read`.
  - `TestChooseDefaultHypervStaging_SkipsNonFixedDrives`: `hypervIsFixedDrive` false for E (most free) → E never chosen.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervDefaultStagingDir|TestRankHypervStagingCandidates|TestChooseDefaultHypervStaging' -v`
  Expected: FAIL (undefined).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run the same command.** Expected: PASS (macOS/Linux via seams; `GOOS=windows go vet ./cmd/breeze-backup/` for compile coverage).
- [ ] **Step 5: Commit** `feat(agent): rank candidate volumes for default Hyper-V staging (#<wave>)`

---

### Task 3: Use the default in backup and restore; record where staging went

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_staging.go` (resolution, directory creation)
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go` (`execHypervBackup` and `execHypervRestore`: the W01 calls to `preflightHypervExport`/`preflightHypervRestore` and every `mgr.GetStagingDir()` / `hypervStagingBase(mgr)` use — `SweepStaleStagedCopies`, `MkdirTemp`, the upload's staged-copy dir — switch to `choice.Base`; result metadata at the `"metadata"` map, today `exec_hyperv.go:372-381`)
- Modify: `agent/cmd/breeze-backup/exec_hyperv_preflight.go:48-55` (delete `hypervStagingBase`; its one rule moves into `resolveHypervStaging`)
- Test: `agent/cmd/breeze-backup/exec_hyperv_staging_test.go`, `exec_hyperv_preflight_test.go`

**Interfaces:**
- Consumes: Task 2; W01's `preflightHypervExport`, `preflightHypervRestore`, `hyperv.ExportEstimate.VHDPaths`.
- Produces:
  - `var ensureHypervStagingDir = securefs.EnsurePrivateDir` (protected DACL: SYSTEM and Administrators full control; refuses reparse points; `internal/securefs/path.go:31`). VMMS runs as LocalSystem, so it can write.
  - `func resolveHypervStaging(mgr *backup.BackupManager, need hypervStagingNeed) (hypervStagingChoice, error)` — `mgr.GetStagingDir()` non-empty → `{Base: that, Source: agent_yaml}` after W01's preflight on it (refusal unchanged, no relocation); else `chooseDefaultHypervStaging` then `ensureHypervStagingDir(choice.Base)`.
  - Result metadata on a Hyper-V backup: `"stagingDir": choice.Base`, `"stagingSource": string(choice.Source)`. Choice warnings join the result `warning`.
  - Restore: same resolution with `need.Extra = [{dir: importDir, bytes: size, what: "Import-VM copy"}]` when `hypervImportTargetDir()` resolves.

- [ ] **Step 1: Write the failing tests**
  - `TestExecHypervBackup_NoConfiguredDirStagesOnChosenVolumeAndRecordsIt`: manager with `StagingDir: ""`; fixed volumes C (system, 30 GiB) and D (500 GiB); estimate 40 GiB with `VHDPaths` on D; export seam records `exportPath` → it is under `<D>/Breeze/backup-staging/breeze-hyperv-*`; result metadata `stagingDir == <D>/Breeze/backup-staging`, `stagingSource == "default"`; no staging left.
  - `TestExecHypervBackup_AgentYAMLDirIsNeverRelocated`: manager `StagingDir` set to a too-small volume while D has room → refused with W01's shortfall message naming the configured dir; `exportCalls == 0`; `ensureHypervStagingDir` never called.
  - `TestEnsureDefaultStagingDir_UsesThePrivateDirCreator`: `ensureHypervStagingDir` stub records `<D>/Breeze/backup-staging` exactly once for a default run and never for a configured one; a stub error fails the run with that error.
  - `TestExecHypervRestore_DefaultCountsTheImportCopyOnSharedVolume`: import dir on D; D holds one copy plus headroom but not two; E holds one → staging chosen on E.
  - Update W01 tests that relied on `hypervStagingBase` returning `os.TempDir()` for an unset dir: they now set `StagingDir` explicitly (`newStagedManager` already does, `exec_hyperv_preflight_test.go:88-97`) — confirm no test constructs a manager without it, or stub `hypervFixedVolumes`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestExecHypervBackup_NoConfiguredDir|TestExecHypervBackup_AgentYAMLDir|TestEnsureDefaultStagingDir|TestExecHypervRestore_Default' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the Step 2 command and `cd agent && go test -race ./cmd/breeze-backup/`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): stage Hyper-V exports on a sensible volume by default (#<wave>)`

---

### Task 4: Cross-volume orphan sweep

**Files:**
- Modify: `agent/cmd/breeze-backup/exec_hyperv_staging.go` (new func), `agent/cmd/breeze-backup/main.go:298`
- Test: `agent/cmd/breeze-backup/exec_hyperv_staging_test.go`

**Interfaces:**
- Consumes: `hypervFixedVolumes`, `hypervIsFixedDrive`, `hypervIsSystemVolume`, `hypervDefaultStagingDir`, `sweepOrphanedHypervStaging` (`exec_hyperv_preflight.go:258`, unchanged).
- Produces: `func hypervSweepBases(configured string) []string` — `configured`, `os.TempDir()`, then `hypervDefaultStagingDir(root, system)` for each fixed volume. `main.go:298` becomes `sweepOrphanedHypervStaging(hypervSweepBases(helperStagingDir), hypervOrphanMinAge, hypervOrphanLegacyMinAge)`. A default directory that does not exist is skipped silently (the sweep already treats `IsNotExist` that way, `:274`).

- [ ] **Step 1: Write the failing tests**
  - `TestHypervSweepBases_IncludesEveryFixedVolumeDefaultDir`: volumes C (system), D, E (not fixed) → contains configured, `os.TempDir()`, `<C>/ProgramData/Breeze/backup-staging`, `<D>/Breeze/backup-staging`; not E's.
  - `TestSweepOrphanedHypervStaging_AcrossDefaultDirs`: stale `breeze-hyperv-1` in D's default dir and a fresh one in C's → stale removed, fresh kept.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestHypervSweepBases|TestSweepOrphanedHypervStaging' -v`
  Expected: FAIL (undefined `hypervSweepBases`).
- [ ] **Step 3: Implement; wire `main.go:298`.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): sweep orphaned Hyper-V staging on every fixed volume (#<wave>)`

---

### Task 5: Docs

**Files:**
- Modify: `apps/docs/src/content/docs/backup/hyperv.mdx` (the "Where the export is staged" note W01 wrote)

- [ ] **Step 1: Update the note:** with no `backup_staging_dir`, Breeze picks a volume per VM (the VM's own disk volume, else the data volume with most free space, else the system drive) that passes the space rule; it creates `Breeze\backup-staging` on data volumes or `ProgramData\Breeze\backup-staging` on the system drive, readable only by SYSTEM and Administrators; the job's snapshot details record the staging folder used; if no volume fits, the job fails with **Staging drive low on space** listing each volume's shortfall; `backup_staging_dir` always wins and is never relocated.
- [ ] **Step 2: Build** `pnpm --filter @breeze/docs build`. Expected: success.
- [ ] **Step 3: Commit** `docs(backup): default Hyper-V staging location (#<wave>)`

---

## Lab proof (required before merge)

Lab Hyper-V host with C: (system) and a data volume D:, `backup_staging_dir` unset. Pass condition for every scenario: **C: ends with its free space within 1 GiB of where it started, and no `breeze-hyperv-*` directory remains in any volume's staging directory.**

1. **VM larger than free space on C:, VM disks on D:.** The backup stages in `D:\Breeze\backup-staging`, succeeds, and the snapshot metadata shows `stagingSource: default` with that path.
2. **VM on C:, D: has room.** C: cannot hold the export plus the system headroom → staged on D:.
3. **Single-volume host that cannot fit the export.** Refused before Export-VM; message lists `C:\` and its shortfall.
4. **Hostile pre-created directory.** As a standard user, create `D:\Breeze` as a junction to a user-writable folder → the run refuses (reparse point) rather than staging through it. Delete it, run again: `icacls D:\Breeze\backup-staging` shows only SYSTEM and Administrators, inheritance disabled; Export-VM wrote there successfully.
5. **Drive filled mid-export** and **cancelled job** (W01 scenarios 3 and 4) repeated with default staging on D:.
6. **Orphan sweep.** Kill the helper mid-export (staging on D:), wait past 1 hour (or set the clock), restart the helper → the D: directory is removed at startup.

## Verification before PR

```bash
cd agent && go test -race ./... \
  && go vet ./... \
  && (cd .. && bash scripts/check-windows-vet.sh) \
  && GOOS=darwin go vet ./... \
  && golangci-lint run --new-from-rev=origin/main ./...
pnpm --filter @breeze/docs build
```

- CI's `test-agent-windows` runs `./internal/volinfo` (`IsFixedDrive`, `FixedMounts`); `cmd/breeze-backup` is covered on Windows by cross-compile vet and the lab only.
- After the last commit run the whole agent suite (`go test -race ./...`), not a scoped `-run`: `syscleanup`'s enumerator tests guard the move in Task 1.
- No API or web change in this wave.

## Decisions made in this plan

1. **The enumerator moves into `volinfo` (`FixedMountsFrom`) and `syscleanup` calls it**, instead of the helper importing `syscleanup`, which would link `patching` and `maintenance` into the backup helper.
2. **Only `DRIVE_FIXED` drives are candidates.** gopsutil's Windows partition list can include removable and network drives; the spec says fixed volumes. Volumes mounted only as folders (no drive letter) are not candidates, because the enumerator lists drive letters; they still work as a configured location.
3. **The directory is created with `securefs.EnsurePrivateDir`** (SYSTEM + Administrators, protected, no reparse points). The spec asks for an ACL VMMS can write to; VMMS runs as LocalSystem, so SYSTEM suffices, and private keeps local users from reading exported disks. The lab confirms Export-VM writes there (scenario 4).
4. **A configured directory (`agent.yaml`) is never re-ACLed** and never relocated: the operator chose it.
5. **"The volume holding the VM's virtual disks"** is the volume of the VM's current disks (`ExportEstimate.VHDPaths`); with disks on several volumes, each is preferred and the one with most free space wins.
6. **Preference order applies even when the VM's disk volume is the system volume**, as the spec orders it; that volume must still pass the stricter system headroom.
7. **Unknown size never picks the system volume** (consistent with W01's refusal rule) and picks without checking fit elsewhere, with a warning; the live guard still protects that run.
8. **Restore uses the same chooser with no preferred volume**, counting the Import-VM copy on whichever candidate shares the import destination's volume.
9. **Where staging went is recorded in snapshot metadata** (`stagingDir`, `stagingSource`) rather than as a warning, so a clean run does not look degraded; every refusal message already names the directory.
10. **The startup sweep includes non-existent default directories silently**; it never creates them.
