---
title: Progressive seeding — a first file backup of any size converges, and is restorable while it runs
status: v2 approved by the maintainer 2026-12-14, including section 9 decisions 7-13. v1's direction and six decisions were approved 2026-12-08. v2 revised the model after an independent review of the written design and a week of field evidence (section 11).
date: 2026-12-08 (v1), 2026-12-12 (v2)
source: issue #13538 (trace in PR #13539), #13541, #13542, #11014, #13809, #13812
author: Claude (Fable); constraints map by an Opus subagent; independent design opinion (v1) and review of the written design (v2) by Codex gpt-6.2-astra xhigh, read-only; the review's code claims re-checked by a second reader.
---

# Progressive seeding — design v2

## 0. Problem

A first file backup that needs more than a few days cannot finish today. The reference case is
a Windows workstation with a whole-drive selection of about 2 TB and 2 million mostly small
files, at 30–50 GB/h. Slower links make the first backup a matter of weeks.

The limits that stop it (read on main `025ad665e9` for v1):

| Limit | Where | Effect on a long first backup |
|---|---|---|
| One snapshot id can be resumed for 108 h from its creation | `backupSnapshotIdReservations.ts:143-155` | After 108 h the resume is refused, the journal is dropped (`brokered_journal.go:57-71`) and the next run uploads everything again |
| A checkpoint journal older than 7 days is discarded and cannot publish | `journal.go:35`, `snapshot.go:165-169` | Same restart, later |
| Write session: 24 h from dispatch, 200,000 calls, 2,000,000 resolved objects | `backupStorageWriteSessions.ts:107-114` | A run ends at the first ceiling it meets; read-backs spend the same object budget as uploads |
| A large file is never resumed across runs | `write_provider.go:957` | A file that needs more than one window never completes |
| Nothing is restorable until the whole selection is published | snapshot model | Weeks with no restore point |

