---
title: Chassis health — in-band fan, power, thermal and system-board health for servers
status: draft (2026-11-30); not yet approved; advisor quorum NOT yet run (§12)
date: 2026-11-30
origin: owner request 2026-11-30 ("if the Dell warning light is flashing for any reason on the device, we get something in Breeze too")
related: "2026-09-23 hardware-raid-monitoring-design (parent; its §2 defers chassis sensors to a follow-on, and its §8 component table was built to take them); #12928 (omreport CRLF fix, the storage half of the same field report)"
tracking_issue: none yet
follow_on_spec: BMC out-of-band health (Redfish / SNMP), per-probe sensor readings, hardware event log ingestion
---

# Chassis health

## 1. Product intent

A technician looking at a server in Breeze should see the same "something is wrong
with this box" signal the amber front-panel light gives someone standing in the rack
room, and get an alert for it.

The front-panel health light on a server is a rollup of two things: **storage health**
and **chassis health**. Breeze already collects the first (controllers, arrays, disks,
cache batteries). It collects nothing for the second. This spec adds it.

The field report that prompted this: a PowerEdge T150 with the health light amber.
The cause there was a storage item (a battery reported Missing) that the agent dropped
because of a parser bug, fixed separately in #12928. Its chassis rollup was all OK. So
this spec is not what would have caught that case; it closes the other half, where a
fan, power supply, temperature, voltage, DIMM or the system-board battery is the cause.

## 2. Scope

**In (v1)**
- One new component type, `chassis`, holding one row per chassis **subsystem**: fans,
  power supplies, temperatures, voltages, memory, processors, intrusion, system
  batteries, hardware log.
- One in-band source: Dell OMSA (`omreport chassis`), Windows and Linux.
- Device rollup, one built-in monitor, a Chassis card on the device Hardware tab.

