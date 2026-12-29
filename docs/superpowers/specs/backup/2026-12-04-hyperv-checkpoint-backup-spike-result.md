---
title: Hyper-V checkpoint-based backup, spike result
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
brief: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging-w04-spike.md
date: 2026-12-04
recommendation: go with conditions
---

# Hyper-V Checkpoint-Based Backup: Spike Result

Every claim is labelled **verified** (seen on the lab host; command and output in the appendix), **inferred** (reasoned from what was seen or from documentation, source named) or **not checked** / **not established**.

## Summary

**Recommendation: go with conditions.** The three facts that decide it:

1. **The parents are readable and immutable (P1, P2: yes, verified).** After a checkpoint, SYSTEM opens the parent VHDX with the helper's own `os.Open`, and even with a share-read-only open (true of the parent disk; the live configuration files refuse that), reads it at full speed or throttled for 16 to 30 minutes, and its size, last-write time and SHA-256 are unchanged after 30 minutes of guest writes, on Windows with SQL Server and on Linux.
2. **The checkpoint's own configuration plus its parent disks is a restorable export-shaped tree (Q2, verified).** Laid out as `Virtual Machines\<checkpoint id>.vmcx/.vmgs/.VMRS` and `Virtual Hard Disks\<parent>.vhdx`, it imports with today's `Import-VM -Copy -GenerateNewId` with zero incompatibilities, keeps every setting checked (including vTPM and the TPM's identity), and boots (for WIN-TPM the disk contents were not part of the test; see Q2). The live configuration does not work.
3. **The checkpoint's differencing disk grows to the guest's working set within minutes, and at the guest's write rate for new data (Q3, verified, nested).** It sits next to the parent, not in `SnapshotFileLocation`. Deleting the checkpoint merges a 3 to 7.7 GiB AVHDX in 6 to 32 seconds with the VM running (nested), with guest write stalls of up to 5 seconds. The free-space risk moves to the VM's own volume and needs the W01 guard there, with "delete the checkpoint" as the abort.

The conditions: use `ProductionOnly` (never `Production`, which silently falls back to a standard checkpoint), take the parents from the checkpoint object, and refuse pass-through disks, shared VHDX, VHD Sets and Replica VMs up front; cross-host vTPM restore is not established.

Terms: P1/P2 and Q1 to Q4 are the brief's preconditions and questions; "the W01 guard" is the live free-space guard of spec Part 1 (`agent/cmd/breeze-backup/exec_hyperv_guard.go`); AVHDX is the checkpoint's differencing disk; RCT is Hyper-V resilient change tracking; QD1 is a queue depth of one.

## Environment

All of it is a nested lab: a Windows 11 Pro machine (build 26200) runs the lab host as a Hyper-V guest with nested virtualization, and the spike's guests run inside the lab host. Throughput, latency and timing numbers are nested numbers on one SSD-backed volume. Conclusions that depend only on what Hyper-V allows or refuses, which files change, what a file contains and how a restore is laid out do not depend on speed; the ones that do are marked "nested".

| Item | Value |
|---|---|
| Lab host | Windows Server 2022 Standard (evaluation) 21H2, build 20348.587, Hyper-V role, VMMS 10.0.20348.261, highest VM configuration version 10.0 |
| Lab host resources | 4 vCPU, 8 GB static memory; C: 60 GB system volume; D: 150 GB data volume (NTFS) |
| Lab host extras | SQL Server 2025 Express RTM (17.0.1000.7) was already installed on the lab host before the spike; used only to attach database files for `DBCC CHECKDB` |
| WIN (stands in for WIN-SQL) | Windows Server 2022 Standard (evaluation) 21H2 build 20348.587, domain member (no domain controller reachable), Generation 2, configuration version 10.0, 2 vCPU, 3 GB static, one 40 GB dynamic VHDX (16 MiB blocks) on D:, integration services 10.0.20348, SQL Server 2025 Express RTM 17.0.1000.7 with a 1.5 GB test database (400,000 rows of 2 KB, simple recovery) |
| WIN-TPM | Same OS image, 2 vCPU, 2 GB static, a differencing VHDX whose parent is the untouched base VHDX (this is also the shared-parent case), vTPM on with a local key protector (`UntrustedGuardian`) |
| LNX-IS | Ubuntu 24.04.5 LTS cloud image, kernel 6.8.0-147-generic, Generation 2 (Secure Boot, Microsoft UEFI CA template), configuration version 10.0, 2 vCPU, 1 GB static, one 16 GB dynamic VHDX, `linux-cloud-tools` 6.8.0-147 with `hv_vss_daemon` and `hv_kvp_daemon` running |
| LNX-NOIS | The same VM before `linux-cloud-tools` was installed, and again with `hv-vss-daemon` stopped and disabled. Both behave the same |
| Write load | diskspd 2.3.0 and a T-SQL update loop of 50-row updates (WIN); fio 3.36 and a rate-limited `O_DIRECT` Python writer (LNX) |
| Upload stand-in | A Go reader (Go 1.27.4) that opens the file with `os.Open` as the backup helper does (`upload_digest.go`), reads it to the end while hashing (optionally limited to 6.25 MB/s, the brief's 50 Mbit/s), and compares size and last-write time before and after. Run as SYSTEM through a one-shot scheduled task |
| Downloads used | diskspd (Microsoft's GitHub release, Authenticode signer Microsoft Windows), SQL Server Express (Microsoft's link now serves SQL Server 2025 Express; signer Microsoft Corporation), `linux-cloud-tools` and `fio` from the Ubuntu archive |

Lab constraints that shaped the runs (verified): the Windows evaluation image's grace period has expired, so `wlms.exe` shuts the guest down about an hour after each boot (System event 1074; `slmgr /dli`: `0xC004F009 grace time expired`). Every WIN run was fitted inside one boot; the light run lost its last 3.4 minutes to it. The outer machine's spare disk space limited the working sets to a few GiB, and the guests' memory to 3, 2 and 1 GB.

## Preconditions (P1, P2)

| Check | Result | Label | Evidence |
|---|---|---|---|
| P1. SYSTEM can open the parent while the VM runs | Yes. Go `os.Open` and a strict share-read-only `CreateFile` both succeed: after the checkpoint nothing holds the parent open for writing | verified (LNX, WIN light, WIN medium, WIN heavy) | A.2 |
| P1. Read throughput | 135 to 481 MB/s unthrottled (nested; 481 MB/s with the VM Off); exactly 6.25 MB/s when throttled, for 16 minutes (LNX, whole 5.98 GB file) and 30 minutes (WIN, 11.25 GB of 20.3 GB, stopped by time limit) | verified, nested | A.2 |
| P1. Size and last-write time unchanged across the read | Yes, every read. The parent's last-write time is set at the moment of the checkpoint (17:16:48.7 for a 17:16:52 checkpoint; 17:53:31.8 for 17:53:33; 19:17:46.9 for 19:17:48), so the upload's "unchanged" baseline must be taken after the checkpoint completes | verified | A.2 |
| P2. Parent hash equal before and after 30 minutes of guest writes | Yes. LNX: same SHA-256 at T+0, T+26.6 and T+30.7 min under 2 MB/s random writes. WIN medium: same at T+0 and T+30 under 20 MB/s random writes. WIN heavy: same at T+0 and T+30 under a 4 GiB append and 100 MB/s sequential rewrites plus SQL updates. WIN light (SQL + 2 MB/s): same at T+0 and T+30, but the guest was shut down by the evaluation timer at T+26.6 | verified | A.3 |

Neither precondition is a "no", so the spike continued.

## Q1 Consistency

**Answer (verified):** a `ProductionOnly` checkpoint gives application-consistent parents on Windows (SQL Server froze and thawed through VSS) and file-system-consistent parents on Linux when `hv_vss_daemon` runs (the file systems were frozen). Without a working guest VSS path, `ProductionOnly` is refused, while `Production` silently takes a standard checkpoint that saves memory; its parent disks alone are only crash-consistent. `Get-VMSnapshot`'s `SnapshotType` is `Standard` in every case and cannot tell them apart.

| Guest | Checkpoint asked | Taken | Freeze evidence | CHECKDB / fsck on the parent | How the host tells |
|---|---|---|---|---|---|
| WIN, SQL running | `ProductionOnly` | production; 4.2 s idle, 6.7 to 7.6 s under load (nested) | SQL events 3197 "I/O is frozen" and 3198 "I/O was resumed" on all four databases, 531 ms apart; SQL Server error log "suspended for snapshot backup … successfully resumed"; msdb `backupset` rows `is_snapshot=1, is_copy_only=1` (copy-only, so the customer's own log backup chain is not broken: inferred from SQL Server's copy-only semantics) | Read-only `chkdsk`: no problems. Database files attached on another SQL Server: recovery rolled 2 transactions forward, 0 back; `DBCC CHECKDB` clean; 400,000 rows | checkpoint `Msvm_VirtualSystemSettingData.IsSaved = False`, checkpoint `.VMRS` 45 KB |
| WIN, guest VSS requestor (`vmicvss`) stopped | `ProductionOnly` | refused: "Production checkpoints cannot be created for 'WIN'" (VMMS-Admin 18016 + 18012) | none | not run | the error |
| WIN, `vmicvss` stopped | `Production` | standard, silently; 3.9 to 4.9 s | none (no 3197/3198) | Read-only `chkdsk`: no problems. Attach needed real crash recovery: **738 transactions rolled forward** in 10 s (versus 2 for the VSS image), 0 back; `DBCC CHECKDB` clean | `IsSaved = True`, checkpoint `.VMRS` 749 to 815 MB (memory). No event records the fallback |
| WIN-TPM (vTPM on) | `ProductionOnly` | production | not collected (no SQL) | not run | `IsSaved = False` |
| LNX-IS (`hv_vss_daemon` running) | `ProductionOnly` under fio load | production, 1.4 s | journal: `hv_vss_daemon: VSS: op=FREEZE: succeeded`, then `op=THAW: succeeded`, same second | ext4 superblock `clean`, last write at the freeze second. `fsck -n -f` reports 2 orphan inodes (files open but deleted at freeze time); after a mount processed them, `fsck -n -f` is clean | `IsSaved = False` |
| LNX-NOIS (no daemon, or stopped and disabled) | `ProductionOnly` | refused, same 18016 + 18012 | none | n/a | the error |
| LNX-NOIS | `Production` | standard, silently | none | ext4 has `needs_recovery` set: crash-consistent | `IsSaved = True`, `.VMRS` 345 to 578 MB |

**Linux and applications (inferred):** the Linux daemon freezes file systems; it does not quiesce applications such as a database unless they are given freeze hooks. Linux results are file-system-consistent, not application-consistent.

**Side finding (verified):** today's `hyperv_export` "application" mode is a plain `Export-VM` of the running VM. Its export held a 646 MB `.VMRS`, and the restored VM came back in the **Saved** state. Today's export therefore captures memory (`Export-VM`'s default `-CaptureLiveState CaptureSavedState`, inferred from Microsoft's cmdlet documentation) rather than a guest-VSS-consistent disk. A `ProductionOnly` checkpoint is a stronger consistency guarantee than today's path. The code comment at `agent/internal/backup/hyperv/backup.go:30-31` ("Uses Hyper-V VSS integration") is therefore misleading; correcting it is a follow-up outside this docs PR.

**Implication for the design:** ask for `ProductionOnly`. On refusal, fail with a message naming the cause (guest VSS requestor or Linux daemon missing), or, only when the policy allows it, retry as an explicitly crash-consistent backup and record that in the manifest. Never use `Production`: its fallback is silent and leaves a memory-state file the backup would not use. Read `IsSaved` from the checkpoint's setting data to confirm what was taken. The crash-consistent route, where allowed, means asking for a `Standard` checkpoint deliberately, recording it as crash-consistent in the manifest, and not uploading its memory `.VMRS`; it was not exercised as a backup here. SQL Server recovered cleanly from the crash-consistent image too, which is SQL's design and not a property other applications share (inferred).

## Q2 Restore

**Answer (verified):** back up the checkpoint's **own** configuration files (`Snapshots\<checkpoint id>.vmcx`, `.vmgs`, `.VMRS`, about 4.3 MB in total) with the parent disks. Laid out as an export tree, they restore through today's `Import-VM -Copy -GenerateNewId` unchanged.

| Path | Works | Settings lost | Agent steps | Space at restore |
|---|---|---|---|---|
| A. Export-shaped tree from the checkpoint's configuration + parent disks | yes (LNX in 32.6 s incl. 7.7 GB copy; WIN-TPM in 5.8 s), 0 incompatibilities, boots. WIN-TPM's disk was hard-linked and had been updated by the checkpoint merge, so that run tests configuration and vTPM, not disk contents | none of those checked: memory, processors, NIC switch and static MAC, Secure Boot template, enabled integration services, checkpoint type, automatic checkpoints off, vTPM with its key protector and the same TPM endorsement key | download into `Virtual Machines\` and `Virtual Hard Disks\`; then today's import. `Compare-VM` found the disks in the tree's `Virtual Hard Disks` folder even with the original parent missing, without `-VhdSourcePath` | the VM's disks once in the download tree plus once in the import destination (today's import is `-Copy`), as today |
| A2. Same tree from the live configuration (`Virtual Machines\<vm id>.vmcx`) | no. `Compare-VM` fails: "failed to copy file … `<vm id>.VMRS` … cannot find the file" | n/a | n/a | n/a |
| B. `New-VM` + attach disks (today's `vmcreate.go` path) | Windows yes (inferred, it is today's bare-metal path); **Linux no**: `vmcreate` hard-codes Secure Boot with the `MicrosoftWindows` template and the Ubuntu guest did not boot (heartbeat `NoContact` after 150 s); with `MicrosoftUEFICertificateAuthority` the same disk booted | NIC (none, or a switch with a new MAC), every disk but the one given, Secure Boot template, vTPM, integration services settings, checkpoint type, VM ID | create, attach, set firmware | the VM's disks once (no copy needed) |

Details, each verified unless marked:

- **Readable configuration while running (Q2.3):** the live `.vmcx`, `.vmgs` and `.VMRS` are held open for writing by the VM's worker. A share-read-only open fails with a sharing violation; Go `os.Open` (read with write sharing) reads all three fully, size and time unchanged. They are the wrong files anyway: the live `.vmcx` points at the AVHDX and needs the live `.VMRS`. The checkpoint's copies sit in `SnapshotFileLocation\Snapshots\`, kept their checkpoint-time write stamps 8.5 minutes later while the live `.vmcx`, `.vmgs` and `.VMRS` changed, and reference the parent disks. **The checkpoint's own configuration is the one to back up.**
- **Export tree for comparison (Q2.1):** `Export-VM` of the running WIN wrote `WIN\Virtual Machines\<id>.vmcx` (41 KB), `.vmgs` (4 MB), `.VMRS` (646 MB), `WIN\Virtual Hard Disks\WIN.vhdx`, and an empty `WIN\Snapshots\`. Path A reproduces this layout except the `.VMRS` is 45 to 82 KB (no memory).
- **vTPM (Q2.4):** vTPM works in the nested lab host (`Set-VMKeyProtector -NewLocalKeyProtector`, `Enable-VMTPM` succeeded; the guest reported `TpmPresent`, `TpmReady`). Restoring WIN-TPM through path A on the same host kept `TpmEnabled` and a 5,183-byte key protector, booted, and the guest TPM had the **same endorsement-key hash**: the TPM state travels in the checkpoint's `.vmgs`. Restore on a second host: **not checked** (no second host). **Inferred** (Microsoft's guidance on moving shielded and vTPM VMs): the target host needs the source host's `UntrustedGuardian` certificates with private keys, so a cross-host restore needs a guardian export step or a key protector re-created on the target, which loses the TPM's sealed secrets.
- **Differencing chains:** `Import-VM -Copy` copied only the differencing disk; the restored copy still points at the original base path (`D:\spike\base\win-base.vhdx`). A restore of a chain must put every ancestor in place at its recorded path, or re-parent (`Set-VHD -ParentPath`) or merge the chain after download (inferred from the copy behaviour).
- **Old snapshots (Q2.5):** a `hyperv_export` tree made by today's `Export-VM` restores through today's `Import-VM -Copy -GenerateNewId` (57 s, 0 incompatibilities; comes back Saved). Nothing in path A changes that code path; a new `backupKind` keeps the two apart.
- **Which disk wins when the original parent still exists at its recorded path on the restore host:** not established (`Compare-VM` reports only destination paths). Passing `-VhdSourcePath <tree>\Virtual Hard Disks` removes the doubt and cost nothing in the test.

**Recommended restore path:** A. It is the existing restore code with a download step that writes a tree, and it is the only path that keeps vTPM, Secure Boot template, NICs and integration settings.

**Effect on the manifest (input to the advisor quorum):** the manifest must record, per object, its role in the tree (configuration file of the checkpoint, or virtual disk) and, for disks, the parent chain (each file's parent by name), so restore can lay out the tree and re-parent. See the manifest question below.

## Q3 Checkpoint growth

**Answer (verified, nested):** the AVHDX is created **in the same folder as the parent VHDX**, not in `SnapshotFileLocation` (with `SnapshotFileLocation` moved to C:, the AVHDX still appeared on D: next to `WIN.vhdx`; only the checkpoint's `.vmcx`, `.vmgs` and `.VMRS` went to C:). It grows in whole 2 MiB blocks (the AVHDX's `BlockSize`; the Linux parent VHDX uses 16 MiB). So its size tracks the number of distinct 2 MiB regions the guest writes during the backup window, not the volume of writes (inferred from the block size and the curves). A pure overwrite of a fixed file reached its working set within one to two minutes and then barely grew; with SQL updates added it kept growing for about 9 minutes (WIN light); new data grew the AVHDX at the guest's write rate (WIN heavy).

| Run (the brief's 4-hour upload scaled to a 30-minute throttled read) | Guest write load | AVHDX after 1 to 2 min | AVHDX at 30 min | Merge (VM running unless noted) | Guest write latency during merge |
|---|---|---|---|---|---|
| LNX light | 2 MB/s random 8 KiB over a 3 GiB file | 3.07 GiB at 1.5 min | 3.10 GiB | 3.10 GiB in 6 to 11 s (VMMS 19070 to 19080: 6 s) | 10-s window: 1.1 MB/s instead of 2, p99 48.8 ms, max 346 ms (baseline 10-s windows: p99 7.2 to 19.2 ms, max 12 to 173 ms) |
| WIN light | 2 MB/s random 8 KiB over a 3 GiB file + SQL updates (about 21 transactions/s of 50 rows) | 3.97 GiB at 0.8 min | 6.19 GiB from T+9 min; 6.51 GiB at the evaluation shutdown (T+26.6) | 6.51 GiB in 16.1 s, VM Off | n/a (VM Off) |
| WIN medium | 20 MB/s random 64 KiB over a 3 GiB file (achieved 20.00 MB/s for 2,700 s; the SQL loop failed to connect, see appendix) | 3.16 GiB at 2 min | 3.47 GiB; 3.72 GiB at merge (T+33) | 3.72 GiB in 15.7 s | QD1 8 KiB probe: p99 0.88 ms, **max 5,018 ms** (one stall); 60 s before the merge: p99 1.36 ms, max 172 ms |
| WIN heavy | 100 MB/s: append a new 4 GiB file (started T+4.75 min), then rewrite it sequentially at 100 MB/s; SQL updates (about 20 transactions/s) | 0.32 GiB before the append; **4.72 GiB 40 s into the append** (+4.4 GiB at the write rate) | 7.38 GiB from T+14; 7.41 GiB at T+30; 7.66 GiB at merge (T+32) | 7.66 GiB in 31.8 s | probe: 5.76 MB/s, p99 31.1 ms, max 1,031 ms; 60 s before: p99 15.8 ms, max 97 ms |

- **Which volume:** the parent's. The W01 guard must watch the volume holding the VM's virtual disks (the AVHDX folder is the parent's folder), not the staging volume and not `SnapshotFileLocation` (verified).
- **Would W01's floor have tripped (Q3.3):** not exercised. The floor on the lab host's D: (150 GB) is the larger of 5 GiB and 5% = 7.5 GiB; free space never fell below 88.0 GiB in any run (sampler minimum, A.6), so the guard path was never tested. The runs were sized to the outer machine's spare space; this is not evidence that the floor is never reached.
- **Is a 2× or 3× growth bound a usable preflight rule:** no (inferred from the curves). Growth does not scale with anything the agent knows before it starts: a VM that rewrites a 50 GiB database file at 2 MB/s grows the AVHDX towards 50 GiB within the hour; a VM that appends at 100 MB/s grows about 335 GiB per hour until the guest disk is full (both illustrations, not measured). The only hard bound is the sum of the virtual disks' sizes.

**Proposed preflight and guard rule (inferred):**

1. Preflight on the parent's volume: require free space of at least the W01 headroom plus an estimate of `min(sum of the VM's virtual disk sizes, recent guest write rate × expected upload time)`, the write rate read from the `Hyper-V Virtual Storage Device` counters over the minute before the checkpoint. Refuse with the numbers if not met.
2. Live guard (W01's, every 10 s) on the parent's volume for the whole upload. On the floor: stop the upload, **delete the checkpoint** (a merge of a few GiB took seconds here), fail the job with `staging_volume_low` naming the VM's volume. A merge into a dynamic parent can allocate new blocks in the parent on the same volume (inferred; not measured), so near the floor the abort itself can fail: record that failure and leave the checkpoint to the start-up sweep. "Seconds" holds for AVHDX files up to 7.7 GiB, nested.
3. Always delete the checkpoint at the end, by exact name, and sweep leftover backup checkpoints at helper start-up (a crash leaves the AVHDX growing).

Merge cost: 0.24 to 0.52 GiB/s nested (3.10 GiB in 6 to 11 s, 3.72 GiB in 15.7 s, 6.51 GiB in 16.1 s Off, 7.66 GiB in 31.8 s). Guest writes slow down during the merge, with stalls of 0.35 s, 1.0 s and 5.0 s seen. Real hardware will differ (not checked).

## Q4 Edge cases

| Case | Checkpoint allowed | Error / behaviour | Side effects | Required handling |
|---|---|---|---|---|
| Existing user checkpoints (chain of two) | yes | The backup checkpoint becomes a child of the current state. Upload must include every ancestor: the current state's AVHDX at checkpoint time, each user checkpoint's AVHDX, and the base VHDX. Deleting the backup checkpoint by exact name (the filter `buildCheckpointScript` uses) merged only its own AVHDX; `user-A` and `user-B` and their disks were untouched (verified) | Restores the current state only (inferred: user checkpoints' configurations are not uploaded); needs every ancestor or a merge after download | Walk the chain from the checkpoint object, upload all ancestors; warn on long chains |
| Race after `Checkpoint-VM` | n/a | `Checkpoint-VM` returned after about 1 s, but the VM's reported disk had not switched to the new AVHDX at that moment in all three tries (it had by the first re-check, 3.6 s later), and once the checkpoint was not yet listed. Reading the chain from the live drive in that window gave a wrong upload set: it listed two files and missed the third (verified, A.7) | none | Take the parents from `Get-VMSnapshot \| Get-VMHardDiskDrive` (verified to return the read-only parent), and wait until the named checkpoint is listed |
| Pass-through disk | **no**, every type | "Cannot take checkpoint for '<vm>' because one or more pass-through disks are attached." (verified) | none | Refuse up front when any `Get-VMHardDiskDrive` has a `DiskNumber`; today's export cannot include a pass-through disk either (inferred) |
| Shared VHDX (`-SupportPersistentReservations`) and VHD Set (`.vhds`) | not established | Attaching either on standalone (non-cluster) storage is refused: "The storage where the virtual hard disk is located does not support virtual hard disk sharing." (verified). Checkpoint behaviour needs a cluster shared volume or a scale-out file server | n/a | Refuse VMs with a shared VHDX or VHD Set attached until tested on a cluster |
| Hyper-V Replica | not checked | Needs a second Hyper-V host (a Replica server is a different host; inferred from the Replica design) | n/a | Not established; until checked, refuse VMs whose `ReplicationMode` is Primary or Replica |
| Shared parent (gold image) | yes | WIN-TPM's checkpoint disk is its own differencing VHDX; its parent is the shared base. `Get-VHD`'s `DiskIdentifier` is the same for every file of a chain (seen on a four-file chain), so it is not a per-file identity. Restore of the child alone points back at the original base path (verified) | none | Key de-duplication on the parent file's content hash (the upload already computes SHA-256), plus path and size as a hint; restore must place or re-parent the shared base |

## Recommendation

**Go with conditions.**

Conditions:

1. Checkpoint type `ProductionOnly`. On refusal, fail with the cause, or take an explicit, recorded crash-consistent backup if the policy allows it. Confirm with `IsSaved = False`.
2. Upload set = the checkpoint's disks from the checkpoint object, their full parent chain, and the checkpoint's own `.vmcx`, `.vmgs`, `.VMRS`. Never the live configuration.
3. The "unchanged during the read" baseline is taken after the checkpoint is listed and the disk switch is visible.
4. The W01 guard watches the parent's volume, with "delete the checkpoint" as the abort; a preflight based on recent write rate; a start-up sweep of leftover backup checkpoints.
5. Restore = download into an export-shaped tree, re-parent chains, then today's `Import-VM -Copy -GenerateNewId` with `-VhdSourcePath`.
6. Refuse up front (shipped behaviour until lab certification relaxes it): pass-through disks, VMs with a shared VHDX or VHD Set, VMs whose `ReplicationMode` is Primary or Replica. Linux guests without `hv_vss_daemon` take the crash-consistent path or are refused.
7. `hyperv_export` snapshots keep today's restore path; the checkpoint layout gets a new `backupKind`.

Open risks:

- All timing is nested. Merge stalls (5 s seen) and merge times on real storage under real load are not established.
- Cross-host vTPM restore is not established.
- Shared VHDX, VHD Sets and Replica are not established.
- Growth for append-heavy VMs is unbounded in principle; the guard, not the preflight, is what keeps the volume safe.
- When the original parent still exists on the restore host, which file `Import-VM` copies without `-VhdSourcePath` is not established.

Proposed W05+ outline (if go):

- **W05** agent: checkpoint backup engine behind a feature flag: `ProductionOnly` checkpoint by exact name, upload set from the checkpoint object and chain walk, checkpoint configuration files, guard on the parent's volume with checkpoint deletion as the abort, start-up sweep.
- **W06** agent: restore from the new layout: tree synthesis, chain re-parenting, `Import-VM -Copy -GenerateNewId -VhdSourcePath`; `hyperv_export` untouched.
- **W07** API + web: the new `backupKind`, refusals and their messages (pass-through, shared disks, Replica, no guest VSS), crash-consistent fallback as a policy choice.
- **W08** lab certification on non-nested hardware: merge time and stalls under load, cross-host vTPM, a cluster for shared disks, Replica.

**Manifest question for the advisor quorum** (not decided here). A new `backupKind` (working name `hyperv_checkpoint`) is needed. Layout options seen:

- (a) **Export-shaped paths.** Store objects under the same relative paths an export would have (`Virtual Machines/<checkpoint id>.vmcx`, `Virtual Hard Disks/<file>`), plus per-disk parent names. Restore downloads to a tree and runs today's import. Simple; mirrors what was verified.
- (b) **Disk graph + configuration blob.** Store disks by content hash with a chain graph (child → parent hash), configuration files as a separate set. Restore materialises the tree. Allows de-duplicating shared parents and, later, incremental (RCT) parents across snapshots.
- (c) **(a) now, with the chain and content hashes recorded**, so a later move to (b) is a manifest migration, not a format break.

My position: (c). It keeps W06 to today's import while keeping the hashes (b) needs. The independent `codex exec` opinion at `xhigh` is for the quorum step and is not part of this result.

## Appendix

Host names, domain names, addresses and account names are replaced by descriptions. Times are the lab host's clock (UTC). "Nested" applies to every duration and rate.

### A.1 Setup

- Outer machine: the lab VM was checkpointed while Off, given 8 GB static memory and a 150 GB dynamic data disk; the outer machine's available memory was 11.36 GB before start and 4.5 to 8.4 GB while it ran; its data volume never went below 54.7 GB free.
- Guests were built inside the lab host from copies of two powered-off lab disks (a Windows Server member server and an Ubuntu cloud image). Access: PowerShell Direct with a lab-only local administrator added offline to the copied disk, and SSH with a key added through a cloud-init NoCloud seed disk (FAT, label `CIDATA`, new `instance-id`).
- Guest internet for the approved downloads: `New-NetNat` on the lab host's existing internal switch (a private /24), no external switch.
- Download checks:

```
downloaded https://github.com/microsoft/diskspd/releases/latest/download/DiskSpd.zip -> final https://release-assets.githubusercontent.com/... size=3606329 sha256=18609981E8B04B4F645F1FD182AD0541615FE71722DE36A9A933C54F747218A3
sig diskspd.exe: status=Valid signer=CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US   (2.3.0)
downloaded https://go.microsoft.com/fwlink/p/?linkid=2216019 -> final https://download.microsoft.com/download/.../SQL2025-SSEI-Expr.exe size=4606792 sha256=FA7E1FABC9A2E9C9CDAB0D1512BCB30D2949133147DB057AC530F510E5270680
sig SQL2025-SSEI-Expr.exe: status=Valid signer=CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US
SQLEXPR_x64_ENU.exe: sig=Valid signer=CN=Microsoft Corporation ... ver=17.0.1000.7 sha256=74AA90C11202A5524E769B9BC22531BAEF22D91E9B2D2E8C3CB99E89A65C5297
apt: fio 3.36-1ubuntu0.1, linux-cloud-tools-6.8.0-147-generic 6.8.0-147.147, linux-cloud-tools-common 6.8.0-151.151
```

- `hv-vss-daemon.service` stayed inactive after install (its unit binds to a udev device tagged at boot); after a reboot both daemons ran:

```
/usr/lib/linux-tools/6.8.0-147-generic/hv_kvp_daemon -n
/usr/lib/linux-tools/6.8.0-147-generic/hv_vss_daemon -n
hv_utils: VSS: userspace daemon ver. 129 connected
```

- Evaluation shutdown (WIN):

```
18:20:02 User32 id=1074: The process C:\Windows\system32\wlms\wlms.exe (<guest>) has initiated the shutdown of computer <guest> on behalf of user NT AUTHORITY\SYSTEM ...
slmgr /dli: Name: Windows(R), ServerStandardEval edition | TIMEBASED_EVAL channel | License Status: Notification | Notification Reason: 0xC004F009 (grace time expired).
Hyper-V Worker-Admin 18:20:09 id=18508: 'WIN' was shut down by the guest operating system.
```

### A.2 P1: reading the parent as SYSTEM (spike reader, JSON trimmed)

```
LNX T0 (after checkpoint at 17:16:52), unthrottled:
  user=<lab host>$ strictOpenShareReadOnly=ok bytes=5981077504 seconds=44.27 MBps=135.1
  sha256=93e62aa6d8aec988f4f054ed63ae9fde00dfc76f9806853881fe39d69e1742f7
  mtimeBefore=mtimeAfter=2026-12-04T17:16:48.7085179Z unchanged=true
LNX upload, 6.25 MB/s, 17:18:27 to 17:34:24: bytes=5981077504 seconds=956.97 MBps=6.25 sha256=93e62a... unchanged=true
WIN light T0 (checkpoint 17:53:33): strict=ok bytes=20338180096 seconds=93.7 MBps=217.0 sha256=a687594b48aa4129bd6716461261f100b1e7695c114f1f652598123713bc8d55 unchanged=true
WIN light upload 17:55:52 to 18:25:52: readErr="stopped at max-seconds (partial read)" bytes=11250171904 MBps=6.25 mtimeBefore=mtimeAfter=17:53:31.8452907Z
WIN medium T0 (checkpoint 18:31:40): strict=ok bytes=21244149760 seconds=103.0 MBps=206.3 sha256=95f0e3c539d1bf9f615607caf111857f21f642a72b23f5216d7ad5f95ef041f8 unchanged=true
WIN medium upload 18:33:39 to 19:03:39: partial by time limit, bytes=11250171904 MBps=6.25 mtimeBefore=mtimeAfter=18:31:38.7514641Z
WIN light T+30 (VM Off after the evaluation shutdown): bytes=20338180096 seconds=42.2 MBps=481.5 sha256=a687594b... unchanged=true
WIN heavy T0 (checkpoint 19:17:48): strict=ok bytes=21244149760 MBps=470.8 sha256=c36c639b3fe53465536f954148ced1b73ec7f073fdc71b3d842f73cc0e7333a5 unchanged=true
WIN heavy upload 19:18:46 to 19:48:47: partial by time limit, bytes=11250171904 MBps=6.25 mtimeBefore=mtimeAfter=19:17:46.9518429Z
```

("unchanged=false" in the raw JSON of a time-limited read only reflects that fewer bytes than the file size were read; size and time did not change.)

Live configuration files of the running WIN, same reader as SYSTEM:

```
<vm id>.vmcx size=69632    | net[Read]=being used by another process  net[ReadWrite]=ok | goOpen=ok read=69632/69632 unchanged=True
<vm id>.vmgs size=4194816  | net[Read]=being used by another process  net[ReadWrite]=ok | goOpen=ok read=4194816/4194816 unchanged=True
<vm id>.VMRS size=3221274624 | net[Read]=being used by another process net[ReadWrite]=ok | goOpen=ok read=3221274624/3221274624 unchanged=True
```

### A.3 P2: parent hashes

```
LNX   T+0    17:17:23  93e62aa6...42f7
LNX   T+26.6 17:43:01  93e62aa6...42f7
LNX   T+30.7 17:47:33  93e62aa6...42f7   (guest writing 2 MB/s random the whole time; mtime 17:16:48.7085179Z throughout)
WIN light  T+0 17:53:56 a687594b...8d55 ; T+30.2 18:23:44 a687594b...8d55  (guest shut down by the evaluation timer at 18:20:09)
WIN medium T+0 18:31:51 95f0e3c5...41f8 ; T+30.1 19:01:49 95f0e3c5...41f8  (diskspd 20.00 MB/s for the whole window)
WIN heavy  T+0 19:17:56 c36c639b...33a5 ; T+30.1 19:47:56 c36c639b...33a5  (4 GiB append at 100 MB/s, then 100 MB/s sequential rewrites, SQL updates)
```

### A.4 Q1

Checkpoint calls (`inner-cp.ps1`, below) and the checkpoint's setting data:

```
WIN  ProductionOnly idle:            Checkpoint-VM ok in 4.2s   IsSaved=False  Snapshots\<id>.VMRS 45092
WIN  ProductionOnly SQL+2 MB/s:      Checkpoint-VM ok in 6.9s   IsSaved=False  .VMRS 45092
WIN  ProductionOnly 20 MB/s:         Checkpoint-VM ok in 7.6s   IsSaved=False
WIN  ProductionOnly heavy (19:17:48): Checkpoint-VM ok in 6.7s
WIN  vmicvss stopped, Production (19:53:24): ok in 3.9s IsSaved=True .VMRS 749342720
WIN  vmicvss stopped, ProductionOnly: FAILED after 0s: Production checkpoints cannot be created for 'WIN'.
WIN  vmicvss stopped, Production:     ok in 4.9s  IsSaved=True   .VMRS 814788608
LNX  no daemon, Production:           ok in 4.8s / 3.0s  SnapshotType=Standard IsSaved=True .VMRS 578301952
LNX  no daemon, ProductionOnly:       FAILED after 0.1s: Production checkpoints cannot be created for 'LNX-IS'.
LNX  daemon stopped+disabled:         ProductionOnly FAILED; Production ok 2.8s IsSaved=True .VMRS 344752128
LNX  daemon running, ProductionOnly:  ok in 1.4s IsSaved=False .VMRS 53302
WIN-TPM ProductionOnly:               IsSaved=False .VMRS 82010
VMMS-Admin on refusal: id=18016 Error: Production checkpoints cannot be created for '<vm>'. / id=18012 Error: Checkpoint operation for '<vm>' failed.
VMMS-Admin on the silent fallback: nothing (only VmSwitch-Operational pause/resume of the NIC).
Get-VMSnapshot SnapshotType: "Standard" for every checkpoint above.
```

SQL Server in WIN at the 17:53:33 checkpoint:

```
17:53:31.350 MSSQL$SQLEXPRESS id=3197: I/O is frozen on database spikedb / msdb / model / master.
17:53:31.881 MSSQL$SQLEXPRESS id=3198: I/O was resumed on database spikedb / model / master / msdb.
ERRORLOG: Database 'spikedb' originally suspended for snapshot backup in session 87 successfully resumed in session 87.
17:53:31.912 id=18264 Database backed up. Database: spikedb ... pages dumped: 101101 ... TYPE=VIRTUAL_DEVICE
msdb.backupset: db=spikedb type=D is_snapshot=True copy_only=True start=17:53:31 finish=17:53:31
vssadmin list writers: SqlServerWriter State: [1] Stable Last error: No error
```

`DBCC CHECKDB` on the parent without copying it (`inner-q1-checkdb.ps1`, below: a writable differencing child of the parent, mounted on the lab host):

```
chkdsk (read-only): Windows has scanned the file system and found no problems.  exit=0
attach ok in 0.4s
errorlog: 2 transactions rolled forward in database 'spikedb_q1light' (5:0).
errorlog: 0 transactions rolled back in database 'spikedb_q1light' (5:0).
CHECKDB completed in 6s with 0 messages (NO_INFOMSGS: 0 = clean)
rows=400000 sum(n)=82950
```

Linux, daemon running (`ProductionOnly` at 18:02:20, fio 2 MB/s random 8 KiB):

```
18:02:19 hv_vss_daemon: Hyper-V VSS: VSS: op=CHECK HOT BACKUP
18:02:20 hv_vss_daemon: Hyper-V VSS: VSS: op=FREEZE: succeeded
18:02:20 hv_vss_daemon: Hyper-V VSS: VSS: op=THAW: succeeded
child of the parent hot-added to the guest as /dev/sdc:
dumpe2fs: Filesystem state: clean; features: has_journal ... (no needs_recovery); Last write time: 18:02:20
fsck.ext4 -n -f: Inodes that were part of a corrupted orphan linked list found ... Inode 263920 was part of the orphaned inode list. IGNORED. ... Block bitmap differences ... exit=4
mount -o rw: EXT4-fs (sdc1): 2 orphan inodes deleted; recovery complete
fsck.ext4 -n -f after the mount: ... 87950/1966080 files ... exit=0
```

WIN, `vmicvss` stopped, `Production` (19:53:24, standard, `IsSaved=True`, `.VMRS` 749342720), same check:

```
chkdsk (read-only): Windows has scanned the file system and found no problems.
Recovery of database 'spikedb_q1crash' (5) is 1% complete (approximately 502 seconds remain). Phase 2 of 3.
738 transactions rolled forward in database 'spikedb_q1crash' (5:0).
0 transactions rolled back in database 'spikedb_q1crash' (5:0).
Recovery completed for database spikedb_q1crash (database ID 5) in 10 second(s) (analysis 6811 ms, redo 2087 ms, undo 22 ms ...)
CHECKDB completed in 3.6s with 0 messages (NO_INFOMSGS: 0 = clean)
```

Linux, daemon stopped (`Production` → standard): `features: ... needs_recovery ...`, `fsck -n`: "skipping journal recovery because doing a read-only filesystem check".

Today's export for comparison (running WIN, `Export-VM -Path`): 30.1 s; `WIN\Virtual Machines\<id>.vmcx 40994`, `.vmgs 4194816`, `.VMRS 646197248`, `WIN\Virtual Hard Disks\WIN.vhdx 10305404928`, empty `WIN\Snapshots\`. Imported with today's script shape: `Compare-VM incompatibilities=0`, `Import-VM took 57.4s`, `state=Saved`.

### A.5 Q2

```
capture (LNX, ProductionOnly): checkpoint disks from Get-VMSnapshot | Get-VMHardDiskDrive:
  SCSI0:0 ...\LNX-IS\LNX-IS.vhdx   SCSI0:1 ...\LNX-IS\seed.vhdx
  cp-config: <cp id>.vmcx 53601, <cp id>.vmgs 4194816, <cp id>.VMRS 53302
path A (checkpoint configuration tree), Compare-VM ... -Copy -GenerateNewId -VhdSourcePath <tree>\Virtual Hard Disks:
  Compare-VM: OperationType=ImportVirtualMachine incompatibilities=0
  Import-VM path took 32.6s
  restored state=Off gen=2 ver=10.0 memStartup=1073741824 cpu=2 checkpointType=ProductionOnly autoCp=False
  nic switch='<internal switch>' mac=00155D0D1301 dynMac=False
  secureBoot=On template=MicrosoftUEFICertificateAuthority
  integration services: Heartbeat,Key-Value Pair Exchange,Shutdown,Time Synchronization,VSS
  Start-VM ok; heartbeat=OkApplicationsUnknown
path A without -VhdSourcePath, original parent renamed away: incompatibilities=0 (disk resolved from the tree)
path A2 (live configuration tree):
  Compare-VM threw: Import failed. Import task failed to copy file from '<tree>\Virtual Machines\<vm id>.VMRS' to '...\Planned Virtual Machines\<new id>.VMRS': The system cannot find the file specified. (0x80070002).
path B (New-VM, Secure Boot On, MicrosoftWindows template, Linux disk): after 150s: state=Running heartbeat=NoContact
  same VM with -SecureBootTemplate MicrosoftUEFICertificateAuthority: after 5s heartbeat=OkApplicationsUnknown
WIN-TPM path A: incompatibilities=0, Import-VM 5.8s, tpm=True keyProtector=5183 bytes, boots
  guest before: TpmPresent=True TpmReady=True ... EK public key hash (sha256)=8a4c92fa64af6cb9e87c5ed39dbe86ae07f2e3a9b0c8f1a990869a1c8c555792
  restored:     TpmPresent=True TpmReady=True ... EK public key hash (sha256)=8a4c92fa64af6cb9e87c5ed39dbe86ae07f2e3a9b0c8f1a990869a1c8c555792
  restored disk type=Differencing parent=D:\spike\base\win-base.vhdx   (the original base path)
```

Test shortcut, so the WIN-TPM result covers configuration and vTPM, not disk contents: its disk was hard-linked rather than copied, so the checkpoint merge updated it before the restore.

### A.6 Q3

```
Checkpoint location test: Set-VM -SnapshotFileLocation C:\spike-snap; Checkpoint-VM:
  drive 0: D:\spike\vms\WIN\WIN_<guid>.avhdx [Differencing] <- D:\spike\vms\WIN\WIN.vhdx [Dynamic]
  C:\spike-snap\Snapshots\<cp id>.vmcx 54809 / .vmgs 4194816 / .VMRS 45092
Get-VHD <avhdx>: VhdType Differencing, BlockSize 2097152; parent BlockSize 16777216
```

AVHDX size (GiB) by minutes after the checkpoint, from the 30-second samplers:

```
LNX light : T+0.5 1.79 | T+1.5 3.07 | T+8.7 3.10 | ... | T+31.1 3.10 | merged at T+31.3
WIN light : T+0.8 3.97 | T+1.8 4.44 | T+2.8 4.72 | T+3.8 5.00 | T+4.8 5.29 | T+5.8 5.57 | T+6.8 5.82 | T+7.8 6.07 | T+8.9 6.16 | T+9.9 to T+26.0 6.19 | T+27.0 6.51 (shutdown) | merged at T+33
WIN medium: T+2.0 3.16 | T+4.1 3.25 | T+8.1 3.35 | T+10.1 3.41 | T+14.2 3.44 | T+24.2 3.47 | T+30.3 3.47 | T+32.3 3.72 | merged at T+33
WIN heavy : T+0.3 0.19 | T+1.4 0.29 | T+3.4 0.32 | append starts T+4.75 | T+4.9 1.16 | T+5.4 4.72 | T+5.9 5.32 | T+6.4 5.54 | T+7.9 5.94 | T+9.9 6.47 | T+11.9 7.10 | T+13.9 to T+28.1 7.38 | T+30.1 7.41 | T+32.1 7.66 | merged at T+32.6
```

Lowest free space on the lab host's D: seen by the samplers during the runs: 88.0 GiB (WIN light/medium sampler, 18:34).

Merges (`inner-cp.ps1 -Action remove`):

```
LNX light : avhdx 3330277376 B; Remove-VMSnapshot returned in 0.1s; merge complete in 10.8s (VMMS 19070 17:48:12 -> 19080 17:48:18)
WIN light : avhdx 6987710464 B; merge complete in 16.1s (VM Off)
WIN medium: avhdx 3997171712 B; merge complete in 15.7s (VM running)
WIN heavy : avhdx 8225030144 B; merge complete in 31.8s (VM running)
```

Guest latency around merges:

```
LNX light, loadgen 10-s windows (MBps, p50, p99, max ms), baseline examples:
  17:21:28 1.83 3.79 19.23 70.9 | 17:24:28 2.03 3.66 9.37 109.46 | 17:47:18 1.84 3.78 9.71 172.93 | 17:47:38 1.90 3.81 12.36 61.99
  around the merge:
  17:47:58 2.19 3.52 7.6 12.26 | 17:48:08 2.04 3.65 9.9 37.41 | 17:48:18 1.10 3.69 48.82 345.96   (merge 17:48:12 to 17:48:18)
WIN medium, diskspd QD1 8 KiB random write probe, 45 s (total MB/s; p50 / p90 / p99 / max ms):
  before checkpoint 18:30:39: 26.72 MB/s; 0.235 / 0.347 / 1.003 / 46.725
  before merge      19:03:44: 17.92 MB/s; 0.326 / 0.581 / 1.359 / 172.447
  during merge      19:04:37: 20.70 MB/s; 0.222 / 0.293 / 0.880 / 5017.977
WIN heavy, same probe:
  before merge      19:49:24: 13.12 MB/s; 0.280 / 0.469 / 15.809 / 97.023
  during merge      19:50:17:  5.76 MB/s; 0.236 / 1.019 / 31.056 / 1031.145
WIN medium load, whole 2,700 s (diskspd -b64K -r -g20971): 56621727744 bytes, 20.00 MB/s; p50 0.628, p99 15.017, max 806.115 ms
```

Run notes (verified, from the guest logs): the SQL update loop ran in the light run only (34,082 transactions by 18:19:12, no transaction over 1 s); in the medium run and the first minutes of the heavy run it never connected, because SQL Express started about 1.5 minutes after boot and the loop did not reconnect (fixed for the heavy run at 19:22:33). The first heavy append attempt wrote nothing: PowerShell 5.1 rejected the `FileStream` constructor call as ambiguous and the loop kept logging; the restarted append (explicit casts, fail-fast) wrote 4 GiB from 19:22:33 to about 19:23:14.

### A.7 Q4

```
user checkpoints: user-A (Standard) -> user-B (Standard) -> breeze-backup-q41 (ProductionOnly)
  chain read from the live drive right after Checkpoint-VM returned (before the switch):
    upload set (read-only parents of the current AVHDX): LNX-IS_C98D...avhdx LNX-IS.vhdx
  the actual parents once the checkpoint was visible: LNX-IS_B083...avhdx <- LNX-IS_C98D...avhdx <- LNX-IS.vhdx
  chain: LNX-IS_A7BB...avhdx [1,092MB] <- LNX-IS_B083...avhdx [1,111MB] <- LNX-IS_C98D...avhdx [1,035MB] <- LNX-IS.vhdx [7,336MB]
  Get-VHD DiskIdentifier: 9CFD883F-B7D5-854B-9F1A-99C18123C2E0 for all four files
  exact-name matches: 1; after delete, snapshots: user-A(parent=), user-B(parent=user-A)
  after delete, chain: LNX-IS_B083...avhdx <- LNX-IS_C98D...avhdx <- LNX-IS.vhdx
race re-test (ProductionOnly, three rounds):
  Checkpoint-VM returned after 1196ms; listed immediately=0; disk switched immediately=False; both visible after +3600ms
  Checkpoint-VM returned after 1003ms; listed immediately=1; disk switched immediately=False; both visible after +3600ms
  Checkpoint-VM returned after 1054ms; listed immediately=1; disk switched immediately=False; both visible after +3600ms
pass-through (raw disk offline on the lab host, Add-VMHardDiskDrive -DiskNumber):
  ProductionOnly / Production / Standard: REFUSED: ... Cannot take checkpoint for 'LNX-IS' because one or more pass-through disks are attached.
shared VHDX and VHD Set on the lab host's NTFS D: (Add-VMHardDiskDrive -SupportPersistentReservations):
  error: Failed to add device 'Virtual Hard Disk'. The storage where the virtual hard disk is located does not support virtual hard disk sharing.
```

### A.8 Throwaway scripts

The scripts lived in a gitignored working folder and are not in the repo. The reader skeleton and the checkpoint scripts are shown below; the rest are described precisely enough to re-derive.

The spike reader (Go; built with `GOOS=windows`):

```go
// Opens a file the way the backup helper does (Go os.Open), reads it to the end while hashing,
// optionally rate limited, and reports whether size and last-write time stayed unchanged.
// Also probes a strict share-mode open (FILE_SHARE_READ only).
func main() {
	path := flag.String("path", "", "file to read")
	rate := flag.Int64("rate", 0, "bytes per second, 0 = unlimited")
	out := flag.String("out", "", "write JSON result here too")
	maxSec := flag.Int("max-seconds", 0, "stop reading after this many seconds (0 = read to EOF)")
	flag.Parse()
	r := result{Path: *path, GoVersion: runtime.Version(), User: os.Getenv("USERNAME")}
	r.StrictOpen = strictOpen(*path) // syscall.CreateFile(GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING)
	if st, err := os.Stat(*path); err == nil { r.SizeBefore, r.MtimeBefore = st.Size(), st.ModTime().UTC().Format(time.RFC3339Nano) }
	f, err := os.Open(*path)
	// ... read 1 MiB at a time into sha256, sleep to hold *rate, stop at *maxSec ...
	if st, err := os.Stat(*path); err == nil { r.SizeAfter, r.MtimeAfter = st.Size(), st.ModTime().UTC().Format(time.RFC3339Nano) }
	r.Unchanged = r.OpenErr == "" && r.ReadErr == "" && r.SizeBefore == r.SizeAfter && r.MtimeBefore == r.MtimeAfter && r.Bytes == r.SizeBefore
}
```

Checkpoint create and timed merge (`inner-cp.ps1`, run on the lab host):

```powershell
param([string]$Vm, [string]$Action, [string]$Name = 'breeze-spike', [string]$Type = '')
if ($Action -eq 'create') {
  if ($Type) { Set-VM -Name $Vm -CheckpointType $Type }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { Checkpoint-VM -Name $Vm -SnapshotName $Name; "Checkpoint-VM ok in $([math]::Round($sw.Elapsed.TotalSeconds,1))s" }
  catch { "Checkpoint-VM FAILED after $([math]::Round($sw.Elapsed.TotalSeconds,1))s: " + $_.Exception.Message }
  # then: Get-VMSnapshot, the disk chain via Get-VHD .ParentPath, VMMS-Admin and Worker-Admin events
} elseif ($Action -eq 'remove') {
  $cps = @(Get-VMSnapshot -VMName $Vm | Where-Object { $_.Name -eq $Name })   # exact name, as buildCheckpointScript
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $cps[0] | Remove-VMSnapshot
  do { Start-Sleep -Milliseconds 500; $paths = @(Get-VMHardDiskDrive -VMName $Vm | ForEach-Object Path); $st = (Get-VM -Name $Vm).Status }
  while (($paths | Where-Object { $_ -like '*.avhdx' }) -or $st -like '*erg*')
  "merge complete in $([math]::Round($sw.Elapsed.TotalSeconds,1))s"
}
```

Checkpoint type actually taken (`inner-snapinfo.ps1`):

```powershell
$sd = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_VirtualSystemSettingData -Filter ("InstanceID='Microsoft:" + $s.Id.ToString().ToUpper() + "'")
$sd | Select-Object VirtualSystemType, UserSnapshotType, ConfigurationDataRoot, ConfigurationFile, IsSaved
```

Sampler (`inner-sampler.ps1`, every 30 s): each attached disk's file size, the AVHDX total, free space on D: and C:, checkpoint count, VM status.

Database check without copying the parent (`inner-q1-checkdb.ps1`): `New-VHD -Differencing -ParentPath <parent>`; `Mount-VHD`; `chkdsk <vol>` (no `/f`); grant the SQL Server service account access; `CREATE DATABASE ... FOR ATTACH`; `xp_readerrorlog` for the recovery lines; `DBCC CHECKDB WITH ALL_ERRORMSGS, NO_INFOMSGS`; detach; dismount; delete the child.

Restore path A (`inner-q2-restore.ps1 -Mode cpcfg`): make `<tree>\Virtual Machines` (copy of the checkpoint's `.vmcx/.vmgs/.VMRS`) and `<tree>\Virtual Hard Disks` (the downloaded parents); `Compare-VM -Path <vmcx> -Copy -GenerateNewId -VirtualMachinePath <dest> -SnapshotFilePath <dest> -SmartPagingFilePath <dest> -VhdDestinationPath <dest>\Virtual Hard Disks -VhdSourcePath <tree>\Virtual Hard Disks`; re-point any disk reported as incompatibility 40010; `Import-VM -CompatibilityReport`; `Rename-VM`; `Start-VM`; wait for heartbeat.

Write loads: diskspd `-b8K -r -w100 -t1 -o1 -g2097` (light), `-b64K -r -w100 -t1 -o2 -g20971` (medium), `-b1M -s -w100 -t1 -o2 -g104857` after a 4 GiB rate-limited append (heavy), all with `-Sh -L -Zr` on a 3 GiB file filled before the checkpoint; a QD1 8 KiB probe `-b8K -r -w100 -t1 -o1 -d45 -Sh -L -Zr` on a separate 256 MiB file; a T-SQL loop updating 50 random 2 KiB rows per transaction every 40 ms; on Linux an `O_DIRECT|O_DSYNC` Python writer (random 8 KiB at 2 MB/s, 10-s latency windows) and `fio --rw=randwrite --bs=8k --direct=1 --rate=2m`.
