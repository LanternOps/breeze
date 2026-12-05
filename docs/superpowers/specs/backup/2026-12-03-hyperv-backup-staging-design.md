# Hyper-V backup staging: stop filling the system drive

**Status:** approved 2026-12-03
**Date:** 2026-12-03
**Area:** agent backup helper (`agent/cmd/breeze-backup`, `agent/internal/backup/hyperv`), API backup worker, web backup policy UI, docs

## Problem

A user reported that Hyper-V backups fill the C: drive. The code confirms it.

- A Hyper-V backup runs `Export-VM` and writes the whole VM to a local staging directory before it uploads anything (`exec_hyperv.go:284-296`).
- Staging defaults to the OS temp directory, which is on the system drive even when the VMs live elsewhere (`exec_hyperv_preflight.go:48-55`).
- The only override is `backup_staging_dir` in `agent.yaml`, edited by hand on the host. It is not documented, and the docs page still says no such setting exists (`apps/docs/.../backup/hyperv.mdx:58-60`).
- A free-space preflight exists (#7094) but:
  - it adds only 1 GiB of headroom, so a run that "fits" can still drive the system drive to almost zero for hours;
  - it lets the export run when it cannot estimate the VM size or read free space;
  - it measures the drive root, which is the wrong volume when staging sits on a volume mounted as a folder;
  - it checks once, before the export, and nothing watches free space while the export runs.
- `Export-VM` and the upload cannot be cancelled: the PowerShell call has no context and uploads use `context.Background()`.

## Goals

1. A Hyper-V backup never fills a drive. It refuses or aborts first, with a message that says which volume, how much is needed and how to fix it.
2. With no configuration, staging lands on a sensible volume, not the system drive when another volume can hold it.
3. An MSP can set the staging location from the console.
4. Long term, a Hyper-V backup needs no full local copy at all.

## Non-goals

- Incremental Hyper-V backups (RCT). Part 4 makes them possible later but does not deliver them.
- Changing staging for file, MSSQL, system-image or bare-metal backups. They are listed under "Later" where they share the same weakness.

## Design

Four parts. Parts 1 to 3 ship independently and in order. Part 4 starts with a spike.

### Part 1: free-space guard (agent)

**Preflight, stricter.**

- Headroom becomes the larger of 10 GiB and 10% of the volume, replacing the flat 1 GiB. When staging is on the system volume the headroom is the larger of 20 GiB and 15%.
- If the VM size cannot be estimated or free space cannot be read, the run is refused when staging is on the system volume. On any other volume it still proceeds with a warning, as today. This is the one deliberate behaviour change that can turn a previously running backup into a refused one; the error names the fix.
- Free space is read from the nearest existing ancestor of the staging directory, not the drive root, so mounted volumes are measured correctly. The rebuild engine already does this (`rebuild/winsystem_windows.go:740`); reuse it.
- The estimate resolves the VM by exact name, matching the export, instead of `Get-VM -Name`, which accepts wildcards.

**Live guard, new.**

- While `Export-VM` runs, and while the upload runs, the helper samples free space on the staging volume every 10 seconds.
- If free space drops below a floor (the larger of 5 GiB and 5% of the volume), the helper stops the export, removes the staging directory, restarts the VM if crash-consistent mode had saved it, and fails the job with a `staging_volume_low` failure category.
- Stopping the export needs a cancellable PowerShell call. `runPSContext` already exists (`hyperv/ps_context.go`); `ExportVM` moves onto it and `execHypervBackup` takes a context. The same context makes `backup_stop` work for Hyper-V jobs, which it does not today.
- The guard also runs during Hyper-V restore downloads, which stage a full copy the same way.

**Failure reporting.** The job's failure summary states the volume, the free space at abort, the amount needed, and the two fixes (free space, or set a staging location). The API maps `staging_volume_low` to a distinct failure category so it can be alerted on.

### Part 2: sensible default staging location (agent)

When neither the console nor `agent.yaml` sets a staging location, the helper picks one per VM:

1. Candidates are the local fixed volumes, using the existing enumerator in `syscleanup/volumes.go`.
2. A candidate qualifies if it passes the Part 1 preflight for this VM.
3. Preference order: the volume holding the VM's virtual disks, then the non-system volume with the most free space, then the system volume.
4. Staging goes in `<volume>\ProgramData\Breeze\backup-staging` on the system volume, and `<volume>\Breeze\backup-staging` elsewhere, created with an ACL that lets the Virtual Machine Management Service write (it performs the export, not the helper).
5. If no candidate qualifies, the run is refused with a message listing each volume and its shortfall.

The orphan sweep at helper startup (`sweepOrphanedHypervStaging`) is extended to every fixed volume's Breeze staging directory, since staging no longer lives in one of two known places.

### Part 3: console setting

**Home and level.** One optional field, "Staging location", on the backup feature of a configuration policy, shown when the backup mode is Hyper-V. It resolves through the normal policy hierarchy, so a device-level policy can override an org-level one. It is the only place in the console where the concept is set. Count of places the concept is configured: 1 before (`agent.yaml`), 2 after (`agent.yaml` as the local fallback, the policy as the managed setting).

**Precedence.** Policy setting, then `agent.yaml`, then the Part 2 default.

**Validation.** An absolute local Windows path, at most 260 characters, no UNC paths (the export runs as a local service and cannot be relied on to reach a share). The agent creates the directory if missing and applies the Part 1 preflight to it. If the configured location fails the preflight the run is refused; the agent does not silently fall back to another volume, because the operator chose it.

**Threading.**

- Shared schema: add `stagingDir` to the backup inline settings and to the profile-linked inline settings in `packages/shared/src/validators/backupTargets.ts`. Both are non-strict objects that strip unknown keys, so the field must be declared.
- API: forward it in `resolveBackupTargets` (`jobs/backupWorker.ts:609-629`) and in the on-demand route and AI tool (`routes/backup/hyperv.ts`, `services/aiToolsHyperv.ts`). The resolver in `featureConfigResolver.ts` hand-copies Hyper-V fields and must be extended.
- Agent: read `stagingDir` from the `hyperv_backup` and `hyperv_restore` payloads and use it for the preflight, the staging directory and the sweep list.
- Web: one field in `BackupTab.tsx` for Hyper-V mode, in all eight locales.

**Old agents.** A helper that predates this ignores unknown payload fields and would stage in the temp directory without saying so. The server gates on the helper's advertised protocol (`backupWriteHelperGate.ts`): when a staging location is set and the helper is too old to honour it, the job is refused with "update the agent" rather than run in the wrong place.

**No new table and no migration.** The setting lives in the existing `config_policy_backup_settings` jsonb.

### Part 4: no local copy (redesign, spike first)

**Direction.** Take a checkpoint of the VM, upload the now read-only parent virtual disks straight from where they sit, upload the VM configuration, then delete the checkpoint. Local staging drops from the size of the VM to the size of the configuration files.

**What already exists to build on.** Checkpoint create and delete by exact VM identity, the virtual-disk parent-chain walk, cancellable PowerShell, and uploads that read directly from a source path and verify it did not change during the read.

**Open questions the spike must answer before any design is fixed.**

1. Does a production checkpoint give application-consistent parent disks on Windows guests, and what do Linux guests get?
2. What does restore need? Today restore requires an `Export-VM`-shaped tree and runs `Import-VM -Copy`. Disks uploaded from their original paths need either a synthesised export tree or a restore that registers the configuration and re-points the disks.
3. How large does the checkpoint's differencing disk grow on a busy VM during a multi-hour upload, and on which volume? This moves the free-space risk rather than removing it, so the Part 1 guard must watch that volume too.
4. Behaviour with existing checkpoints, pass-through disks, shared disks and replicated VMs.

**Compatibility.** A new manifest layout gets a new `backupKind`; `hyperv_export` snapshots stay restorable forever. The design decision on the manifest goes to the advisor quorum once the spike reports.

**Deliverable of the spike.** A written result against the four questions, run on the lab Hyper-V host, and a go or no-go recommendation.

#### Decisions after the spike (2026-12-04)

The spike ([result](2026-12-04-hyperv-checkpoint-backup-spike-result.md)) recommends go with conditions. Plans: [overview](../../plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md).

**Conditions (binding):**

1. Checkpoint type `ProductionOnly`, never `Production`; confirm `IsSaved = False`. On refusal, fail naming the cause (guest VSS requestor, or `hv_vss_daemon` on Linux), or take an explicit `Standard` crash-consistent backup, recorded as such and without its memory `.VMRS`, only when the policy allows it.
2. Upload set from the checkpoint object (`Get-VMSnapshot | Get-VMHardDiskDrive`), the full parent chain, and the checkpoint's own `.vmcx`, `.vmgs`, `.VMRS`; never the live configuration. Wait until the named checkpoint is listed and the disks have switched.
3. The "unchanged during the read" baseline is taken after that point.
4. The Part 1 guard watches the volume of the parent disks (the differencing disk sits beside its parent); abort = stop the upload and delete the checkpoint by exact name; failure `staging_volume_low` naming that volume; a write-rate preflight; a start-up sweep of leftover backup checkpoints; a failed delete near the floor is reported and left to the sweep.
5. Restore downloads an export-shaped tree, verifies hashes, re-parents chains, imports with `Import-VM -Copy -GenerateNewId -VhdSourcePath`, and verifies every chain resolves under the destination before staging is deleted. `hyperv_export` snapshots keep today's path.
6. Refused up front: pass-through disks, shared VHDX and VHD Sets, Hyper-V Replica (Primary or Replica).
7. Behind a server flag and a per-policy opt-in; old helpers and old servers handled like Part 3's protocol gate.

**Manifest (advisor quorum, decided):** new `backupKind` `hyperv_checkpoint` with an attested, versioned manifest recording a disk graph (node, parent node, content hash, format, type, restore path), each attachment's controller slot and leaf node, and each file's role (`disk`, `vmcx`, `vmgs`, `vmrs`), size and checksum. Every ancestor disk is listed in the snapshot's own `files[]` under the snapshot's own storage keys, because retention marks objects by `files[].backupPath`; no reuse across snapshots yet. The export-shaped tree is built at restore time. Listing, reconciliation, the REST routes, the AI tool and the assurance script carry the kind and the VM identity.

**Corrections from reading the code:**

- Uploads do not always read in place: a destination that cannot report a digest gets a full private copy in the staging directory (`agent/internal/backup/upload_digest.go`), and only the S3 immutable path checks size and time after the read. The checkpoint method uses its own in-place upload with its own unchanged check, and refuses a destination that cannot read in place.
- Checkpoint create and delete today select the VM by exact name, not identity; the new scripts resolve the name once and then address the VM by id.
- The kind lives only in snapshot metadata, reconciliation drops it, and both restore paths accept only `hyperv_export`; W05a and W07a fix that without a migration.
- There is no Hyper-V restore screen in the web app; restores stay on the REST route and the AI tool.

**Release order (revised after review, 2026-12-04):** the write protocol stays 2, because an older server reads an unknown write protocol as 0 and refuses every S3 backup. The checkpoint capability is a separate heartbeat field and a nullable `devices` column (one migration, W05a); a `null` report never keeps a positive value, and delivery is decided by the report that carries the command. Agent and server can therefore ship in either order. The agent advertises the capability only in W06, after it can restore what it backs up.

**Also revised after review:** ownership of a backup checkpoint is proven by a journaled create intent and the checkpoint's GUID under a per-VM file lock, never by a name; the restore places ancestor disks directly in the new VM's folder, binds every drive to its manifest leaf and checks each chain against the graph, and journals staging so no registered VM ever depends on a folder a cleaner can delete; manifest paths pass canonical rules before any I/O. Full record: the overview's "Review record".

## Docs

`apps/docs/src/content/docs/backup/hyperv.mdx` is corrected in Part 1 (it currently says no staging setting exists) and extended in Parts 2 and 3: where staging goes, how much space is needed, the console setting, `backup_staging_dir`, and what the new refusal and abort messages mean.

## Testing

- **Agent unit tests** use the existing seams (`stubHypervSeams`, `volumeFreeBytes`, fake `psRunner`). New cases: headroom rules per volume type, refusal on unknown estimate for the system volume, mounted-volume probing, live-guard abort with cleanup and VM restart, cancellation, default-location ranking, sweep across volumes, payload `stagingDir` precedence.
- **API tests:** the field survives schema parsing, the resolver, the worker payload and the on-demand route; the old-helper gate refuses.
- **Web tests:** the field renders only in Hyper-V mode and round-trips.
- **Lab proof on a real Hyper-V host**, required before each agent part merges: a VM larger than free space on C: with a second volume available; a single-volume host that cannot fit the export; a drive filled by another process mid-export; a cancelled job. In each case C: must end with its free space intact and no staging directory left behind.

## Rollout

- Parts 1 and 2 ship in the agent and need a release plus fleet promotion.
- Part 3 needs the API and web deployed and an agent that honours the field; the gate covers the gap.
- Part 1's stricter refusal on the system volume is called out in the release notes as a behaviour change.

## Risks

- **A backup that ran yesterday is refused today.** Intended, on the system volume only, with an actionable message. The alternative is the reported outage.
- **Default location surprises an operator** by creating a `Breeze` directory on a data volume. The job result records where staging went.
- **Live-guard false aborts** when another process briefly consumes space. The floor is deliberately low and the abort is clean; the job can be rerun.
- **Part 4 trades one space risk for another** (checkpoint growth on the VM's volume). The spike measures it before commitment.

## Corrections found during planning

Reading the code for the wave plans showed the design above is wrong or incomplete in these places. The plans follow the corrected version.

- **Stopping the export.** `Export-VM` runs as a job inside the Virtual Machine Management Service, so cancelling the PowerShell call probably does not stop it (inferred, not yet checked). W01 starts with a lab check, then stops the job through the service itself before removing the staging directory.
- **Reusing existing helpers.** The rebuild engine's free-space probe and the fixed-volume enumerator cannot be called from the backup helper as they stand. W01 and W02 move both into a new shared package, `agent/internal/volinfo`.
- **`backup_stop`.** A cancellable context is enough for scheduled jobs only. On-demand runs are dispatched under a command id that differs from the job id the stop names, so the helper also needs a job-id lookup.
- **Schema stripping.** Only the profile-linked settings object strips unknown keys. The legacy one keeps `targets` as an open record, so W03 must reject a raw `targets.stagingDir` rather than rely on stripping.
- **Release order for Part 3.** The old-helper gate raises the helper's write protocol from 1 to 2. An API that predates W03 treats 2 as unknown and would refuse every S3 backup from a newer agent, so the API change must ship no later than the agent.
- **Windows CI.** The Windows test job does not list the Hyper-V packages, so Windows coverage there is compile-only. The lab proof is the real gate for agent parts.
- **Failure category.** Preflight refusals carry `staging_volume_low` too, not only live aborts.

## Later (out of scope, same weakness)

- A failed Hyper-V upload leaves the objects it already uploaded.
- System-image, verify and bare-metal staging always use the OS temp directory and ignore `backup_staging_dir`, with no free-space check.
- `RCTEnabled` in VM discovery is derived from the replication mode, so it reports Hyper-V Replica, not change tracking.
- File backups do not surface skipped-file counts while running.

## Waves

| Wave | Scope | Surface |
|---|---|---|
| W01 | Part 1: stricter preflight, live guard, cancellation, failure category, docs correction | agent, small API mapping |
| W02 | Part 2: default staging location, cross-volume sweep | agent |
| W03 | Part 3: console setting, payload threading, old-helper gate, docs | shared, API, web, agent |
| W04 | Part 4 spike on the lab host, written result | none shipped |
| W05a | Part 4: manifest contract, checkpoint capability column (migration) and its gates, kind through listing and reconcile | shared, API |
| W05b | Part 4: checkpoint backup engine, dark | agent |
| W06 | Part 4: checkpoint restore; helper advertises the checkpoint capability (write protocol stays 2) | agent |
| W07a | Part 4: rollout flag, policy method, dispatch, restore routing, docs | shared, API, docs |
| W07b | Part 4: method and fallback fields in the policy and profile editors | web |
| W08 | Part 4: certification on non-nested hardware (owner and hardware gate) | none shipped |
