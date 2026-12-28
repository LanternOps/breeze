---
title: Hyper-V backup staging W04, checkpoint-based backup spike (spec Part 4)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
wave: W04
kind: spike brief (not a TDD plan; nothing ships)
status: drafted
---

# Hyper-V Backup Staging W04: Checkpoint-Based Backup Spike

**Goal:** Answer the spec's four open questions about backing up a Hyper-V VM with no full local copy (checkpoint, upload the read-only parent disks from where they sit, upload the configuration, delete the checkpoint), by measurement on the lab Hyper-V host, and recommend go or no-go for a W05+ build.

**Spec:** `docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md`, Part 4.

**Output:** one written result, `docs/superpowers/specs/backup/<date>-hyperv-checkpoint-backup-spike-result.md`, in the shape at the end of this brief. No product code merges from this wave. Throwaway scripts live in the result's appendix or under `internal/` (gitignored), never in `agent/`.

**Timebox:** 3 working days of lab time. If a question is still open at the end, record what was measured, label the answer **not established**, and say what would settle it.

## Rules for the result

- Label every claim **verified** (seen on the lab host, with the command and output), **inferred** (reasoned from what was seen or from documentation, with the source), or **not checked**.
- Record the host OS build, Hyper-V configuration version of each VM, guest OS builds, integration services versions and disk types. No hostnames, IPs, tailnet names or credentials (public repo).
- Raw output goes in the appendix; the body states what it means.

## Lab setup

- Hyper-V host: Windows Server 2022 or 2025, two fixed volumes (C: system, D: data), PowerShell 5.1, the Hyper-V module.
- Guests, all Generation 2 on dynamic VHDX on D: unless stated:
  - **WIN-SQL**: Windows Server with SQL Server Express and a test database under write load, integration services current.
  - **WIN-TPM**: Windows with vTPM enabled (key protector), to see what a moved configuration needs.
  - **LNX-IS**: Ubuntu LTS with `linux-cloud-tools` (the `hv_vss_daemon`/fsfreeze service) running.
  - **LNX-NOIS**: the same image with the VSS daemon stopped and disabled.
- Tools on the host: `diskspd` (write load), a throttled copy (`robocopy /IPG` or a Go reader with a rate limit) to simulate a slow upload, `Get-VHD`, `Get-VMSnapshot`, `Get-CimInstance root\virtualization\v2`.
- The W01 helper build, so its guard can watch the checkpoint's volume in Q3.

## Preconditions (measure first; a "no" here stops the spike early)

- **P1. Can the helper read a parent disk while the VM runs?** After `Checkpoint-VM`, open the now-parent VHDX for read from a process running as SYSTEM (`psexec -s`, or the helper) while the VM writes. Record the sharing mode errors, if any. Measure: open succeeds yes/no; read throughput; whether the file's size and last-write time stay unchanged across the read (the upload's "did not change during the read" check depends on it).
- **P2. Is the parent really immutable until the checkpoint is deleted?** Hash the parent before and after 30 minutes of guest writes. Measure: hashes equal yes/no.

## Q1. Consistency: what does a production checkpoint give?

**Question (spec):** Does a production checkpoint give application-consistent parent disks on Windows guests, and what do Linux guests get?

**Experiments:**
1. `Set-VM -CheckpointType ProductionOnly` on WIN-SQL; `Checkpoint-VM` under write load. Inside the guest, read the Application log for VSS and SQL Server freeze/thaw events (`I/O is frozen on database`, `I/O was resumed`), and `vssadmin list writers` afterwards.
2. Attach a **copy** of the parent VHDX read-only to a scratch VM, attach the database files, run `DBCC CHECKDB`. Mount the volume and run `chkdsk /scan` (read-only).
3. Repeat 1 and 2 with `-CheckpointType Production` (fallback allowed) and with the guest's VSS service stopped, to see whether Hyper-V silently falls back to a standard checkpoint and how that is detectable from the host (`Get-VMSnapshot` `SnapshotType`, event log `Microsoft-Windows-Hyper-V-VMMS-Admin`).
4. LNX-IS: `ProductionOnly` checkpoint under `fio` write load; in the guest, journal for the fsfreeze; mount a copy of the parent and run `fsck -n`. LNX-NOIS: same, record whether `ProductionOnly` fails and what `Production` falls back to.
5. WIN-TPM: confirm production checkpoints work with vTPM.

**Measure:** per guest, checkpoint type actually taken, freeze evidence (yes/no, log lines), CHECKDB/fsck result, time the checkpoint took, how a fallback is detected from the host.

## Q2. Restore: what does a restore need?

**Question (spec):** Restore today requires an `Export-VM`-shaped tree and runs `Import-VM -Copy`. Disks uploaded from their original paths need either a synthesised export tree or a restore that registers the configuration and re-points the disks.

**Experiments:**
1. **Synthesised export tree.** Export WIN-SQL once normally and record its exact tree (`Virtual Machines\<GUID>.vmcx/.vmgs/.vmrs`, `Virtual Hard Disks\…`, `Snapshots\…`). Then build a tree by hand from a checkpointed VM: the live configuration files (`.vmcx`, `.vmgs`; which ones are readable while the VM runs?) plus the parent VHDXs, laid out like the export. Run `Compare-VM -Path <vmcx> -Copy -GenerateNewId -VhdDestinationPath … -VirtualMachinePath …` and record every `Incompatibilities` entry; then `Import-VM` it. Boot it.
2. **Register and re-point.** Instead of a tree, `Import-VM -Path <vmcx> -Copy -GenerateNewId` with `Compare-VM` fixing the disk paths to downloaded VHDXs; and the alternative of `New-VM` plus attached disks (the existing restore-as-VM path in `agent/internal/backup/hyperv/vmcreate*.go`). Record which VM settings each path loses (NICs and switch bindings, secure boot template, vTPM, memory, processors, checkpoints).
3. **Configuration while running.** Can `.vmcx`/`.vmgs` be read while the VM runs, or only from the checkpoint's copy (`Snapshots\<GUID>.vmcx`)? Is the checkpoint's own configuration the right one to back up?
4. **vTPM.** WIN-TPM restored on the same host and on a second host (if one exists): does it boot, and what does a move need (key protector, guardian)?
5. **Old snapshots.** Confirm `hyperv_export` snapshots still restore through today's path regardless of the choice (compatibility rule: they stay restorable forever).