**Out (v1), in rough priority order for later**
- IPMI and `racadm` chassis sources (no OMSA required). See §10.
- HPE (`hpasmcli` / iLO) and Lenovo (XClarity) equivalents.
- Per-probe rows and readings (each fan's RPM, each temperature in °C).
- Hardware event log (SEL / ESM log) ingestion as events.
- Out-of-band Redfish / SNMP polling of the BMC (the parent spec's §8.5 follow-on).

## 3. Decisions

| # | Decision | Why |
|---|---|---|
| C1 | New component type `chassis`, not a reuse of `enclosure` or `bmc`. | `enclosure` is a storage enclosure parented to a controller and only rendered as a count on the controller card. `bmc` is informational: excluded from the rollup, the alert filter and the portal. Neither can carry alertable chassis health without changing what they mean today. |
| C2 | v1 rows are **subsystem rollups**, not individual probes. | The goal is "is the box unhealthy and roughly why". OMSA already computes the per-subsystem severity, so one cheap command yields about nine rows per server. Per-probe rows multiply row count and parser surface for detail nobody asked for yet. The key scheme (§4) leaves room for them. |
| C3 | Chassis collection is its own source kind, `omreport_chassis`, not extra commands on the existing `omreport` source. | Three existing rules are keyed by source kind and would each misfire: the whole `omreport` source is superseded when any Broadcom CLI is present (correct for storage, wrong for chassis); staleness is applied per source; ingest rejects a snapshot listing a source twice. |
| C4 | Chassis rows count toward the device hardware rollup and are alertable. | That is the product intent. `bmc` and `collector` stay excluded. |
| C5 | Chassis rows are hidden from the customer portal in v1. | The portal read model shows every type not explicitly excluded. "Voltages: degraded" is technician-facing; exposing it to end customers is a separate product call. |
| C6 | The agent must not lose storage health against a server that does not know `chassis`. | Today an unknown component type makes the server reject the **entire** snapshot (422) and the agent drops it without retry. A newer agent against an older self-hosted server would lose all hardware health. See §7. |
| C7 | No new tables or columns. | Rows go in `device_hardware_components`. No tenancy shape, cascade, merge or export-policy registration changes; the enum additions need none. |

## 4. Data model

**Component type:** `chassis` added to `hardware_component_type`.

**Source:** `omreport_chassis` added to `hardware_source` and to the RAID-tier source
list (10-minute default cadence; freshness goes unknown after 3 intervals, same as
storage).

**Rows:** one per subsystem OMSA reports.

| Field | Value |
|---|---|
| `component_key` | `chassis:<subsystem>` e.g. `chassis:fans`, `chassis:power_supplies`. Per-probe rows later would be `chassis:fans:<index>` with `parent_key = chassis:fans`. |
| `parent_key` | null |
| `name` | Human label ("Fans", "Power supplies") |
| `state` | `ok` \| `degraded` \| `failed` \| `unknown` |
| `state_detail` | The vendor severity text as reported |
| `attributes` | `{ subsystem: "<slug>" }` |

**Subsystem slugs (closed list):** `fans`, `power_supplies`, `temperatures`,
`voltages`, `memory`, `processors`, `intrusion`, `batteries`, `hardware_log`. An
unrecognised OMSA component name is reported as a source warning and not turned into a
row, so a new OMSA version cannot mint arbitrary keys.

**State and health mapping**

| OMSA severity | `state` | Health |
|---|---|---|
| Ok | `ok` | ok |
| Non-Critical | `degraded` | warning |
| Critical, Non-Recoverable | `failed` | critical |
| Unknown, anything else | `unknown` | unknown |

`intrusion` is capped at warning: an open chassis lid is worth knowing about and is not
a hardware failure.

## 5. Agent

- New source `omreport_chassis` in `agent/internal/collectors/hwhealth`, reusing the
  existing `cliSource` runner, tool lookup and well-known OMSA directories.
- One command: `omreport chassis -fmt ssv`. It returns a `SEVERITY;COMPONENT` table
  under a "Main System Chassis" heading. Timeout 60 s, the same as `omreport`.
- The parser accepts exactly that two-column table. Output with no recognisable table
  is incomplete, never "all OK".
- Not subject to Broadcom supersede. Has its own circuit breaker (keyed by kind).
- Regression fixture: the real T150 capture from the 2026-11-30 field report, fed
  through `Collect` with CRLF line endings (the class of bug #12928 fixed).

## 6. Server

- **Shared constants:** add `chassis` to `HARDWARE_COMPONENT_TYPES` and
  `AGENT_REPORTABLE_COMPONENT_TYPES`; its states and health map; `omreport_chassis` to
  `HARDWARE_SOURCES` and `RAID_TIER_SOURCES`.
- **Ingest:** no logic change; the rollup already includes every type except `bmc` and
  `collector`. The intrusion cap is applied in `deriveHardwareHealth`.
- **Monitors:** add `chassis` to the component-type filter list; new built-in monitor
  `chassis_problem` (warning at `degraded`, critical at `failed`, same streak and
  cooldown shape as `cache_battery_problem`); bump `BUILT_IN_MONITORS_VERSION` to 6.
- **Alert titles:** label "Chassis"; the title names the subsystem, e.g. "Chassis:
  Power supplies degraded".
- **Portal:** add `chassis` to the excluded types (C5).
- **AI tool:** widen the `get_device_hardware_health` description and search hint to
  mention fans, power and temperature.
- **Migrations:** two `ALTER TYPE … ADD VALUE IF NOT EXISTS` statements, in a file that
  does not use the new values, per existing practice.

## 7. Version skew (C6)

Rollout order is server first, then agents. That covers hosted. It does not cover a
self-hoster who updates agents before the server, so two changes ship with this work:

1. **Agent fallback.** On a 422 `invalid_snapshot`, the agent resends the same snapshot
   with `chassis` components and the `omreport_chassis` source removed, and suppresses
   chassis collection for 24 hours. Storage health keeps flowing.
2. **Server tolerance, forward-looking.** Ingest drops components whose type it does
   not know and records a source warning, instead of rejecting the snapshot. This does
   nothing for servers already deployed; it stops the next new type from needing the
   same fallback.

## 8. Web

- New **Chassis** card on the device Hardware tab: one line per subsystem with its
  health, worst first. The current section renders only controller-parented rows, so
  without this card chassis rows would be collected and alerted on but invisible.
- Component-type option "Chassis" in the monitor condition fields.
- New strings in all 8 locales.
- The device-list hardware tooltip prints raw summary keys today; chassis counts will
  appear there as `chassis:warning`. Acceptable for v1, noted.

## 9. Waves

| Wave | Content | Ships in |
|---|---|---|
| W01 | Shared constants, migrations, ingest tolerance (§7.2), monitor + alert label, portal exclusion, AI tool text, docs | API |
| W02 | Chassis card, monitor option, locales | Web |
| W03 | `omreport_chassis` source, 422 fallback (§7.1), fixtures | Agent |

W03 must not release before W01 is deployed to hosted.

## 10. Later sources (not designed here)

Servers without OMSA get nothing from v1. The likely next sources, each its own kind:

- **IPMI** via `ipmitool sdr` / `chassis status` where installed. Widest vendor reach.
- **`racadm getsensorinfo`** on Dell hosts with iDRAC tools but no OMSA. The existing
  `racadm` kind is gated to once per 24 hours for BMC facts, so sensors need their own
  kind and cadence.

## 11. Open questions

1. **Portal visibility (C5).** Hidden in v1 is the proposal. Confirm.
2. **Is the subsystem rollup enough, or is "which fan" needed on day one?** The
   proposal is rollup only (C2).
3. **Does OMSA expose the same table on Linux and on older OMSA versions?** The only
   capture in hand is one Windows T150. A Linux capture and one from an older
   generation (R7x0 or earlier) are needed before W03.
4. **Hardware log.** OMSA includes "Hardware Log" in the rollup, which goes
   Non-Critical when the log is merely filling up. Keep it as a warning, or leave it
   out as noise?
5. **Intrusion cap.** Warning is the proposal. Some customers may want it ignored
   entirely on tower servers in offices.

## 12. Review status

- Advisor quorum (independent second opinion on C1, C3 and §7, which touch the agent
  wire contract) has **not** been run.
- No code has been written. Touchpoint list was taken from a read of current `main`.
