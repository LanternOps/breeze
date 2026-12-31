---
title: Patch compliance measured against the ring's rules and deadline
status: Approved
date: 2026-12-24
issues: "#15191 (this spec)"
related: "#13079, #12116, #14489"
---

# Patch compliance measured against the ring's rules and deadline

API paths are relative to `apps/api/src/`. Everything about today's behaviour was read in the code at `0c60e91b9`.

## 1. Problem

A device that has sent a patch scan is compliant today only when it has no `pending` patch at all, whatever its update ring says about that patch (`routes/patches/compliance.ts`). A declined driver, a patch released this morning and a security update two months late all count the same. The ring's **Deadline (days)** is stored and shown, and nothing uses it.

This design stores one compliance row per device, computed with the evaluator that patch jobs use, and shows the result next to the current number.

Already agreed in the issue: the new fields sit next to the current number first; the clock is the release date, or first-seen, plus the deferral; a late approval does not move the deadline; "pending since" gets its own column; the state is stored and not computed on each request.

## 2. What a device's state means

Each device is judged in two groups: **OS** (`microsoft`, `apple`, `linux`) and **third-party** (`third_party`, `custom`).

Each pending patch goes through `judgeOutstandingPatches` (`services/patchEligibility.ts`), with superseded patches left out, and is counted as follows:

| Evaluator result | Counts as |
|---|---|
| eligible | **expected** |
| `awaiting_manual_approval` | **awaiting a decision** |
| `no_ring_resolved`, `ring_reference_invalid` | nothing: the device is **not measured** (below) |
| any other reason: declined, deferred by a person, held by the ring's deferral, blocked, held version, vendor lane, per-user install, waiting for the device's report | **exception**, counted by reason |

Only expected patches affect the state:

| State | Meaning | Compliant |
|---|---|---|
| Up to date | no expected patch is pending | yes |
| Within deadline | expected patches pending, none past its due date | yes |
| Overdue | at least one expected patch past its due date | no |
| No recent data | no scan of the group within the limit in section 5 | no |

The device's own state is the worst of its measured groups, in the order: no recent data, overdue, within deadline, up to date.

**Not measured.** Three cases would otherwise score a perfect 100%:

- the device has no usable ring, so there are no rules to measure it against. This covers both groups. A device whose ring only waits for manual approval does have rules and is measured;
- the patch policy does not cover the group. The default policy source is OS only, so every third-party patch is `blocked_by_source`;
- the device has never scanned the group, as on Linux, which has no third-party provider.

Such a device is left out of that group's percentage and shown as "N devices not measured", with the reason. A device with neither group measured is left out of the device percentage too, as devices that never sent a scan are today (#15244).

**Awaiting a decision** is always shown beside the percentage, as a number of patches and of devices. Without it, leaving patches unapproved would look like progress.

## 3. The due date

`due = start + deferral + deadline`