**Measure:** per path: success yes/no, settings lost, steps the agent would need, time, disk space needed at restore.

## Q3. Checkpoint growth: how large, and on which volume?

**Question (spec):** How large does the checkpoint's differencing disk grow on a busy VM during a multi-hour upload, and on which volume?

**Experiments:**
1. Record where Hyper-V creates the AVHDX (`Get-VMHardDiskDrive` path after `Checkpoint-VM`; does it follow the parent's folder or `SnapshotFileLocation`?). Move `SnapshotFileLocation` to C: and repeat.
2. WIN-SQL with `diskspd` at three write profiles (light: 2 MB/s random 8K; medium: 20 MB/s; heavy: 100 MB/s sequential), checkpoint, then simulate a 4-hour upload of the parents at 50 Mbit/s. Sample the AVHDX size every minute (`Get-VHD -Path … | Select FileSize`) and the volume's free space.
3. Run W01's guard (or the same sampling) against the AVHDX's volume and record whether its floor would have tripped.
4. Delete the checkpoint (`Remove-VMSnapshot`): measure merge time, guest I/O latency during the merge (`diskspd` latency output), and space released.
5. Same for LNX-IS with `fio`.

**Measure:** growth curve per profile (GiB per hour), the AVHDX volume, peak extra space, merge duration and guest latency impact; whether a 2× or 3× growth bound is a usable preflight rule.

## Q4. Existing checkpoints, pass-through, shared and replicated disks

**Question (spec):** Behaviour with existing checkpoints, pass-through disks, shared disks and replicated VMs.

**Experiments:**
1. **Existing user checkpoints:** a VM with two user checkpoints (a chain); take the backup checkpoint; list the parent chain the upload would need; delete only the backup checkpoint by exact name and confirm the user chain is untouched (`buildCheckpointScript` already deletes by exact name). Restore: does the uploaded chain restore the current state only, and does it need every ancestor?
2. **Pass-through disk:** attach a physical disk (`Add-VMHardDiskDrive -DiskNumber`); record whether a production checkpoint is refused and the error text.
3. **Shared VHDX and VHD Set (`.vhds`):** record whether a checkpoint is allowed for each, and what the parents look like.
4. **Hyper-V Replica:** on a replicated primary, take the backup checkpoint during replication; record replication health. On the replica VM, record whether checkpoints are allowed.
5. **Shared parent (gold image):** two VMs whose differencing disks share one parent; record how the upload would avoid storing it twice.

**Measure:** per case: allowed yes/no, error text, side effects on the user's checkpoints or replication, what the agent must refuse up front.

## Shape of the written result

```markdown
---
title: Hyper-V checkpoint-based backup, spike result
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
date: <date>
recommendation: go | go with conditions | no-go
---

# Hyper-V Checkpoint-Based Backup: Spike Result

## Summary
Five lines: the recommendation and the three facts that decide it.

## Environment
Host build, Hyper-V version, guests, disk types (no hostnames or IPs).

## Preconditions (P1, P2)
| Check | Result | Label | Evidence (appendix ref) |

## Q1 Consistency
Answer (verified/inferred/not established). Table per guest: checkpoint type taken, freeze evidence, CHECKDB/fsck, fallback detection.
Implication for the design.

## Q2 Restore
Answer. Table per restore path: works, settings lost, agent steps, space needed.
Recommended restore path and why. Effect on the manifest (input to the advisor quorum).

## Q3 Checkpoint growth
Answer. Growth table per write profile, AVHDX volume, merge time, guest latency.
Proposed preflight and guard rule for the checkpoint's volume.

## Q4 Edge cases
Table per case: allowed, error, side effects, required refusal.

## Recommendation
go / go with conditions / no-go, the conditions, and the open risks.
Proposed W05+ wave outline (one line per wave) if go.
Manifest question for the advisor quorum: the new `backupKind` and layout options seen.

## Appendix
Commands and raw output per experiment.
```

## Done when

- The result file exists with every question answered or explicitly **not established**, each claim labelled, and a recommendation.
- The manifest decision is written up as a question for the advisor quorum (own position plus an independent `codex exec` opinion at `xhigh`), not decided in the result.
- W05+ is planned only after that.

## Decisions made in this brief

1. **Two preconditions (P1 readable parent while running, P2 immutable parent) come before the four questions**, because a "no" on either makes the direction unworkable regardless of Q1 to Q4.
2. **The result lives under `docs/superpowers/specs/backup/`**, next to the spec it feeds, with a frontmatter `recommendation` field.
3. **3-day timebox**, with "not established" as an allowed answer.
4. **Guests and write profiles are fixed here** (WIN-SQL, WIN-TPM, LNX-IS, LNX-NOIS; 2, 20 and 100 MB/s; a 4-hour upload at 50 Mbit/s) so results are comparable across reruns.
5. **vTPM restore is part of Q2**, since `.vmgs` handling is the most likely blocker for a synthesised configuration.
