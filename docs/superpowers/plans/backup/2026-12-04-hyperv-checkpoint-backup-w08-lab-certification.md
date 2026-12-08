---
title: Hyper-V checkpoint backup W08, lab certification on non-nested hardware
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W08
wave_issue: LanternOps/breeze#13231
depends_on: W06, W07a, W07b merged; owner provides the hardware below
status: approved, revised after review (2026-12-04); owner and hardware gate
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W08: Lab Certification Plan

> **For agentic workers:** this wave ships no product code. It produces a written certification result, flag guidance, and follow-up issues. Use superpowers:executing-plans; record every claim as verified / inferred / not checked (evidence-discipline).

**Goal:** settle what the nested spike could not: merge cost and guest stalls on real storage, the preflight's assumed upload rate, cross-host vTPM restore, Hyper-V Replica, and shared VHDX / VHD Sets; then recommend whether the flag goes to `on` and which refusals can be lifted (each lift is its own later wave).

**Architecture:** the W05b/W06 lab tests (`TestLabHypervCheckpointBackup`, `TestLabHypervCheckpointRestore`, tags `lab && windows`) and the assurance cells H1 to H4 drive real runs; the spike's sampler and probe scripts (spike appendix A.8) measure. Results go into `docs/superpowers/specs/backup/<date>-hyperv-checkpoint-certification-result.md` in the spike result's format.

**Spec:** spike "Open risks" and the overview's "Not established" list.

## Owner and hardware gate

The lab today is one nested host. W08 cannot start until the owner provides, and says which legs to run:

| Leg | Needs | Settles |
|---|---|---|
| R1 | One physical Hyper-V host (Windows Server 2022 or 2025), SSD or NVMe data volume, a Windows guest with SQL Server and a Linux guest | merge time and stalls, assumed upload rate, guard trip on a real volume |
| R2 | A second physical (or nested-capable) Hyper-V host | cross-host vTPM restore; Hyper-V Replica (Primary and Replica) |
| R3 | A two-node failover cluster with a Cluster Shared Volume (or a Scale-Out File Server share) | shared VHDX and VHD Set behaviour |

**Recommend:** R1 before the flag goes beyond our own tenant's canary; R2 and R3 only when a customer needs vTPM moves, Replica or guest clusters (they stay refused meanwhile).

## Global Constraints

- No host names, IPs, account names or tenant names in the repo or the PR.
- Every number labelled nested or not; every claim verified / inferred / not checked.
- Nothing in this wave changes refusals or defaults; each change it recommends is filed as an issue with the evidence.

---

### Task 1 (R1): Merge cost, guest stalls and growth on real storage

- [ ] Repeat the spike's Q3 runs (light, medium, heavy write loads) with the W05b engine doing the real upload to a real destination; sample AVHDX size, free space and guest latency every 30 s (spike A.8 sampler and diskspd QD1 probe).
- [ ] Add a long run: a VM of at least 200 GiB with a 2-hour upload.
- [ ] Record merge time per GiB and the worst guest write stall during the merge.
- [ ] Output: a table in the result doc; a recommendation for `hypervCheckpointMergeWait` (W05b: 30 min) and for whether to warn customers about merge stalls.

### Task 2 (R1): Preflight rate and guard

- [ ] Measure real upload throughput to S3 and to a brokered destination from this host; compare with `hypervCheckpointAssumedUploadRate` (6.25 MB/s); recommend a new constant or a measured-rate design.
- [ ] Guard trip: start a heavy-write checkpoint backup with enough free space to **pass the preflight** (headroom 10 GiB/10%, or 20 GiB/15% on the system volume, plus the growth estimate; `exec_hyperv_preflight.go:35-38`). Once the upload is under way, consume space on the VM's disk volume (`fsutil file createnew`) until it is below the guard floor (5 GiB/5%). Confirm the guard trips and the job's message matches what cleanup achieved. Then **release** the fill file and confirm the merge completes, the journal entry is removed, and free space returns to its starting level.
- [ ] Cleanup failure: repeat, but keep the fill file until the delete or merge has visibly failed or stalled; confirm the job says so, the journal keeps the entry, the helper retries in-process, and after releasing the fill file (or restarting the helper) recovery finishes.

### Task 3 (R2): Cross-host vTPM restore

- [ ] Back up a vTPM VM (local key protector) on host A; restore on host B (a) without the guardian, (b) after importing host A's `UntrustedGuardian` certificate with its private key on B. Record whether it imports, starts, and keeps the TPM's endorsement key.
- [ ] Output: whether W07a's warning text is right, and whether a guardian export step belongs in the product (issue if so).

### Task 4 (R2): Hyper-V Replica

- [ ] Configure Replica between A and B. On the Primary: does a `ProductionOnly` checkpoint succeed, does it disturb replication, does the deletion merge cleanly? On the Replica VM: is a checkpoint allowed at all? Record errors verbatim.
- [ ] Output: lift or keep the Primary and Replica refusals (W05b Task 3), with evidence.

### Task 5 (R3): Shared VHDX and VHD Sets

- [ ] On the cluster: a guest cluster with a shared VHDX, and one with a VHD Set (`.vhds`). Record whether a `ProductionOnly` checkpoint of one node is allowed, what it contains, and whether VM-group checkpoints are needed.
- [ ] Output: lift or keep the refusals; if VHD Sets are workable, a sketch of what a later wave would need (likely VM groups and a different manifest shape; do not design it here).

### Task 6: Result, flag guidance, issues

- [ ] Write `docs/superpowers/specs/backup/<date>-hyperv-checkpoint-certification-result.md` (spike format: summary with the recommendation first, environment, per-leg results, appendix with commands and trimmed output).
- [ ] Update the overview's "Not established" list and the spec's "Decisions after the spike" section with what is now established.
- [ ] File one issue per recommended change (flag to `on`, a lifted refusal, a constant), each citing the result doc.
- [ ] Open a docs PR `docs(backup): Hyper-V checkpoint certification result (#13125)`.

## Execution split and parallelism

Owner-run or owner-supervised on the provided hardware. Legs R1, R2, R3 are independent and can run on different days; Task 6 last. Model: Opus for the analysis and write-up.

## Decisions made in this plan

1. **No product change in this wave** (including no change to the guard's preflight and floor values unless Task 2 recommends one as an issue); every change it motivates is a separate issue and wave.
2. **R1 gates the flag beyond the canary;** R2 and R3 gate only their own refusals.
