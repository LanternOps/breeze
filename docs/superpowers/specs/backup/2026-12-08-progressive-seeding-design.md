---
title: Progressive seeding — a first file backup of any size converges, and is restorable while it runs
status: DRAFT v1 for maintainer review (Gate A). Not approved, nothing dispatched.
date: 2026-12-08
source: issue #13538 (trace in PR #13539), #13541, #13542, #11014
author: Claude (Fable); constraints map by an Opus subagent; independent design opinion by Codex gpt-6.2-astra xhigh (read-only). Both agreed on the core model.
---

# Progressive seeding — design v1

## 0. Problem

A first file backup that needs more than a few days cannot finish today. The reference case is
a Windows workstation with a whole-drive selection of about 2 TB and 2 million mostly small
files, at 30–50 GB/h. Slower links make the first backup a matter of weeks.

The limits that stop it (verified on main `025ad665e9`):

| Limit | Where | Effect on a long first backup |
|---|---|---|
| One snapshot id can be resumed for 108 h from its creation | `backupSnapshotIdReservations.ts:143-155` | After 108 h the resume is refused, the journal is dropped (`brokered_journal.go:57-71`) and the next run uploads everything again |
| A checkpoint journal older than 7 days is discarded and cannot publish | `journal.go:35`, `snapshot.go:165-169` | Same restart, later |
| Write session: 24 h from dispatch, 200,000 calls, 2,000,000 resolved objects | `backupStorageWriteSessions.ts:107-114` | A run ends at the first ceiling it meets; read-backs spend the same object budget as uploads |
| A resume from another job reads back every stored object not yet checked | `journal_verification.go:339-391` | A window can be spent re-reading the previous window's uploads |
| A large file is never resumed across runs | `write_provider.go:957` | A file that needs more than one window never completes |
| Throttle budget of 15 min adds up over the session | `storagesession/control.go:133-136` | Brief, recurring throttling ends a long run (#13541) |
| Nothing is restorable until the whole selection is published | snapshot model | Weeks with no restore point |
| A first backup still running grades **critical** | `packages/shared/src/utils/backupHealth.ts:207-228` | The device looks broken for weeks |

Raising the constants does not fix this. Each one protects something (section 6), and a
bigger number only moves the failure to a bigger selection.

## 1. Decision

**Progressive seeding.** A first backup is a *seed*: a series of bounded runs ("slices") for
one selection. Each slice ends by publishing an immutable restore point that holds every file
finished so far. The next slice is an incremental on top of it.

- Work that has been published is never repeated and never re-verified by download.
- The customer can restore finished files after the first slice.
- Every existing limit stays as it is. A slice is sized to end inside them.
- The seed ends with a reconciliation slice, after which the selection is **protected** and
  ordinary scheduled incrementals take over.

Rejected:

- **Roll the session over inside one run.** It keeps the transfer alive but still publishes
  nothing for weeks, and ties success to one long source view and one helper process.
- **Larger caps on today's model** (resume one unpublished snapshot). It keeps the read-back
  cost, and the 9-day reclaim window and the 7-day journal age cannot grow to weeks without
  weakening storage reclamation.

The incremental format already supports this: a manifest lists every file, and an unchanged
file is a reference to the older object, so restore and verification need no chain replay
(`incremental.go:244-267`).

## 2. Model

### 2.1 Seed series
One row per selection (device + config + policy link + mode + storage identity) while a seed
is open. It holds the phase, the latest checkpoint snapshot, coverage counters (files and
bytes inventoried, published, remaining), the last advance time, a pause reason and the next
eligible time. One open series per selection.

Phases: `inventorying` → `seeding` → `reconciling` → `protected`. Side states: `paused`,
`waiting_for_window`, `stalled`.

### 2.2 Slices and checkpoints
- A slice is one backup job with its own session and its own snapshot id.
- The helper stops admitting new files when the first of these is near: the session's
  remaining time, its remaining call or object allowance (advertised by the server), or a
  slice length setting. It then drains uploads, writes the manifest and publishes. Time and
  allowance for publishing are reserved up front.
- The published snapshot is a **seed checkpoint**: a new snapshot coverage kind, not today's
  `partial` status. It lists the files captured so far and records its capture interval.
- The job ends in a new terminal status, `checkpointed`.
- A crash inside a slice is recovered by today's journal resume, which is inside its 108 h
  window because a slice is hours long. At most one slice of work is at risk.

Why not reuse `partial`: health and SLA count it as restorable, retention gives it a version
slot, and it is excluded as an incremental base (`backupWorker.ts:1055-1062`,
`backupHealthReadModel.ts:177-179`, `backupRetention.ts:619-640`).

### 2.3 What a checkpoint is to the rest of the system
- **Base:** eligible as the base of the next slice of the same series only.
- **Retention:** outside `maxVersions` and GFS. The series keeps its latest checkpoint, plus
  any checkpoint under a restore pin or legal hold. A predecessor is released only after its
  successor is sealed, attested and promoted.
- **Restore:** file restore of covered files. The restore view marks folders that are not yet
  covered. No bare-metal or "whole selection" claim.
- **Health, SLA, RPO:** a seeding device is graded `seeding`, not critical. RPO stays unmet
  until `protected`. One alert per seed: stalled progress, or first protection overdue.
- **Verification:** a checkpoint can verify as passed for the files it lists; whole-selection
  verification waits for `protected`.

### 2.4 Continuation
When a slice checkpoints, the server dispatches the next slice as soon as the selection's
backup window allows, without waiting for the next schedule occurrence. Scheduled ticks and
manual requests during an open seed join the series through the selection lock from #13539.
A daily schedule with 8 h slices would otherwise idle two thirds of the time.

### 2.5 Order of work
Customer-chosen priority folders first (default: user profile folders), then small files
before large, so the first checkpoint carries the most useful data. The inventory is kept on
disk, not in memory.

### 2.6 Becoming protected
No VSS snapshot lives for weeks. Each slice takes its own short shadow copy, so a checkpoint
means "these file versions, captured in this interval".

The reconciliation slice takes a fresh shadow copy and declares its time as the cutoff. It
enumerates the whole selection, captures files changed or added since their checkpoint
version, and drops deleted ones. A failed directory listing leaves that subtree unknown; only
a successful listing proves a file is gone. The result is an ordinary snapshot, consistent as
of the cutoff. If the final delta does not fit in one slice, the seed stays in `reconciling`
and reports the gap; it does not chase a tree that changes faster than it uploads.

### 2.7 Files larger than a slice
A file that cannot be uploaded in one slice keeps its multipart upload open across slices:
the journal records completed parts, the next slice continues the same upload id, and the
file is listed only after the completed object is checked. Open uploads of an open series are
excluded from the janitor's abort and counted against a per-series cap.

### 2.8 Cheap integrity
Uploads send a SHA-256 that the storage provider validates and stores. A later check is then
a metadata read, not a download. The destination is probed once per storage identity; where
it does not support this (or for multipart objects where the checksum is composite), the
helper falls back to today's read-back. Length, ETag and listing alone are never accepted as
proof. This also cuts the cost of every ordinary cross-job resume.

## 3. Schema and protocol

- New table `backup_seed_series` (`org_id NOT NULL`: operational state of one device's
  backup, not a policy or config table, so partner-wide does not apply). RLS enabled and
  forced in the creating migration. Registered in the org cascade, org merge and tenant
  export registries, and in the device cascade, device-org-denormalized and device-move
  lists.
- `backup_status` gains `checkpointed`, in its own migration.
- `backup_jobs` and `backup_snapshots` gain nullable series id and ordinal; snapshots gain a
  coverage kind (`seed_checkpoint`, `selection_complete`) and a capture interval. NULL keeps
  today's meaning. Every new column gets an export-policy classification.
- A new per-device helper capability, `backupSeedProtocolVersion`, reported through the
  existing `--protocol-info` path. The write protocol number is **not** bumped (a bump makes
  older servers refuse every S3 backup, `backupHelperProtocols.ts:53-60`).
- Progress frame gains: series phase, coverage counters, slice allowance left.
- Compatibility: new API with an old helper, or new helper with an old API, runs today's
  behaviour. Seeding is enabled per selection only when the helper reports the capability.
  API readers (retention, GC, reconcile, restore, health) ship before any helper can write a
  checkpoint.

## 4. Operator experience

One row per selection: "Seeding · 37% of 1.9 TB restorable · 740,000 of 2,000,000 files ·
est. 9–14 days", with the phase, the last checkpoint time and a "restore what's ready"
action. Pause and resume per selection. Sleep, reboot and a helper crash end the slice and
the series continues with a new one. The forecast ("unlikely to finish") disappears: not
finishing in one run is the design.

Existing `bandwidth_limit_mbps` and `backup_window_*` settings are stored but not enforced
today (no reader found in the worker or agent). Enforcing them belongs with continuation,
because a seed that runs back to back needs them.

## 5. Limits found that are not about sessions

These need measurement before they are designed (wave 0):

- The helper holds the file list, the journal maps and the base manifest in memory.
- The manifest is one JSON object listing every file; the API streams at most 2 GiB.
- GC marking is sized for about 1.7 million keys.
- Eager file-index hydration skips snapshots above 250,000 entries.

If the 2 M and 5 M measurements fit, the paged manifest and disk-backed marking are deferred.
If not, they become a wave before the pilot.

## 6. Safety properties kept

- One writer per snapshot id; a published id is immutable.
- The agent never holds destination credentials; URLs live at most 300 s.
- GC never deletes under a live writer, and its window stays longer than the journal age.
- No publish past the base pin.
- No manifest names an object whose bytes were not confirmed.
- Dedupe never references another device's or mode's bytes.
- An incomplete restore point never passes as a complete one.
- Session, device and org rate gates and the per-session ceilings are unchanged. A seed adds
  authority only as a sequence of ordinary sessions, one at a time, for one selection; slice
  frequency and open multipart bytes per series are capped.

## 7. Waves

| Wave | Scope | Ships alone? |
|---|---|---|
| 0 | Measurement harness: synthetic 2 M / 5 M file selections on fake storage; memory, manifest size, GC marking, index. Decides section 5. | Yes (tests only) |
| 1 | #13541 throttle budget per unbroken stretch (agent). Health grades a running first backup `in_progress`, not critical (API/web). | Yes; no dependency on seeding |
| 2 | API: seed series table, `checkpointed` status, coverage kind, readers taught (retention, GC, reconcile, restore, health, SLA). Feature off. | Yes, inert |
| 3 | API: slice allowances in the session envelope, continuation dispatch, backup-window enforcement, capability gate | Yes, inert until wave 4 |
| 4 | Agent: disk-backed inventory, ordering, bounded slices, checkpoint publish, reconciliation slice | Enables the feature for capable helpers |
| 5 | Web: seeding row, coverage, restore-what's-ready, pause/resume, alerts (8 locales) | With wave 4 |
| 6 | Provider-validated upload checksum and metadata verification (API presign + agent), with read-back fallback | Yes; benefits ordinary resumes too |
| 7 | Multipart continuation across slices (agent + janitor) | Yes |
| 8 | Only if wave 0 requires: paged manifest, disk-backed GC marking | — |

Waves 2/3 (API) and 4 (agent) can be built in parallel against the wave 2 contracts. Waves 6
and 7 are independent of 2–5.

## 8. Test strategy

- Fake clocks and the existing brokered harness (`fakeWriteBackend`, `fakeIssuer`,
  `brokered_multisession_test.go`) drive a seed across simulated weeks: 24 h, 108 h and 7-day
  boundaries, with a crash injected after each of PUT, manifest upload, DB promotion and a
  lost acknowledgment.
- Real-Postgres integration: promotion compare-and-swap, two slices racing, GC during a
  hand-off, retention with checkpoints present, org merge, device move, erasure, legal hold.
- A restore of an early folder after its checkpoint's predecessor was released.
- Old helper / new API and new helper / old API.
- **Only a lab run proves:** memory and time at 2 M real files, VSS behaviour per slice,
  provider checksum behaviour on the real destinations, sleep and reboot, and a byte and
  metadata comparison of the final restore against the cutoff.

## 9. Open decisions for the maintainer

1. **Release scope.** Wave 1 is small and safe before the QA pause. Everything else is a
   feature after the release. Recommended.
2. **Slice length.** Recommend "stop admitting at 8 h, or earlier at the session low-water
   mark", so a checkpoint lands at least three times a day.
3. **Continuation.** Recommend back-to-back slices inside the backup window (default window:
   always), rather than one slice per schedule occurrence.
4. **SLA during seeding.** Recommend RPO unmet until `protected`, shown as "seeding" with the
   overdue alert only after a configurable grace (default 30 days).
5. **Which backups seed.** Recommend: any first backup of a selection whose inventory exceeds
   one slice at the measured rate, and any later backup whose delta does (a new 500 GB folder
   has the same problem).
6. **Tenant-wide usage metering** across sessions (Codex proposed a second table). Recommend
   deferring: the existing device and org gates already bound request rate, and a seed runs
   one session at a time.

## 10. Not verified

- No design element here has been built or run.
- The memory and size limits in section 5 are read from code, not measured.
- Whether attestation accepts a manifest for a checkpoint as designed.
- Provider behaviour for validated checksums on each supported destination.
- The cause of two of the five failures in #13538 (the first run's session loss and the
  helper exit), which need production session rows and a helper log.
