---
title: Stale alerts for offline devices, and a bulk resolve for them
status: Approved
date: 2026-12-24
issues: "#13532 (this spec)"
related: "#13081, #13411, #12662"
---

# Stale alerts for offline devices, and a bulk resolve for them

## 1. Problem

An alert raised on a device stays open and looks current after the device goes offline. The per-device alert sweep (`jobs/alertWorker.ts`) takes only `online` devices, so nothing checks the condition again until the device returns.

This design marks those alerts as stale without resolving them, and adds a bulk action to resolve them.

## 2. What counts as stale

An alert is stale when all of these hold:

- it is open (`active` or `acknowledged`);
- it belongs to a device whose status is `offline`;
- its rule comes from a monitor of a kind that only the per-device sweep evaluates.

These are **not** stale while the device is offline:

- the "device offline" alert, which is about the device being away;
- alerts of a composite monitor with a "device offline" condition among its children, for the same reason;
- `network_check` and `disk_runway` alerts: other passes evaluate those, for offline devices too;
- alerts with no monitor behind them, such as warranty, patch and policy alerts and recurrence escalations: the sweep does not re-evaluate them even for an online device;
- alerts owned by something other than a device, such as a topology site or a backup workload.

Anything unknown counts as not stale, which is the safe side for a bulk resolve.

One table says which pass evaluates each monitor kind. The sweep's own rule selection and the stale rule both read it, so they cannot disagree. A new kind does not compile until it is in the table.

## 3. Decisions

**Threshold: the device's own offline status.** The sweep already follows that status. A separate setting would describe a time when the two disagree.

**Derived, not stored.** Staleness comes from the device's status, and the time shown from `last_seen_at`. There is no migration and nothing to keep in step, and the marker clears by itself. `last_seen_at` is close to the last evaluation but not the same instant, so the text says "Device offline since …" and never "last evaluated at …".

**When the device returns,** the marker goes away before the first sweep has run. For up to one sweep the alert looks current without having been checked again. We accept that: the sweep runs every minute, and closing the gap needs a stored field.

**Notifications, escalations and SLA timers do not change.** Pausing them could silence a real problem on a server that went down because of it. Pausing can come later as an opt-in setting.

**Totals still count stale alerts.** `GET /alerts/summary` gains a separate stale count, so the page can say "12 open, 4 on offline devices". Leaving them out would lower the number with nothing fixed.

## 4. API

| Route | Change |
|---|---|
| `GET /alerts` | each row gains `stale` and `deviceOfflineSince`; new filter `stale=true\|false` |
| `GET /alerts/:id` | the same two fields |
| `GET /alerts/summary` | gains `stale`, counted over open alerts |
| `POST /alerts/bulk` | optional `onlyIfStale: true`, for `resolve` only |

All four use one SQL condition.

With `onlyIfStale`, the condition is part of the `UPDATE` itself. An alert whose device came back after the list was read stays open, counts in `skipped` and is listed in a new `notStaleIds`. The device row is not locked, because that would hold up heartbeats, so a heartbeat committed after the statement starts is not seen.

Organization and site access are those of the existing routes.

## 5. Web

- A "Device offline" badge with the time, on the alert row and in the detail.
- A "Not checked while offline" filter on the Alerts page, kept in the URL, and "N on offline devices" in the summary, which sets that filter.
- With the filter on, Resolve asks first and sends `onlyIfStale`. The result says how many alerts were no longer stale.

**What the confirmation has to say.** Resolving does not hide a problem that is still there. `evaluateDeviceAlerts` calls `createAlert` on every evaluation that breaches, so a condition that is still true alerts again on the first sweep after the rule's cooldown. Event-based monitors differ: they do not alert twice for the same past events, only when it happens again. The text covers both cases.

## 6. Tests

- The stale rule for every monitor kind, owner kind and device status, on real Postgres.
- The list, the filter, the summary and the detail agree for partner, organization and site-restricted callers.
- A device that returns between the list and the write keeps its alert.
- After a resolve, a condition that is still true raises a new alert once the cooldown has passed.

## 7. Rollout

Two PRs and no migration: the API, then the web page and the docs.

## 8. Decisions on the open questions

Answered in the review of this spec (#15268).

1. **Notifications, escalations and SLA timers** stay unchanged in the first version.
2. **Only the `offline` status counts.** The sweep also skips devices in maintenance, but that is a state someone chose. Decommissioned devices are left out too.
3. **Alerts with no monitor behind them** are never stale.
4. **The filter is called "Not checked while offline".** "Stale" does not say why, and "Device offline" would suggest that the offline alert itself is included. The API keeps `stale`.