- **Start:** the patch's release date on this device, or `pending_since` when it has none. A row that went from installed back to pending uses `pending_since` in both cases. Otherwise an old update that was removed would be overdue the moment it returns.
- **Deferral:** the one the evaluator applies to that patch: the category rule's own value, else the ring's auto-approve value (the third-party one where it is set), else the ring's `deferral_days`. This also holds for a patch approved by hand, so an early or late approval moves nothing.
- **Deferred by a person:** the patch is an exception until the deferral ends (#15246). From then on it is due at the end of that deferral plus the deadline, or on its normal due date if that is later. Otherwise it would be overdue the moment it may be installed.

The end of a deferral is read from `patch_approvals.defer_until`, which stays on the row after the date has passed. An approval of the same scope writes over that row and clears the date today. It has to keep the end of the deferral it replaces: the chosen date, or the time of the approval when that comes first or no date was set. The evaluator reads `defer_until` only on `deferred` rows, so its decisions do not change.
- **Deadline:** the ring's `deadline_days`. With none set, an expected patch is due when its deferral ends.

The deferral choice is inside `decidePatchApproval` today. It moves to a small function that both callers use, so the due date cannot drift from the hold.

### `device_patches.pending_since`

A nullable timestamp, set in the scan ingest (`routes/agents/patches.ts`):

- **Pending report:** set if empty, otherwise kept.
- **Row becomes `installed`:** cleared.
- **Row becomes `missing`:** kept.

The last rule matters. Every scan first marks the pending rows `missing` and then writes the reported ones back as `pending`, so clearing on `missing` would restart every clock on every scan. A row that really went away is deleted after seven days by the existing tombstone cleanup, and starts again if it returns.

The migration fills it with `created_at` for the rows pending at that time.

**Third-party apps keep one row across versions.** If an app is updated and a newer version appears before the next scan, the row never leaves `pending`. The clock therefore also restarts when the device reports a newer `installed_version`. When only the offered version changes, the clock keeps running: the device is still behind.

## 4. The state table

`device_patch_compliance`, one row per device:

| Column | Meaning |
|---|---|
| `device_id` (primary key), `org_id` | composite foreign key to `devices(id, org_id)` |
| `ring_id` | the ring it was judged against; null when it has no usable one, which means not measured |
| `os_scanned_at`, `third_party_scanned_at` | last successful scan of each group |
| `os_covered`, `third_party_covered` | whether the patch policy covers the group |
| `os_expected`, `third_party_expected` | number of expected patches |
| `os_due_at`, `third_party_due_at` | earliest due date among them |
| `os_awaiting`, `third_party_awaiting` | number of patches awaiting a decision |
| `exceptions` | count by group and reason (`jsonb`) |
| `evaluated_at`, `next_evaluation_at` | when it was judged, and when it must be judged again |
| `dirty_at`, `dirty_seq` | a change is waiting to be judged |

**The table stores dates, not the state.** The four states come from one SQL expression over these dates and `now()`. A deadline that passes, or data that gets old, therefore shows at once, without waiting for a job.

**Why the scan dates live here.** `devices.last_patch_scan_at` (#15253) gives the date of the last full scan that covered the operating system's own updates, and `os_scanned_at` is set with it. It says nothing about the third-party group, and an older agent that finds nothing never sets it. The newest `device_patches.last_checked_at` is not enough either: a scan that finds nothing touches no row, and an install result can touch one without a scan.

**Tenancy:** a direct `org_id` table with row-level security in the same migration, registered in the cascade, merge and export lists that `docs/agents/tenancy-rls.md` asks for. When a device moves to another organization its row moves too, and is marked for a new evaluation.

## 5. "No recent data"

**Limit: 10 days, as a constant.** Agents scan every 24 hours by default, and the interval can be set up to 7 days. Ten days is the longest interval plus some slack, so a healthy device never crosses it.

The date is kept per group and follows the coverage the agent already sends: a scan in which winget could not run updates the OS date only. An agent too old to send coverage updates both on a full scan.

**Older agents.** Since #15253 the agent reports a scan that finds nothing, so an up to date Linux device keeps a fresh date. An agent without that change does not, and such a device becomes "no recent data" after 10 days, until its agent is updated. That is accurate, but it can surprise, so the docs should say it.

## 6. When the state is refreshed

| Event | Rows marked |
|---|---|
| A patch scan or an installed report arrives | that device |
| A patch is approved, declined, deferred or reset | the partner's devices where that patch is pending |
| A version hold is added, changed or released | the partner's devices where that package is pending |
| A ring is edited, disabled or deleted | devices whose `ring_id` is that ring |
| A patch policy, its ring link or its assignments change | devices of the organization, or of the partner for a partner-wide policy |
| A deferral ends, the ring's or a person's | that device, through `next_evaluation_at` |
| Every 24 hours | every device, through `next_evaluation_at` |

The daily pass covers everything not listed, such as a change of site, group or role, or a vendor lane that takes over or gives back a class of updates. Those can be up to a day late.

**Marking is cheap, judging is not.** An event only sets `dirty_at` and raises `dirty_seq`, in the same transaction as the change. A worker picks up due rows, waits a short time so that a bulk approval is judged once, and clears `dirty_at` only if `dirty_seq` has not moved. `jobs/topologyPresenceWorker.ts` already works this way, including the back-off for a row that keeps failing.

**Judging is done in batches.** Devices are grouped by the patch policy that wins for them (`resolvePatchPolicyWinnersForDevices`), so policies, rings, approvals, holds and vendor lanes are read once per batch and not once per device. `services/ringHeldIndefinitely.ts` does the same over the same evaluator.

**First run.** The worker creates missing rows a few at a time and takes the scan dates from `devices.last_patch_scan_at` and the newest `last_checked_at` of each group, whichever is later. Until a device has been judged it is reported as "being calculated", not as non-compliant.

**Lock order.** One approval can mark thousands of rows while scans write the same ones.

- **Order:** a transaction takes its other locks first and the rows of this table last. When it marks more than one device, it locks them in the order of `device_id` (`SELECT … ORDER BY device_id FOR NO KEY UPDATE`, then the `UPDATE`). Every writer of several rows uses that one function.
- **Short:** marking is the last statement before the commit, for an approval as well as for a scan. It only sets `dirty_at` and `dirty_seq`. Which devices are affected is worked out before it, without locks.
- **Worker:** it claims due rows with `SKIP LOCKED` in a transaction of its own, judges without holding any lock, and writes the results in small batches in the same order.

## 7. API

`GET /patches/compliance` keeps every field it has and gains one object:

```json
"ringCompliance": {
  "devices": { "total": 67, "upToDate": 20, "withinDeadline": 31, "overdue": 12, "noRecentData": 4, "notMeasured": 0, "calculating": 0 },
  "notMeasuredReasons": { "noUsableRing": 0, "notCovered": 0, "neverScanned": 0 },
  "percent": 76,
  "os": { "percent": 80, "measured": 67, "notMeasured": 0 },
  "thirdParty": { "percent": 65, "measured": 43, "notMeasured": 24 },
  "awaitingDecision": { "patches": 120, "devices": 35 },
  "exceptions": { "held_by_deferral": 14, "explicitly_declined": 3 },
  "pendingReboot": 6
}
```

- `percent` is (up to date + within deadline) / all measured devices, rounded down, so 100 always means every measured device.
- `notMeasuredReasons` counts each device of `notMeasured` once, under the first reason that applies in that order.
- It uses the same devices as the rest of the response, including the caller's organization and site limits. A `ringId` filter uses the stored `ring_id`.
- With a `severity` or `source` filter the object is left out, because the state is about the whole device.
- Each device in the list gains its state, its earliest due date and its "awaiting" count. A new `ringState` filter narrows the list.

The request reads one small row per device and never runs the evaluator, so it adds little to a page that has already hit query timeouts (#14489).

## 8. Exports and other places that report compliance

There are already several definitions. This table says what happens to each:

| Where | How it counts today | Change |
|---|---|---|
| Patches page and dashboard card | scanned devices with no pending patch | both numbers shown, the new one labelled "Against ring deadlines" |
| Compliance CSV (`jobs/patchComplianceReportWorker.ts`) | installed / rows in every status, stale `missing` rows included | current lines keep their names, order and values; the new ones are added at the end |
| `GET /update-rings/:id/compliance` | installed / all rows, for patches approved by hand | gains the same `ringCompliance` object |
| `manage_patches` AI tool | scanned devices with no `pending` row | gains the same object |
| Device Patches tab | percentage of patches installed | gains the device's state and due date |
| Security posture score, and the patch compliance monitor that reads it | installed critical and important patches | none here; separate issue |
| General compliance report (`reportGenerationService.ts`) | devices seen in the last 7 days | none; it is not about patches |

New CSV lines: `ring_devices_total`, `ring_up_to_date`, `ring_within_deadline`, `ring_overdue`, `ring_no_recent_data`, `ring_not_measured`, `ring_compliance_percent`, `ring_os_percent`, `ring_third_party_percent` and `ring_awaiting_decision`. As in the API, they are left out of a report filtered by severity or source.

The Export button also sends the selected ring, but the report route does not accept one and drops it, so the file covers the whole organization. The new lines would make that easier to misread. It is fixed in the same PR as the export change.

## 9. Wording

- Ring form: the deadline becomes "days to install after the hold ends, counted from the release date", with a note that it measures compliance and does not force an install.
- `manage_update_rings` AI tool: it says "Days after approval before forced install", and nothing forces an install today.
- Docs: one section on the four states, the due date and what is left out.

## 10. Tests

- Every evaluator reason is placed in the table of section 2. A new reason does not compile until it is placed.
- Due dates: with and without a release date, each kind of deferral, no deadline, a late manual approval, a patch that returns after being installed.
- `pending_since` over real scans: repeated scans keep it, an install clears it, a failed provider keeps it, a new third-party version behaves as in section 3.
- Each event in section 6 marks the right devices and no others, for partner, organization and site-limited callers.
- A change that arrives while a device is being judged is not lost.
- Batch and single-device evaluation agree for the same device.
- An approval for many devices and scans of the same devices at the same time do not deadlock.
- A device without a usable ring is not measured; one whose ring waits for manual approval is.
- A patch is not overdue when its deferral ends, also when an approval ended or followed the deferral.
- Row-level security, device move, organization merge, export and erasure.

## 11. Rollout

1. `pending_since` and the scan ingest.
2. The table, the worker and the refresh triggers.
3. The API fields, the ring route and the AI tool.
4. The Patches page, the dashboard card, the device tab, the wording and the docs.
5. The CSV export.
6. Later, with a line in the release notes: the new number becomes the main one.

Steps 1 and 2 change nothing that users see, so the stored state can be checked on real fleets before it is shown.

## 12. Decisions on the open questions

Answered in the review of this spec (#15273).

1. **"No recent data"** starts after 10 days, and a constant is enough for now.
2. **A group the policy does not cover** is left out of that group's percentage, and the count is shown.
3. **A newer installed version** of a third-party app restarts the clock.
4. **A device with no usable ring** is not measured, with that reason. A device whose ring only waits for manual approval stays as in section 2, with the count beside it.
5. **Up to a day of delay** is acceptable for the changes that only the daily pass picks up.
6. **When a person's deferral ends,** the deadline counts from the end of the deferral.
