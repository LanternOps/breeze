---
title: Hyper-V backup staging, plan index (waves W01 to W05+)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
status: approved
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Backup Staging: Plan Index

**Goal:** a Hyper-V backup never fills a drive. It refuses or aborts first with a message that names the volume, the space needed and the fix; with no configuration it stages on a sensible volume; an MSP can set the location from the console; and, after a spike, a backup may need no full local copy at all.

**Spec:** [`docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md`](../../specs/backup/2026-12-03-hyperv-backup-staging-design.md). Each wave plan argues from it; read both.

## Waves

| Wave | Spec part | Scope (one line) | Surface | Plan |
|---|---|---|---|---|
| W01 | Part 1 | Stricter preflight (10 GiB/10%, 20 GiB/15% on the system volume), nearest-existing-ancestor probing, exact-name estimate, live guard every 10 s with a 5 GiB/5% floor, cancellable Export-VM, VM restart after abort, `staging_volume_low` end to end, guard during restore downloads, `backup_stop` for Hyper-V, docs correction | agent, shared classifier, web locales, docs | [`2026-12-03-hyperv-backup-staging-w01-free-space-guard.md`](2026-12-03-hyperv-backup-staging-w01-free-space-guard.md) |
| W02 | Part 2 | Default staging location per VM (VM's disk volume, then the non-system volume with most free, then the system volume), private `Breeze\backup-staging` directories, cross-volume orphan sweep, result records where staging went | agent, docs | [`2026-12-03-hyperv-backup-staging-w02-default-location.md`](2026-12-03-hyperv-backup-staging-w02-default-location.md) |
| W03 | Part 3 | "Staging location" on the backup policy: shared schema, persistence, resolver and every Hyper-V payload builder, old-helper gate (write protocol 2), agent precedence, web field in 8 locales, docs. No migration | shared, API, web, agent, docs | [`2026-12-03-hyperv-backup-staging-w03-console-setting.md`](2026-12-03-hyperv-backup-staging-w03-console-setting.md) |
| W04 | Part 4 | Spike on the lab Hyper-V host: the four open questions, measured; written result and go/no-go | none shipped | [`2026-12-03-hyperv-backup-staging-w04-spike.md`](2026-12-03-hyperv-backup-staging-w04-spike.md) |
| W05+ | Part 4 | Checkpoint-based backup with no full local copy, new `backupKind` `hyperv_checkpoint` (W05a #13226, W05b #13227, W06 #13228, W07a #13229, W07b #13230, W08 #13231) | shared, API, web, agent | [`2026-12-04-hyperv-checkpoint-backup-overview.md`](2026-12-04-hyperv-checkpoint-backup-overview.md) (approved; revised after review) |

## Dependency order

- **W01 → W02 → W03**, strictly. W02 reuses W01's `evaluateHypervSpace`, `hypervVolumeVerdict`, `ExportEstimate.VHDPaths` and `volinfo` package. W03 extends W02's `resolveHypervStaging` with the policy source and changes W01's remedy text.
- **W04** can start any time (it ships nothing), but its lab legs reuse W01's guard to watch the checkpoint volume, so run it after W01 merges if the guard is part of an experiment.
- **W05+** waits for the W04 result and an advisor-quorum decision on the manifest.

## Release notes

- W01 is a behaviour change: a Hyper-V backup staged on the system volume is **refused** when the VM size or the free space cannot be read, and every run needs more headroom than before (was a flat 1 GiB). Called out in the release notes.
- W01 and W02 need an agent release plus fleet promotion before they do anything.
- W03 needs the API and web deployed. The old-helper gate refuses a policy staging location on any helper that reports write protocol below 2, so the API change is safe to ship before the agent.

## Tracking

Register this as a multi-wave feature (`feature-lifecycle`) after the plans are approved; a `tracking_issue:` line is added to this frontmatter then. Wave branches: `feature/<parent#>-hyperv-staging/wave-<subissue#>`.