Two v1 rows are fixed on main since: the throttle budget now resets after an admitted call
(#13541), and a running first backup grades `warning`, not `critical` (#13546).

Facts v1 missed or got wrong (read on main `7226600702`):

| Fact | Where | Why it matters here |
|---|---|---|
| A resumed run checks every journaled object before any upload, one file at a time: a local hash, and a download of the stored object when no earlier check is on record | `snapshot.go:1119`, `journal_verification.go:308` | Observed at about 2 MB/s. 435 GB would take about 60 h: slower than uploading it again |
| A run builds its manifest from the files it walked. The base is only a lookup, and a missing base means a full run | `snapshot.go:869-881`, `backup.go:1267` | "An incremental on top of a checkpoint" does not accumulate by itself |
| A base on a non-local destination must be attested `verified`, and verification waits for sealing | `backupWorker.ts:1265,1348`, `backupAttestationVerify.ts:273` | A checkpoint that was just published is not yet a usable base |
| A manifest that only storage reconciliation finds never gets an attestation | `backupResultPersistence.ts:998` | It can never become a base |
| Reuse rule: same size and modification time means "unchanged", without reading | `incremental.go:286` | Bounds what "consistent" can mean |
| A failed shadow copy falls back to live files; a UNC root never has one | `backup.go:797`, `backup.go:2335` | Same |
| With the total unknown, a job with 2 h of no transfer or check progress is reaped | `staleCommandReaper.ts:144` | A long inventory dies before the first upload |
| Object names depend on root order (`path_N`); storage identity leaves out the destination prefix | `snapshot.go:2358`, `backupStorageIdentity.ts:53` | A series must be tied to more than the storage identity |
| SLA compliance is "no unresolved breach event", and RPO is measured per device, not per selection | `backupSlaSummary.ts:56`, `backupSlaWorker.ts:229-262` | Not recording a breach shows the device compliant |
| The scheduler checks that a scheduled start falls inside the backup window; nothing computes when the window closes | `routes/backup/helpers.ts:238-271` | v1 said nothing reads it. A slice needs the close time |

Raising the constants does not fix this. Each one protects something (section 6), and a
bigger number only moves the failure to a bigger selection.

## 1. Decision

**Progressive seeding.** A first backup is a *seed*: a series of bounded runs ("slices") for
one selection. Each slice ends by publishing an immutable restore point that holds every file
finished so far. The next slice builds on it.

- Published work is never uploaded or checked again.
- Unpublished work is at most one slice. Checking it after an interruption costs one metadata
  request per object, never a download or a second read of the source (2.5).
- Every slice that reaches its publish step makes its work durable, including a slice that
  did nothing but check.
- The customer can restore finished files after the first slice, which is one hour long.
- Every existing limit stays as it is. A slice is sized to end inside them.
- The seed ends with a reconciliation slice. Ordinary scheduled incrementals then take over.

**Scope of v2.** File backups to brokered S3-compatible destinations that pass the
upload-digest probe (2.5), from Windows helpers. Other destinations, modes and platforms run
today's path. Nothing in the protocol is Windows-specific; other platforms follow their own
lab run.

**What the final snapshot guarantees** is what a full backup followed by incrementals
guarantees today, and no more (2.8). v1 claimed more.

Rejected:

- **Roll the session over inside one run.** It keeps the transfer alive but still publishes
  nothing for weeks, and ties success to one long source view and one helper process.
- **Larger caps on today's model** (resume one unpublished snapshot). It keeps the read-back
  cost, and the 9-day reclaim window and the 7-day journal age cannot grow to weeks without
  weakening storage reclamation.
- **One file continued across slices** (v1 §2.7 and the plan's chunk objects). Deferred to
  its own design (2.10).

## 2. Model

### 2.1 Series and its identity
One row per selection while a seed is open. The selection key is device + config + policy
link + mode; one open series per key.

A series opens when the first job is dispatched for a seed-capable selection that has no
complete restore point (a first backup), so the phase and the retry state exist before the
first checkpoint. It also opens when a later run publishes a checkpoint instead of finishing
(decision 5). A run that finishes inside one slice closes its series as soon as its snapshot
is promoted.

The series records two fingerprints:

- **Layout:** the ordered root list, the storage identity, the destination key root and the
  device's installation incarnation. These are what base selection checks today, and object
  names depend on root order. If the layout differs at dispatch, the series cannot continue.
  It closes as `superseded` and a new one opens; its last checkpoint stays restorable (2.9).
- **Filter:** the excludes. A filter change continues the series: the inventory is rebuilt
  (2.7) and files that are now excluded leave the manifest at the next slice.

The job row is stamped at dispatch with the series, the ordinal and the epoch it builds on.
Promotion and reconciliation trust those server-side values, never a manifest's own claims.

Phases: `inventorying` → `seeding` → `reconciling` → closed (`protected` or `superseded`).
Holds: `paused`, `waiting_for_window`, `stalled`, `helper_downgraded`.

### 2.2 Slices
- A slice is one backup job with its own session and its own snapshot id.
- **Bound.** The first slice of a series runs for 1 h and later slices for 8 h (decision 2),
  counted from the first object it checks or the first file it admits. The bound is a hard
  stop. The time the backup window closes is a second one, given as a clock time.
- **Admission.** The helper admits a file only if its estimated transfer time, at the rate
  measured in this slice, ends before the hard stop, always inside the session's time, call
  and object allowances with the publish reserve kept back.
- **Hard stop.** Uploads still running are abandoned and offered again in the next slice. The
  slice writes its manifest and publishes what is finished. That gives about three
  checkpoints a day, less the time promotion takes (2.3).
- **Stop request.** Pause, agent update and reboot (2.6) are an early hard stop: the slice
  publishes within 15 min, or leaves its journal for 2.5. An update or reboot waits that
  long for it.
- The published snapshot is a **seed checkpoint**: a new coverage kind, not today's `partial`
  status. The job ends in a new terminal status, `checkpointed`.

Why not reuse `partial`: health and SLA count it as restorable, retention gives it a version
slot, and it is excluded as an incremental base (`backupWorker.ts:1055-1062`,
`backupHealthReadModel.ts:177-179`, `backupRetention.ts:619-640`).

### 2.3 Published, promoted, restorable
v1 treated these as one event. They are three, each with its own condition:

1. **Published.** The manifest is in storage and the result is accepted. The job is
   `checkpointed` and the series holds the snapshot as *pending*.
2. **Promoted (usable base).** The snapshot is sealed and attested to the level base
   selection requires today. Only now do the series' base pointer and epoch advance, and
   only now do its coverage counters and last-advance time change. The next slice is
   dispatched only from a promoted base.
3. **Restorable.** Its file index is complete. Only now is it offered for restore, and only
   now may its predecessor be released (2.9).

Failure paths:

- **Lost result.** The helper's result outbox re-sends it for 48 h
  (`agent/internal/heartbeat/backup_result_outbox.go`).
- **Manifest found only by storage reconciliation.** It has no attestation. For a job that
  belongs to a series it is never promoted and never recorded as a completed backup,
  whatever kind it claims to be. It ages out.
- **Verification fails, or its attempts run out.** The pending snapshot is dropped and the
  series stays on its base.

- **No decision.** Promotion is checked when the attestation is decided and again by the
  monitor (2.6), so a missed event cannot leave a snapshot pending. One with no decision
  after 6 h is dropped.

The attested manifest must state the same coverage kind as the result. A dropped snapshot is
retired: nothing roots its objects any more, subject to pins and holds.

In the last three cases that slice's files are uploaded again. v2 does not salvage a published
snapshot that was not promoted: its id is immutable, and referring to objects under a prefix
that is about to be reclaimed is not safe. The loss is at most one slice.

A job dispatched with a seed block whose result does not say what it covered is never
recorded `completed`.

### 2.4 Carrying entries forward
A seed slice's manifest is the base checkpoint's entries plus the files this slice finished.
This is new behaviour: today the manifest holds only what the run walked.

- Carried entries are copied without touching the source files; the reconciliation slice
  re-examines them. They keep their object keys, their root and their capture flags. Their
  security-descriptor references are remapped into the new manifest's table, as reuse does
  today (`snapshot.go:1567`).
- The manifest's other per-run parts are merged the same way (the junction list), and its
  totals are recomputed from the entries, never copied.
- Entries that match the current excludes are dropped and counted.
- The slice must load exactly the base named in its dispatch (snapshot id and manifest
  digest). If it cannot, it fails with a reason and publishes nothing. It never falls back
  to a full run. (A later run with no series yet keeps today's fallback: it has no
  checkpoint entries to lose.)
- Every base entry gets exactly one outcome: carried, replaced, dropped by the filter, or
  dropped as deleted (reconciliation only). The slice reports the four counts, and promotion
  refuses a checkpoint where they do not add up to the base's entry count.
- Before a predecessor is released, the file index must agree: the paths missing from the
  successor are exactly the drops it reported.

### 2.5 Resuming an unpublished slice
Today's resume check is the cost that stopped the reference machine (section 0). A seed
slice never downloads to check and never re-reads the source to check.

- Every upload sends a digest that the provider validates on write, and the journal records
  it. Tier A: a SHA-256 additional checksum. Tier B: Content-MD5 on a single-part upload.
- On resume the helper asks the provider for each journaled object's metadata, in parallel.
  Tier A accepts the stored checksum. Tier B accepts the length together with an ETag equal
  to the MD5 the helper sent. A multipart object is accepted on the composite of its
  per-part digests.
- A journaled entry without that evidence is uploaded again. That includes every journal
  written before this design: re-uploading is faster than today's check.
- The destination is probed once per storage identity, for single-part and multipart
  uploads separately. The probe must also see the provider reject an upload whose digest is
  wrong. A destination that proves neither tier does not seed.
- A lost upload acknowledgment is settled the same way, not by today's download
  (`write_provider.go:997`).
- The check runs inside the slice's clock, and a slice that only checked still publishes.

v1 said length and ETag are never proof. v2 accepts an ETag only as tier B, against an MD5
the same helper sent with the upload and the provider validated at that time. It answers "is
the object I uploaded still there, intact", not "can this object be trusted from nothing".
The per-file SHA-256 in the manifest and the attestation are unchanged. Tier B detects loss
and accidental damage, not deliberate substitution, and for an object accepted that way the
manifest's SHA-256 rests on the helper's journal.

An unpublished reservation can still age out (108 h) while a machine is off. That slice's
files are then uploaded again.

### 2.6 Continuation
Continuation is a standing rule, not an event. A monitor dispatches the next slice whenever
a series is open, has no hold, has no job in flight and no pending snapshot, its next
eligible time has passed, and the backup window is open. A lost enqueue, a failed slice, a
slice that never started and a reboot all end the same way: the monitor finds the series
due.

The same test runs under the selection lock everywhere a job can start: the monitor, a
scheduled tick, a manual request and a catch-up after reconnect. A job waiting for catch-up
counts as in flight.

- After a promotion the series is eligible at once. After a failed slice it backs off,
  doubling from 15 min to 6 h.
- Agent self-update and agent-initiated reboot take the slice boundary. The agent does not
  start a slice while one of them is pending, and asks a running slice to stop first, which
  publishes early (2.2). Today only an update that replaces the backup helper waits for a
  running backup (`heartbeat.go:9577`); #13812 covers the reboot side.
- Scheduled ticks and manual requests during an open seed join the series through the
  selection lock from #13539.
- The window is the policy's existing backup window. A slice's bound never passes its
  close, which is new: today only the scheduled start is checked against it.

### 2.7 Order of work and the inventory
User profile folders first, then small files before large, so the first checkpoint carries
the most useful data. The order is fixed in v2.

The inventory is kept on disk in the helper's state directory, tied to the layout and filter
fingerprints.

- It is a cache. The base checkpoint's manifest says what is done. A missing, torn or
  outdated inventory is rebuilt by a walk and joined against the base.
- The walk is resumable. Inventory progress counts as progress for the stale-job reaper, up
  to 12 h.
- Free space is checked before it is written. A full disk ends the slice with a reason.
- The state directory is always excluded from the selection, in its live and shadow-copy
  path forms.

A root that lies inside another root is still scanned and uploaded once per root (#13809).
Seeding makes that survivable, not cheaper. The inventory records each file's identity so
the fix for #13809 can remove the duplicate there.

### 2.8 Becoming protected
No shadow copy lives for weeks. Each slice takes its own, so a checkpoint means "these file
versions, captured in this interval".

A reconciliation slice takes a fresh view and declares its time as the cutoff. It enumerates
the whole selection and:

- captures files that are new, or whose size or modification time differs from their
  checkpoint entry;
- re-reads the metadata of every file it enumerates (access control, attributes), as an
  ordinary incremental does for a file it references, so a permission removed since capture
  is not restored;
- drops entries that match the excludes, or whose parent directory listed successfully
  without them;
- leaves a subtree's entries in place when its listing fails, and records the subtree as
  unknown.

A reconciliation slice that reaches its bound publishes a checkpoint like any slice, and the
next one starts from a fresh view, so a remainder that is not changing shrinks every time.
After three reconciliation slices in a row whose remainder did not shrink, the series is
`stalled` as not converging: the tree changes faster than it uploads.

The slice that finishes its enumeration and captures everything it found closes the series.
Its snapshot gets the status an ordinary run of the same selection gets today (`completed`,
`completed_with_errors` or `partial`), with the same accounting of skipped files and errors.
It also records each root's view, and lists unknown subtrees and the files of 2.10. A root
is marked live if any of its entries, from this slice or an earlier one, was captured
without a shadow copy.

The guarantee, stated exactly:

- Files are the versions present at the cutoff under today's change rule. A file replaced
  by one of the same size with the old timestamp is missed, as by every incremental today.
- A root marked live (a shadow copy failed in any slice, or it is a UNC path) has no
  point-in-time guarantee, as in an ordinary run that lost its shadow copy.

The review advised refusing to close until every root has a shadow copy. v2 does not adopt
that: an ordinary backup completes without one today, and the reference machine failed its
shadow copy on every run for a week, so such a machine would never leave seeding. v2
records the view and shows it.

### 2.9 What a checkpoint is to the rest of the system
- **Base:** for the next slice of the same series only, once promoted.
- **Retention:** outside `maxVersions` and GFS. A series keeps its latest promoted
  checkpoint, a pending one, and anything under a restore pin or legal hold. A predecessor
  is released only when its successor is promoted and restorable.
- **After a series closes without a successor** (superseded, device moved): its last
  checkpoint is released by a later complete snapshot of the same selection key, or by the
  config's `retentionDays` counted from the checkpoint's own capture, whichever comes first.
  A snapshot of another selection never releases it. Files under a root that was removed
  from the selection age out with it, as an old version does today.
- **Restore:** file restore of covered files. The restore view marks folders that are not
  yet covered. No bare-metal or "whole selection" claim.
- **Health:** a seeding device is graded `warning` with a "seeding" label, `critical` when
  stalled or overdue.
- **SLA and RPO:** RPO stays unmet and the breach stays recorded until the series closes, so
  compliance never counts a seeding device as compliant. Only the notification waits, and
  only for a device that has never had a restorable backup: one alert when the grace runs
  out (default 30 days), or when the series stalls. RPO is measured per device, so a device
  that had a restore point and lost it is notified as today, seeding or not.
- **Coverage:** the counters advance only at promotion and are shown as backed up.
  "Restorable" is said only of an indexed checkpoint. Progress inside a slice is shown
  separately, as uploading. Stalled means no promotion in 72 h of open window.
- **Verification:** a checkpoint can verify as passed for the files it lists;
  whole-selection verification waits for the series to close.

### 2.10 Files that do not fit, cannot be read, or stop the helper
- **Larger than an ordinary slice.** The file gets a slice of its own: admitted first, with
  the session's time less the publish reserve.
- **Larger than a session at the measured rate.** Never started. It is recorded as
  outstanding with a reason and shown to the operator, like any skipped file. The series
  can still close. Continuing one file across slices is deferred: an upload cannot be
  completed under a later slice's reservation, and chunk objects would need garbage
  collection, the file index, restore authorisation and verification to follow more than
  one key per file. Chunks from different shadow copies could also assemble a file that
  never existed.
- **Unreadable.** Recorded with a reason and retried only by reconciliation. It does not
  block a checkpoint or the close. Opening files with backup intent is a separate change.
- **In flight at two abnormal slice ends in a row.** Put off until the series has nothing
  else to upload, then tried once more, alone. A switched-off machine must not cost a
  healthy file. A third abnormal end sets it aside for this series with a reason, and it
  is reported. One bad file must not stop every slice at the same place. If only the time
  ends that try, the file goes first in the next closing part that is longer than any it
  has failed in. Cut off there, it lets the other files go first in the part after that. It is
  given up as too large after three whole windows, or in the part in which the server
  would otherwise stop the series for making no progress. If the file became smaller, the
  time it failed in is scaled down, so it is tried again. A clean stop during the try counts
  as a window only if the file had about as long as ever before. After ten turns a file is
  given up in any case. A turn is a closing part in which it was tried, or which was too
  short for it as a whole. If the service stops, the computer shuts down or the agent
  is gone during the try, no part is published and the same one runs again, so each stopped
  try is a turn as well. A part that other files filled is none. Once a file is stored, all of
  this starts from zero.
- **Never reached in time.** Other files change every day and come first in the walk, so a
  large file finds too little time left in two closing parts in a row. It is put off in the
  same way, from then on by the rule above, but this is no interruption: three abnormal
  ends still count from zero. A file is large if its bytes take a hundredth of the part or
  more. A file that gets its turn by itself, but fits no window, is given up by the same
  rule before the server stops the series.
- **Stored by the backup after that.** Every backup in parts would leave out a file that
  fits no window. So the first later backup that starts from such a closing part is an
  ordinary one, which no window ends. This is one turn: whatever comes of it, the next one
  may go in parts again. Only a job that ended before it started gives the turn back. The
  closing job keeps the number of such files and the job that has the turn. Unreadable
  files and files that were set aside do not cause it. If the ordinary backup ends partial
  because of another file, it stores the large file in its own restore point but is no base,
  so the next backup starts from the closing part again.

## 3. Schema and protocol

- New table `backup_seed_series` (`org_id NOT NULL`: operational state of one device's
  backup, not a policy or config table, so partner-wide does not apply). RLS enabled and
  forced in the creating migration. Registered in the org cascade, org merge and tenant
  export registries, and in the device cascade, device-org-denormalized and device-move
  lists. It holds the two fingerprints, the promoted and pending snapshots, the epoch, the
  counters, the hold, the backoff state and a close reason.
- One open series per selection key: a partial unique index over the native columns with
  `NULLS NOT DISTINCT`. An enum cast to text is not allowed in an index.
- Foreign keys between jobs, snapshots and the series are composite with `org_id` and null
  only the pointer on delete, so a pointer can never cross organizations. Snapshots and
  series point at each other; those edges are registered as cycle breaks for org erasure
  (`CASCADE_ORDER_SET_NULL_EDGE_BREAKS`).
- `backup_status` gains `checkpointed`, in its own migration.
- `backup_jobs` gains nullable series id, ordinal, slice kind and base epoch.
  `backup_snapshots` gains series id, ordinal, a coverage kind (`seed_checkpoint`,
  `selection_complete`) and a capture interval. NULL keeps today's meaning. Every new column
  gets an export-policy classification.
- **Flat fields.** What the server needs from a result or a manifest to recognise a
  checkpoint is a top-level scalar. Result bounding drops top-level containers when a result
  is over budget (`result_bounds.go:676`) and its last tier drops everything else
  (`result_bounds.go:762`), so the helper keeps the seed fields in every tier. The ingress
  schema silently removes undeclared keys (`resultSchemas.ts:88`), the WebSocket path
  forwards result fields by name (`agentWs.ts:2234`), and the manifest scanner rejects
  non-scalars (`backupManifestScanner.ts:279`).
- A new per-device helper capability, `backupSeedProtocolVersion`, reported through the
  existing `--protocol-info` path. The write protocol number is **not** bumped (a bump makes
  older servers refuse every S3 backup, `backupHelperProtocols.ts:53-60`).
- The session gains a digest-bound upload and a metadata read (2.5), and advertises its
  remaining allowances.
- Compatibility: new API with an old helper, or new helper with an old API, runs today's
  behaviour. Seeding is enabled per selection only when the helper reports the capability.
- Readers (retention, GC, reconcile, restore, health) ship before any helper can write a
  checkpoint, are not behind the feature flag, and are never reverted once a checkpoint
  exists. The flag gates only the dispatch of seed slices.

## 4. Operator experience

One row per selection: "Seeding · 37% of 1.9 TB backed up · 740,000 of 2,000,000 files ·
last checkpoint 2 h ago · uploading", with the phase, a "restore what's ready" action, and a
list of outstanding files with reasons. Pause and resume per selection. No time estimate in
v2.

The row says so when a root was read live, when a policy edit restarted the seed and how
much will be sent again, and when the series is stalled and why.

Sleep, reboot and a helper crash end the slice and the series continues with a new one. The
forecast ("unlikely to finish") disappears: not finishing in one run is the design.

The stored `bandwidth_limit_mbps` setting has no reader. Enforcing it applies to every
backup and is a separate change.

## 5. Limits found that are not about sessions

These need measurement before they are designed (wave 0):

- The helper holds the file list, a seen-set, directory maps, the journal maps and the base
  manifest in memory. On the reference machine its process used 4–7 GB during the scan.
- The manifest is one JSON object listing every file; the API streams at most 2 GiB. A seed
  writes one per slice.
- GC marking is sized for about 1.7 million keys.
- Eager file-index hydration skips snapshots above 250,000 entries.

Wave 0 measures peak process memory from the start of the walk, not heap after the file
list exists. If the 2 M and 5 M measurements fit, the paged manifest and disk-backed marking
are deferred. If not, they become a wave before the pilot.

## 6. Safety properties kept

- One writer per snapshot id; a published id is immutable.
- The agent never holds destination credentials; URLs live at most 300 s.
- GC never deletes under a live writer, and its window stays longer than the journal age.
- No publish past the base pin.
- No manifest names an object whose bytes were not confirmed.
- Dedupe never references another device's or mode's bytes.
- An incomplete restore point never passes as a complete one, and a checkpoint is never
  recorded as a completed backup.
- A checkpoint never silently holds fewer files than its base.
- Session, device and org rate gates and the per-session ceilings are unchanged. A seed adds
  authority only as a sequence of ordinary sessions, one at a time, for one selection.

## 7. Waves

| Wave | Scope | Ships alone? |
|---|---|---|
| 0 | Measurement: synthetic 2 M / 5 M selections on fake storage, including the walk; process memory, manifest size, GC marking, index. Decides section 5. | Yes (tests only) |
| 1 | Done on main: #13541 and #13546. | — |
| 2 | API: series table, `checkpointed` status, coverage kind; readers taught (retention, GC, reconcile refusal, restore, health, SLA). | Yes, inert |
| 3 | API: slice bounds in the dispatch, result and queue schemas, two-step promotion, the continuation monitor, capability gate. | Yes, inert until wave 4 |
| 6 | Digest-bound upload and metadata check (API presign + agent), with the destination probe. **Now a prerequisite of wave 4.** | Yes; ordinary resumes benefit too |
| 4 | Agent: disk-backed inventory, bounded slices, carry-forward, metadata resume, checkpoint publish, reconciliation slice. | Enables the feature for capable helpers |
| 5 | Web: seeding row, coverage, restore what's ready, pause and resume, alerts (8 locales). | With wave 4 |
| 8 | Only if wave 0 requires: paged manifest, disk-backed GC marking. | — |

Wave 7 (one file across slices) is out of this plan (2.10). Waves 2/3 (API) and 6/4 (agent)
can be built in parallel against the wave 2 contracts.

## 8. Test strategy

- Fake clocks and the existing brokered harness (`fakeWriteBackend`, `fakeIssuer`,
  `brokered_multisession_test.go`) drive a seed across simulated weeks: 24 h, 108 h and 7-day
  boundaries, with a crash injected after each of PUT, manifest upload, promotion and a lost
  acknowledgment.
- A slice interrupted before publish resumes with metadata requests only: the fake backend
  fails the test on any download or source read during the check.
- Carry-forward: a three-slice seed whose final manifest holds every file once, with the
  right access-control data; a missing base fails the slice instead of running full.
- Real-Postgres integration: publish then promote, two slices racing, a verification
  failure, GC during a hand-off, retention with checkpoints present, org merge, device move,
  erasure, legal hold.
- A result with its seed fields stripped is not recorded `completed`.
- Old helper / new API and new helper / old API.

**Pilot gate: the field case.** Before any canary, on a real Windows machine with about
2 million files and a brokered destination:

1. Start from an interrupted first backup with hundreds of GB already uploaded under the old
   journal.
2. During the seed, kill the helper, let a session expire, reboot the machine, let the agent
   update itself, and edit an exclude.
3. After each, the next eligible slice must **publish additional restorable data**.
4. Measure peak process memory from the start of the walk.
5. After a predecessor is released, restore an early folder and compare bytes and access
   control with the source.
6. Let the seed close, and compare a full restore against the cutoff.

**Only a lab run proves:** which digest tier each supported destination offers, shadow-copy
behaviour per slice, sleep and reboot, and the comparisons above.

## 9. Decisions

Approved by the maintainer, 2026-12-08:

1. **Release scope.** Wave 1 goes in before the QA pause. Done (#13541, #13546).
2. **Slice length.** A slice stops admitting new files at 8 h, or earlier at the session
   low-water mark, so a checkpoint lands at least three times a day. *Refined 2026-12-12
   (maintainer left the call to the author): the 8 h stays. v2 adds what makes the promise
   true: the 8 h is a hard stop, files are admitted only if they fit before it, the check
   is metadata-only, and the first slice is 1 h.*
3. **Continuation.** Slices run back to back inside the backup window (default window:
   always), not one per schedule occurrence.
4. **SLA during seeding.** RPO is unmet until `protected`. The device shows "seeding"; the
   overdue alert fires only after a configurable grace (default 30 days). *Refined
   2026-12-12 (same): the breach is still recorded so compliance stays unmet; only its
   notification waits for the grace, and only for a device that never had a restore point.*
5. **Which backups seed.** Any first backup of a selection whose inventory exceeds one slice
   at the measured rate, and any later backup whose delta does.
6. **Tenant-wide usage metering** across sessions is deferred. The existing device and org
   gates bound request rate, and a seed runs one session at a time.

New in v2, for the maintainer's review:

7. **Scope:** brokered S3-compatible destinations and Windows helpers first.
8. **Tier B evidence:** an ETag is accepted on resume when it equals a Content-MD5 the
   helper sent (2.5).
9. **Old journals are not resumed** by a seed slice; their files are uploaded again.
10. **A root read live can still become protected**, with the view recorded and shown (2.8).
11. **A layout change restarts the seed;** a change to excludes does not (2.1).
12. **One file across slices is deferred;** an oversized file is reported outstanding (2.10).
13. **Cut from v2:** time estimate, configurable priority folders, bandwidth limit.

## 10. Not verified

- No design element here has been built or run.
- Which digest tier each other supported destination offers. The reference machine's
  provider was probed on 2026-12-12 with signed single-part uploads to a bucket without
  default encryption: it stores and returns a SHA-256 checksum (tier A), its ETag equals
  the MD5 (tier B), and it rejects a wrong SHA-256 and a wrong Content-MD5. Not probed
  there: multipart uploads, presigned URLs, an encrypted bucket.
- That a single-part ETag equals the MD5 on each destination, with bucket encryption on.
- How long sealing and attestation take between slices; that time is idle.
- Whether the manifest records the root path behind each `path_N` label.
- How breach events reach notifications after they are inserted.
- What `partial` and `completed_with_errors` require today, case by case.
- The memory and size limits in section 5 are read from code, not measured; the 4–7 GB is
  one observation.
- The cause of two of the five failures in #13538 (the first run's session loss and the
  helper exit).

Known gaps, left as they are:

- Repeated interruption before the first promotion can still leave nothing durable. The 1 h
  first slice narrows that window; it does not close it.
- A first backup whose first dispatch never happens has no series yet. It waits for the
  next schedule occurrence, as today.
- The closing job gets its ordinary status when it publishes, before its attestation is
  decided, as every backup does today.
- A file replaced by one of the same size and timestamp (2.8).

## 11. Review record and field evidence

v1 at `ff9327ebe9` was reviewed on 2026-12-12 against main `7226600702`. The review found
seven defects, held that none of nine field observations was fully handled, and found four
errors in the plan. A second reader re-checked fifteen of its code claims: fourteen held and
one held in part (result bounding drops containers by size, not by schema). v2 adopts every
finding except the shadow-copy requirement (2.8).

The same reviewer then read v2 at `5440c707ed`. Of its 24 earlier points it rated 6
resolved, 17 partly resolved and 1 not resolved (overlapping roots, left to #13809), and it
raised seven new ones: stale access control and live captures inherited by the final
snapshot, the carry-forward check, a snapshot left pending, double dispatch, the strength of
tier B, retiring a dropped snapshot, and an erasure cycle. This text includes the fixes for
those. The fixes have not been reviewed again.

| # | Observed on the reference machine, 2026-12-09 to 12-12 | v2 |
|---|---|---|
| 1 | A resumed run checked 435 GB for 17.5 h at about 2 MB/s and uploaded nothing new | 2.5; a checking slice still publishes (2.2) |
| 2 | Files under protected system folders could not be read and were queued again each run | 2.10 |
| 3 | A resume was refused once the snapshot was too old | 2.5; loss is one slice |
| 4 | The agent's self-update restarted it at backup time; one run never started | 2.6 |
| 5 | A patch reboot restarted the machine during a backup | 2.6, #13812 |
| 6 | Overlapping roots were scanned and counted twice | Not solved here: #13809 (2.7) |
| 7 | Runs ended on a 15-minute storage throttle and on session expiry | 2.5: the next slice checks by metadata and continues |
| 8 | The helper used 4–7 GB during the scan | Section 5, wave 0, 2.7 |
| 9 | The shadow copy failed on every run | 2.8 |
