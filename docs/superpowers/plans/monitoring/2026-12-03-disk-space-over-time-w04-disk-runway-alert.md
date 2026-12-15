# Disk Space Over Time W04: the `disk_runway` monitor kind

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A technician attaches a "projected to fill within N days" monitor through the monitoring configuration policy (one org or partner-wide). After each nightly forecast it raises one alert per volume, such as "D: on SERVER01 is projected to fill within 30 days" (as shipped; this plan first proposed "in 21 days"). The alert closes once the projection is more than N + 7 days out or the trend stops, when the monitor's auto-resolve is on.

**Architecture:** `disk_runway` is a server-evaluated *subject* monitor kind, with one subject per volume. It mirrors `container_image_currency`: its condition handler reads the forecast columns W03a stores on `device_volumes` (C4). It runs only on a path that does not depend on the device being online, which mirrors the `network_check` sweep. The C4 hook enqueues one `evaluate-disk-runway` alert-worker job per org. That job:

1. decides whether the org has a `disk_runway` monitor at all;
2. retires open alerts whose volume no longer has a forecast;
3. picks the candidate devices in one set-based read;
4. runs the ordinary monitor pipeline (`getApplicableRules` → subject path → `createAlert` / `resolveAlert`) for each candidate in a new `disk_runway` evaluation mode;
5. drains the subject outbox after commit.

The minute-by-minute device sweep skips this kind but counts it as evaluated.

**Tech stack:** Hono/TypeScript API, Drizzle on PostgreSQL with forced RLS, BullMQ, Zod (`@breeze/shared`), Astro + React web, Vitest (unit and real-Postgres integration).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md`: §9 "Alert", §10.3, §3 anti-goal "Alert noise", and §14 (alert plumbing left to the builder).
**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. C3, C4 and C7 are binding, and the names below are used exactly as written there. Depends on W03a only.

## Global Constraints

- Kind `disk_runway`. Condition `{ withinDays: number }`: an integer from 1 to 365, default 30, strict object (C7). Only `withinDays` can be overridden.
- **Fires** for a volume only when all of these hold: `forecast_state = 'growing'`, `forecast_uses_estimated = false`, and `projected_full_on − forecast_computed_for ≤ withinDays` in UTC days.
- **Recovers** when the state is anything other than `growing`, or when the projection is more than `withinDays + 7` days out.
- **Holds** (neither fires nor resolves) when the projection is between `withinDays + 1` and `withinDays + 7` days out, or when the forecast is growing but built on estimated history.
- **Retired** with `source_retired` when the volume's forecast is cleared (`forecast_state IS NULL`) or its catalog row is gone. Retirement does not depend on the auto-resolve setting. As shipped (#13090): also when the stored forecast is more than 7 days old (`DISK_RUNWAY_MAX_FORECAST_AGE_DAYS`); a forecast 1 to 7 days old is evaluated as stored.
- One alert per volume. `subject_key` = `device_volumes.volume_key` and `context.source` = `'disk_runway'`. The open-alert identity is `(rule_id, device_id, subject_key)`.
- Title `{{mountPoint}} on {{deviceName}} is projected to fill {{fillsIn}}`, where `fillsIn` is `in N days`, `in 1 day` or `today`. **As shipped (#13090) this changed:** an open alert's title is written once (the message is refreshed nightly, #13177), so a countdown would go stale. The title is `{{mountPoint}} on {{deviceName}} is projected to fill within {{withinDays}} days` and the message `{{ruleName}}: as of {{computedFor}}, {{mountPoint}} on {{deviceName}} is projected to fill around {{projectedFullOn}} (alert window {{withinDays}} days)` (`services/monitors/kinds/diskRunway.ts`). `fillsInPhrase` survives only in the subject description. The test expectations below that quote "in 21 days" titles predate this.
- **Opt-in.** Not in `BUILT_IN_MONITOR_DEFAULTS`. `BUILT_IN_MONITORS_VERSION` stays `6`.
- Never evaluated on the heartbeat or by the minute device sweep. It is evaluated only from the C4 hook, through the alert queue.
- No new table or column. Partner-wide reach comes from the existing `monitor_definitions` (org XOR partner) and configuration-policy resolution. Any org-level read of definitions uses `org_id = $org OR (org_id IS NULL AND partner_id = $orgPartner)`, never `eq(orgId)` alone. Alerts take the device's org.
- One migration, which adds the enum value only.
- Strings go in all eight locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`), translated rather than copied from English (`translationCoverage.test.ts` caps duplicates).
- No DB context is held across a Redis call or the outbox drain (#1105). `drainSubjectAlertOutbox` throws inside a context.

## Review Focus

These are the five conditions most likely to bite a user that the C7 test list would not catch. Each is pinned by a test in the task named.

1. **The minute device sweep must neither evaluate a `disk_runway` monitor nor close its episode.** If it is not counted as evaluated, `detachUnresolvedMonitors` closes the episode as `monitor_detached` every minute, with no visible error. → Task 4.
2. **An offline device whose forecast went `stale` still resolves.** The minute sweep never visits offline devices (`alertWorker.ts:280,315-316`), so only the nightly pass can close this alert. → Task 5.
3. **A maintenance window over 00:33 UTC.** No new alert opens, but a volume that recovered or was retired still closes (subject kinds evaluate recovery during maintenance, `alertService.ts:1401`). → Tasks 4 and 5.
4. **A projection on or before the computed day** (the volume is effectively full and still growing). It fires, and the title says "today", not "in 0 days" or "in -2 days". The message carries the absolute date, because an open alert's title is not refreshed on later nights (the dedupe at `alertService.ts:202-223` returns early). → Tasks 1 and 5.
5. **A catalog row deleted by retention while its alert is open.** The handler no longer reports that subject, so the subject path would leave the alert open forever. Retirement must close it as `source_retired`. → Task 5.

## Discovery (verified against `origin/main` 4c08afcbea, 2026-12-03)

### How a monitor kind is registered

| What | Where |
|---|---|
| Kind list, in pinned order | `packages/shared/src/validators/monitors.ts:26-47` `MONITOR_KINDS`. Order is pinned by `monitors.test.ts:17-41`, so append at the end. |
| Composite children | `:52-55` `SERVER_EVALUATED_MONITOR_KINDS`. Do **not** add `disk_runway`: it is root-only, like `container_image_currency`. |
| Authoring schema | `:80` `leafConditionSchemas`. `cert_expiry` already uses `{ withinDays: int 1..365 }` (`:123`). `.default()` precedent: `container_image_currency` (`:263-268`). `:269` `satisfies Record<Exclude<MonitorKind,'composite'>, …>` makes a missing schema a compile error. |
| Recovery-condition kinds | `:320` `RECOVERY_CONDITION_KINDS`. Not added, because this kind clears on its own rule. The API spec's `recoverySupported` must agree (`kinds/index.test.ts:57-60`). |
| Kind spec shape | `apps/api/src/services/monitors/kinds/types.ts:30-69`: `kind`, `conditionSchema`, `overridableKeys`, `defaultSeverity`, `toAlertCondition`, `titleTemplate`, `messageTemplate`, `alertCategory?`, `agentDelivered`, `recoverySupported?` |
| Kind registry | `kinds/index.ts:44-68` `MONITOR_KIND_SPECS: Record<MonitorKind, …>` (a compile error if missing). `:84-95` `applyOverrides` re-validates the merged condition (out of range → 400). |
| Simplest and closest kinds | `kinds/disk.ts` (threshold); `kinds/certExpiry.ts` (`withinDays`); `kinds/containerImageCurrency.ts:13-23` (server-evaluated subject kind) |
| Condition handler registry | `services/alertConditions/registry.ts:10-16` `ConditionHandler`. Registered at `alertConditions/index.ts:35,56`, type re-exported at `:65`. Condition interface and union at `alertConditions/types.ts:205-230`. `SubjectEvidence` / `SubjectStatus` at `:177-184`. |
| Subject kinds | `services/monitors/subjectMonitorKinds.ts:14`. Read by maintenance (`alertService.ts:1374-1375,1401`) and escalation staging (`subjectAlertOutbox.ts:332-339`). |
| Enum | `apps/api/src/db/schema/monitorDefinitions.ts:34-66` `monitorKindEnum` |
| Enum migration | Precedent `apps/api/migrations/2026-12-26-180000-container-image-currency-monitor.sql:11-18`. `ALTER TYPE … ADD VALUE IF NOT EXISTS` runs inside the transaction `autoMigrate` wraps each file in. Postgres 12+ allows that as long as the new value is not used in the same transaction, so one file is enough. It writes no rows, so no `breeze.scope` line is needed (README "Content rules"). |
| Templates | They are compiled into the managed `alert_templates` row and interpolated with `interpolateAlertTemplate` (`packages/shared/src/utils/alertTemplate.ts:35`) over the subject context built at `services/alertSubjects.ts:51-63`. `deviceName` there is `displayName \|\| hostname`. |
| Built-ins | `services/monitors/builtInMonitors.ts:45` (version 6) and `:92` `BUILT_IN_MONITOR_DEFAULTS`. W04 adds nothing to them. |

### How a non-heartbeat, per-volume alert opens and closes

- **Every monitor kind is evaluated by the minute device sweep today.** That includes the server-evaluated `container_image_currency` and `cert_expiry`. The path is `evaluateDeviceAlerts` (`alertService.ts:1278`), run from the `evaluate-device` job (`jobs/alertWorker.ts:169-185`). `processEvaluateAll` enqueues that job every 60 s (`:540-550`), and only for devices that are online and were seen in the last 5 minutes (`:280, :315-316`). So mirroring `container_image_currency` as it stands would evaluate `disk_runway` every minute, for online devices only.
- **The precedent for a different trigger is `network_check`** (#6353):
  - `DeviceEvaluationMode` is defined at `alertService.ts:1270-1272`.
  - The device sweep skips a `network_check` rule but still adds it to `evaluatedMonitorIds` (`:1408-1414`). Otherwise `detachUnresolvedMonitors` (`:1688-1716`) would close its episode as `monitor_detached`; `episodeService.ts:389-419` closes the episode only and never the alert.
  - `evaluateNetworkCheckAlertsForDevice` is at `:1287-1295`.
  - The org sweep is `services/monitors/networkCheckAlertSweep.ts:103`. Its ownership rule, org OR (org_id NULL AND partner = org's partner), is at `:127-129`.
  - Its job is `evaluate-network-checks` (`alertWorker.ts:188-191, 429-468`).

  W04 copies this shape.
- **Subject path.** `evaluateRuleForDevice` branches on `result.subjects !== undefined` (`alertService.ts:1506`). It takes an advisory lock and calls `evaluateSubjectAlerts` (`alertSubjects.ts:41-93`):
  - A `breaching` subject goes to `createAlert({ subjectKey })`. Cooldown is checked at `alertService.ts:196-200`. Open alerts are deduplicated across `active`, `acknowledged` and `suppressed` (`:202-223`), backed by the unique index `alerts_open_rule_device_subject_uidx` on `(rule_id, device_id, COALESCE(subject_key,''))` (`db/schema/alerts.ts:206-207`).
  - A `recovered` subject goes to `resolveAlert(…, 'condition_cleared')`, but **only if** the alert's lifecycle snapshot has `autoResolve` on and the alert does not have `requiresHuman` set (`alertSubjects.ts:84-86`).
  - An `unknown` subject holds.
  - A subject missing from the evidence is never touched.
- **Several subjects on one device.** Container images use `repository:tag` (`handlers/containerImageCurrency.ts:33-35`, statuses `:89-133`); hardware uses component keys. W04 keys on `volume_key`, which is already unique per device (C1 `device_volumes_device_key_uq`).
- **Retirement precedent.** `services/workloads/retire.ts:18-38`: in one transaction it calls `resolveAlert(id, note, undefined, true, 'source_retired')` and then `stageRetiredSubjectResolution(id)` (`hardwareHealth/retirementOutbox.ts:29`), scoped by `context->>'source'`. Publication happens after commit through `drainSubjectAlertOutbox` (`subjectAlertOutbox.ts:87-104`), which also runs fleet-wide every minute (`alertWorker.ts:239-245`), so a lost drain is retried.
- **Re-arm lifecycle.** Values resolve monitor → org → partner → built-in (`packages/shared/src/utils/alertLifecycle.ts:38-43`). The built-in value has **`autoResolve: false`**. `new_evidence` re-arm applies to evidence leaves only, and subject kinds are excluded at `alertService.ts:1374`. So for this kind, re-arm means the cooldown per `rule:device:subject`, plus `autoResolve`. Built-in monitors are created with `autoResolve: true` (`builtInMonitors.ts:339`). The editor creates a monitor with `autoResolve: null`, which inherits (`MonitorEditor.tsx:203`). See Contract notes.
- **The built-in alert source resolver spec** is a draft. `services/alertLifecycle/sourceRegistry.ts`, `resolveSourcedAlerts` and `refreshOpenSourcedAlert` do not exist (checked by grep), so there is nothing to register. Monitor-engine alerts are outside that spec anyway.

### Effective policy and partner-wide reach

- `getApplicableRules(deviceId)` (`alertService.ts:1082-1250`) takes its monitor-target rules from `resolveMonitorsForDevice` (`services/monitors/monitorResolver.ts:260-372`). That resolver already:
  - includes partner-wide policies (`org_id IS NULL AND partner_id = device org's partner`, `:362-363`);
  - includes partner-level assignments, except for Quick Support and holding orgs (`:336-341`);
  - applies the winning attachment's overrides.

  Partner-wide compiled rules are matched by `alertRuleOwnershipConditionForOrg` (`alertService.ts:1068`). W04 therefore adds no resolution code: it calls the pipeline per device.
- **There is no batch resolver.** `resolveMonitorsForDevice` works on one device, and `devicePolicySet.ts` states "A set is for ONE device". Per-org work is therefore:
  1. one gate read, which ends the job when the org and its partner have no enabled `disk_runway` definition and the org has no open `disk_runway` alert;
  2. one retirement read;
  3. one candidate read: devices with a volume that could breach (`growing`, not estimated, `projected_full_on ≤ forecast_computed_for + 365`), using the C4 partial index `(org_id, projected_full_on) WHERE forecast_state = 'growing'`, unioned with devices that have an open `disk_runway` alert;
  4. the per-device pipeline, for candidates only.

  This is not zero per-device queries. It is per-candidate rather than per-device, and orgs without the monitor cost one read.

### Web

- Kind picker: `apps/web/src/components/monitoring/MonitorEditor.tsx:985-995`. Kind change: `:540-545`. New monitor from hash: `:547-560`.
- Fields: `monitorKindFields.ts:12-31` (`KindField` has **no help-text property**), `:47` `MONITOR_KIND_FIELDS: Record<MonitorKind, …>`, `:332` `defaultConditionFor` (an exhaustive switch).
- Rendering: `MonitorConditionFields.tsx:145` (label) and `:286-299` (the number input renders `min` and `max`).
- The `monitoring:kinds.<kind>` label is also read by `alerts/delivery/DeliveryRuleSetPreview.tsx:46` and `RoutingRuleDrawer.tsx:95-97`.
- The policy's Monitors tab (`configurationPolicies/featureTabs/MonitorsTab.tsx:485-570`) edits only a `value` override, which never reaches `withinDays`. This is an existing gap shared with `cert_expiry` and is out of scope.
- Locale directories under `apps/web/src/locales/`: the eight listed above.

### Registry and contract tests that react to this wave

| Test | Reacts to | CI job |
|---|---|---|
| `packages/shared/src/validators/monitors.test.ts:17-41` | the exact `MONITOR_KINDS` list | test-shared |
| `apps/api/src/services/monitors/kinds/index.test.ts:6-60` | `SAMPLES` per kind; count `22`; each compiled condition validates through the handler registry; `recoverySupported` parity | Test API |
| `apps/api/src/routes/monitorDefinitions.test.ts:304-313` | count `22` and set equality with `MONITOR_KINDS` | Test API |
| `apps/api/src/services/aiToolsMonitors.describe.test.ts:71-113` | the tool enum and `describe` for every kind (passes on its own) | Test API |
| `apps/web/src/components/monitoring/monitorKindFields.test.ts:35-60,149-175` | field map, schema keys, default validates, `en` label resolves | test-web |
| `MonitorConditionFields.containerImageCurrency.test.tsx:21-26` | every kind has fields and a default | test-web |
| `apps/web/src/lib/i18n/localeParity.test.ts`, `translationCoverage.test.ts`, `src/locales/monitoringNoInternalWaveNames.test.ts` | the eight locales, duplicate caps, no wave names in copy | test-web |
| `apps/api/src/__tests__/parkedFanout.contract.test.ts` + `parkedFanoutModules.ts:29-30` | a new `services/` file with a `'quick_support'` literal or an ephemeral filter; guard count pinned | Test API (full run only) |
| `apps/api/src/__tests__/unassignedPoolVisibility.contract.test.ts:227` | pinned `EPHEMERAL_DISCOVERED_FILES` (91 today) | Test API (full run only) |
| `apps/api/src/db/autoMigrate.test.ts`, `migrationRlsScope.test.ts`, `scripts/check-migration-naming.sh` | the migration | Test API, Check Migrations |
| `apps/api/src/services/workerEntrypointClosure.contract.test.ts` | the import closure of the `volumeForecast` registry entry | Test API |
| `apps/api/src/jobs/alertWorker.test.ts:157-190` | one `vi.mock` per module the worker imports | Test API |

No audit resource type, route, table or column is added. No test enumerates registered condition types (`getRegisteredTypes` has no test caller).

### Not verified

- W03a's code is not in the tree. The names come from the index:
  - C4 columns and `onVolumeForecastsComputed`;
  - `jobs/volumeForecast.ts`;
  - the worker registry entry named `volumeForecast`;
  - W02a's `VolumeForecastState` from `@breeze/shared` (C3).

  Re-check each at the start of the wave.
- The Windows mount-point form. gopsutil is believed to report `D:`, but this was not checked; the title uses `mount_point` as stored.
- W03a's migration file name. W04's must sort after it.

## Contract notes (C4, C7)

- **C7 "resolves when…" depends on auto-resolve.** The pipeline closes a recovered subject only when the effective `autoResolve` is on (`alertSubjects.ts:84-86`). The built-in default is off (`alertLifecycle.ts:38-43`), and a new monitor inherits it (`MonitorEditor.tsx:203`). As written, a `disk_runway` monitor created in the editor on a partner that never turned auto-resolve on would never close on recovery. This plan:
  - implements the C7 recovery rule exactly;
  - closes on recovery through the normal auto-resolve setting, as every other monitor does;
  - retires cleared or missing forecasts regardless of that setting;
  - makes the editor pre-select auto-resolve **On** for a new `disk_runway` monitor (Task 3).

  **C7 wording (in the index since 2026-12-03; confirmed by the owner 2026-12-04, shipped as written):** "…it recovers when the projection is more than `withinDays + 7` days out or the state is no longer `growing`, and closes on recovery when the monitor's auto-resolve is on (the editor's default for this kind). A volume whose forecast is cleared or deleted is retired with `source_retired` regardless." The AI tool and the API keep `null` = inherit. Owner's answer (2026-12-04): yes to all of it. `disk_runway` closes on recovery only when the monitor's auto-resolve is on; the editor pre-selects On for a new monitor of this kind; a cleared or deleted forecast retires the alert with `source_retired` regardless; the API and the AI tool keep `null` = inherit.
- **C4 hook: three guarantees** W04 relies on, now stated in C4:
  1. The hook is called **after the org's forecast writes have committed, with no DB context held**. W04 enqueues to Redis, and the instrumented queue trips #1105 inside a context.
  2. It is called for **every org processed, including one with `computed: 0`**. An org whose forecasts were all cleared still needs its alerts retired.
  3. A handler that throws must not fail the forecast job. W04's handler never throws.

  If the owner answers differently on auto-resolve, Task 6 changes C7 in the index to match.

## File structure

| File | Action | Responsibility |
|---|---|---|
| `packages/shared/src/validators/monitors.ts` (+ `monitors.diskRunway.test.ts`, `monitors.test.ts`) | modify | kind and condition schema |
| `apps/api/src/services/monitors/diskRunway/rule.ts` (+ test) | create | pure status rule and wording |
| `apps/api/migrations/2027-02-03-<HHMMSS>-monitor-kind-disk-runway.sql` | create | enum value |
| `apps/api/src/db/schema/monitorDefinitions.ts` | modify | enum value |
| `apps/api/src/services/monitors/kinds/diskRunway.ts` (+ test), `kinds/index.ts`, `kinds/index.test.ts` | create/modify | kind spec |
| `apps/api/src/services/alertConditions/handlers/diskRunway.ts` (+ test), `alertConditions/index.ts`, `alertConditions/types.ts` | create/modify | per-volume handler |
| `apps/api/src/services/monitors/subjectMonitorKinds.ts`, `subjectAlertOutbox.ts:323` | modify | subject kind |
| `apps/api/src/services/alertService.ts` (+ `alertService.diskRunway.test.ts`) | modify | evaluation mode |
| `apps/api/src/services/monitors/diskRunway/orgSweep.ts` (+ test) | create | gate, retirement, candidates, per-device pass |
| `apps/api/src/services/monitors/diskRunway/forecastHook.ts` (+ test) | create | C4 hook → alert queue |
| `apps/api/src/jobs/alertWorker.ts` (+ test) | modify | `evaluate-disk-runway` job |
| `apps/api/src/services/workerRegistry.ts` | modify | register the hook where `volumeForecast` loads |
| `apps/api/src/__tests__/parkedFanoutModules.ts`, `unassignedPoolVisibility.contract.test.ts` | modify | contract pins |
| `apps/api/src/__tests__/integration/diskRunwayAlert.integration.test.ts` | create | real-Postgres proofs |
| `apps/web/src/components/monitoring/monitorKindFields.ts`, `MonitorConditionFields.tsx`, `MonitorEditor.tsx` (+ tests) | modify | editor field, hint, auto-resolve default |
| `apps/web/src/locales/*/monitoring.json` (8) | modify | three keys each |

---

### Task 1: Condition schema and the status rule

**Files:**
- Modify `packages/shared/src/validators/monitors.ts:26-47,80` and `monitors.test.ts:17-41`.
- Create `packages/shared/src/validators/monitors.diskRunway.test.ts`.
- Create `apps/api/src/services/monitors/diskRunway/rule.ts` and `rule.test.ts`.

**Interfaces:**
- Consumes: C3 `VolumeForecastState` (`@breeze/shared`).
- Produces:

```ts
// @breeze/shared
MONITOR_KINDS: [..., 'container_image_currency', 'disk_runway']
monitorConditionSchemas.disk_runway   // z.object({ withinDays: z.number().int().min(1).max(365).default(30) }).strict()

// apps/api/src/services/monitors/diskRunway/rule.ts
export const DISK_RUNWAY_RESOLVE_MARGIN_DAYS = 7;
export interface DiskRunwayForecastRow {
  forecastState: VolumeForecastState | null;
  projectedFullOn: string | null;       // YYYY-MM-DD
  forecastComputedFor: string | null;   // YYYY-MM-DD
  forecastUsesEstimated: boolean | null;
}
export function daysBetweenUtc(fromDay: string, toDay: string): number;
export function diskRunwayStatus(row: DiskRunwayForecastRow, withinDays: number):
  { status: SubjectStatus; daysUntilFull: number | null };
export function fillsInPhrase(daysUntilFull: number): string;   // 'today' | 'in 1 day' | 'in N days'
```

After this task, `apps/api` and `apps/web` fail to typecheck (`Record<MonitorKind, …>`) until Tasks 2 and 3. Do not push before Task 3.

- [ ] **Step 1: Write the failing tests.** `monitors.diskRunway.test.ts`:

```ts
it('accepts whole days 1..365, defaults to 30, and is strict', () => {
  const s = monitorConditionSchemas.disk_runway;
  expect(s.parse({})).toEqual({ withinDays: 30 });
  expect(s.parse({ withinDays: 1 })).toEqual({ withinDays: 1 });
  expect(s.parse({ withinDays: 365 })).toEqual({ withinDays: 365 });
  for (const bad of [0, 366, 30.5, -1, '30', null]) expect(s.safeParse({ withinDays: bad }).success).toBe(false);
  expect(s.safeParse({ withinDays: 30, extra: 1 }).success).toBe(false);
});
it('is root-only: never a composite child', () => {
  expect(SERVER_EVALUATED_MONITOR_KINDS).not.toContain('disk_runway');
  expect(compositeConditionSchema.safeParse({ match: 'any', children: [
    { kind: 'disk_runway', condition: { withinDays: 30 } }, { kind: 'cpu', condition: { operator: 'gt', value: 90 } }] }).success).toBe(false);
});
```

In `monitors.test.ts:17-41`, append `'disk_runway'` to the expected list.

In `rule.test.ts`, `row({ inDays })` builds a growing, non-estimated row computed for `2027-03-01` and projected `inDays` later:

```ts
it.each([
  ['at the threshold', { inDays: 30 }, 'breaching', 30],
  ['one day past', { inDays: 31 }, 'unknown', 31],
  ['inside the margin, N+3', { inDays: 33 }, 'unknown', 33],
  ['margin edge, N+7', { inDays: 37 }, 'unknown', 37],
  ['past the margin, N+8', { inDays: 38 }, 'recovered', 38],
  ['projected on the computed day', { inDays: 0 }, 'breaching', 0],
  ['projected before the computed day', { inDays: -2 }, 'breaching', -2],
  ['estimated history within N', { inDays: 10, forecastUsesEstimated: true }, 'unknown', 10],
  ['estimated history past N+7', { inDays: 60, forecastUsesEstimated: true }, 'recovered', 60],
])('%s', (_name, o, status, days) => expect(diskRunwayStatus(row(o), 30)).toEqual({ status, daysUntilFull: days }));
it.each(['variable', 'stable', 'stale', 'insufficient_history'] as const)('state %s never breaches and recovers', (s) =>
  expect(diskRunwayStatus(row({ forecastState: s, inDays: 5 }), 30).status).toBe('recovered'));
it('growing without a projected date or computed day holds', () => {
  expect(diskRunwayStatus(row({ projectedFullOn: null }), 30)).toEqual({ status: 'unknown', daysUntilFull: null });
  expect(diskRunwayStatus(row({ forecastComputedFor: null }), 30)).toEqual({ status: 'unknown', daysUntilFull: null });
});
it('fillsInPhrase', () => {
  expect([21, 1, 0, -2].map(fillsInPhrase)).toEqual(['in 21 days', 'in 1 day', 'today', 'today']);
});
it('counts UTC days across a month end', () => expect(daysBetweenUtc('2027-01-30', '2027-03-01')).toBe(30));
```

- [ ] **Step 2: Run them and see them fail.** `cd packages/shared && npx vitest run src/validators/monitors.diskRunway.test.ts src/validators/monitors.test.ts` and `cd apps/api && npx vitest run src/services/monitors/diskRunway/rule.test.ts`. Expected: FAIL, because the schema key and the module do not exist.
- [ ] **Step 3: Implement.**
  - Shared: append the kind with a one-line comment ("root-only, server-evaluated from the stored volume forecast") and add the schema. `SubjectStatus` comes from `apps/api/src/services/alertConditions/types.ts`.
  - `daysBetweenUtc` parses both days as UTC midnight.
  - The rule is the order in Global Constraints: not growing → recovered; dates missing → unknown; `> N+7` → recovered; estimated → unknown; `≤ N` → breaching; otherwise unknown.
- [ ] **Step 4: Run them and see them pass** (same commands). Expected: PASS.
- [ ] **Step 5: Commit** `feat(monitoring): disk_runway condition schema and status rule`.

### Task 2: Kind registration and the per-volume handler

**Files:**
- Create `apps/api/migrations/2027-02-03-<HHMMSS>-monitor-kind-disk-runway.sql`. The name must sort after W03a's migration; check with the README rule 3 snippet.
- Modify `apps/api/src/db/schema/monitorDefinitions.ts:63-66`.
- Create `services/monitors/kinds/diskRunway.ts` and `diskRunway.test.ts`.
- Modify `kinds/index.ts:27,67` and `kinds/index.test.ts:37-45`.
- Modify `alertConditions/types.ts:205-230` and `alertConditions/index.ts:35,56,65`.
- Create `alertConditions/handlers/diskRunway.ts` and `diskRunway.test.ts`.
- Modify `monitors/subjectMonitorKinds.ts:14`, the comment at `subjectAlertOutbox.ts:323`, `routes/monitorDefinitions.test.ts:304-311`, and `services/monitors/builtInMonitors.test.ts`.

**Interfaces:**
- Consumes: Task 1; C4 `deviceVolumes` properties `id, deviceId, volumeKey, mountPoint, forecastState, projectedFullOn, earliestFullOn, forecastUsesEstimated, forecastComputedFor, paceBytesPerDay`.
- Produces:

```ts
export interface DiskRunwayCondition { type: 'disk_runway'; withinDays: number }           // alertConditions/types.ts
export const diskRunwayKind: MonitorKindSpec<{ withinDays: number }>;
//   overridableKeys ['withinDays'], defaultSeverity 'medium', agentDelivered false, no alertCategory
//   titleTemplate   '{{mountPoint}} on {{deviceName}} is projected to fill {{fillsIn}}'
//   messageTemplate '{{ruleName}}: {{mountPoint}} on {{deviceName}} is projected to fill around {{projectedFullOn}} (alert window {{withinDays}} days)'
export const diskRunwayHandler: ConditionHandler;   // type 'disk_runway'
// Subject context: { source: 'disk_runway', subjectKey, volumeId, mountPoint, projectedFullOn, earliestFullOn,
//                    daysUntilFull, fillsIn, withinDays, paceBytesPerDay, forecastState, forecastComputedFor }
```

- [ ] **Step 1: Write the failing tests.**

`kinds/diskRunway.test.ts`:

```ts
it('compiles to the server-evaluated runway condition with per-volume templates', () => {
  const spec = getMonitorKindSpec('disk_runway');
  expect(spec.toAlertCondition({ withinDays: 30 }, { monitorId: M })).toEqual({ type: 'disk_runway', withinDays: 30 });
  expect(spec).toMatchObject({ agentDelivered: false, defaultSeverity: 'medium', overridableKeys: ['withinDays'] });
  expect(interpolateAlertTemplate(spec.titleTemplate, { mountPoint: 'D:', deviceName: 'SERVER01', fillsIn: 'in 21 days' }))
    .toBe('D: on SERVER01 is projected to fill in 21 days');
});
it('a policy override stays within 1..365', () => {
  const spec = getMonitorKindSpec('disk_runway');
  expect(applyOverrides(spec, { withinDays: 30 }, { withinDays: 14 })).toEqual({ withinDays: 14 });
  for (const bad of [0, 400]) expect(() => applyOverrides(spec, { withinDays: 30 }, { withinDays: bad })).toThrow();
});
it('runs through the subject alert path', () => expect(isSubjectMonitorKind('disk_runway')).toBe(true));
```

In `builtInMonitors.test.ts`: `it('disk_runway is opt-in: no built-in default uses it', () => { expect(BUILT_IN_MONITOR_DEFAULTS.map((d) => d.kind)).not.toContain('disk_runway'); expect(BUILT_IN_MONITORS_VERSION).toBe(6); })`.

In `kinds/index.test.ts`, add `disk_runway: { withinDays: 30 }` to `SAMPLES` and change the count to `23`. In `routes/monitorDefinitions.test.ts`, change the count to `23` ("twenty-three").

`handlers/diskRunway.test.ts` mocks `db` the way `handlers/containerImageCurrency.test.ts` does. Volume `D:` is projected 21 days after `2027-03-01`, `E:` 90 days, and `F:` is `stable`:

```ts
it('reports one subject per forecast volume, keyed by volume_key', async () => {
  const r = await diskRunwayHandler.evaluate({ type: 'disk_runway', withinDays: 30 }, DEVICE);
  expect(r.subjects!.map((s) => [s.subjectKey, s.status])).toEqual([[KEY_D, 'breaching'], [KEY_E, 'recovered'], [KEY_F, 'recovered']]);
  expect(r.subjects![0]!.context).toMatchObject({ source: 'disk_runway', volumeId: VOL_D, mountPoint: 'D:',
    projectedFullOn: '2027-03-22', daysUntilFull: 21, fillsIn: 'in 21 days', withinDays: 30 });
  expect(r.subjects![0]!.actualValue).toBe(21);
  expect([r.passed, r.dataAvailable]).toEqual([true, true]);
});
it('two qualifying volumes give two breaching subjects', async () => { /* C: 10 days, D: 20 days → both breaching */ });
it('a device with no forecast rows reports no subjects and no data', async () => {
  expect(await diskRunwayHandler.evaluate({ type: 'disk_runway', withinDays: 30 }, DEVICE))
    .toMatchObject({ passed: false, dataAvailable: false, subjects: [] });
});
it('validate names the bad path', () =>
  expect(diskRunwayHandler.validate({ type: 'disk_runway', withinDays: 0 }, 'conditions'))
    .toEqual([expect.stringContaining('conditions.withinDays')]));
```

- [ ] **Step 2: Run them and see them fail.** `cd apps/api && npx vitest run src/services/monitors/kinds src/services/alertConditions/handlers/diskRunway.test.ts src/routes/monitorDefinitions.test.ts src/services/monitors/builtInMonitors.test.ts` (the `kinds` substring covers every kind test on purpose). Expected: FAIL. `getMonitorKindSpec('disk_runway')` throws `unknown monitor kind`, and the counts read 22.
- [ ] **Step 3: Implement.**
  - **Migration.** A header comment, then only `ALTER TYPE monitor_kind ADD VALUE IF NOT EXISTS 'disk_runway';`, citing the container-image precedent for why one file is safe.
  - **Drizzle.** Add the enum value with a comment naming the migration.
  - **Handler.** One read: `device_volumes` for the device where `forecast_state IS NOT NULL`, ordered by `volume_key`. Parse with `monitorConditionSchemas.disk_runway` (as `containerImageCurrency.ts:50-51` does) and map each row through `diskRunwayStatus`. `description` reads "D: is projected to fill in 21 days" for a breach, and "D: is no longer projected to fill within 30 days" for a recovery. `passed` is true when any subject is breaching; `dataAvailable` is true when there is at least one subject.
  - **Registration.** Register the handler and kind, add the union member, and add `'disk_runway'` to `SUBJECT_MONITOR_KINDS`.
- [ ] **Step 4: Run them and see them pass** (same command, plus `src/services/aiToolsMonitors.describe.test.ts src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`). Then run `scripts/check-migration-naming.sh --staged` after staging, and `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"`. Expected: PASS and `exit=0`.
- [ ] **Step 5: Commit** `feat(monitoring): disk_runway monitor kind and per-volume handler`.

### Task 3: The editor field

**Files:**
- Modify `apps/web/src/components/monitoring/monitorKindFields.ts:12-31,296-305,391-392`, `MonitorConditionFields.tsx:286-318`, `MonitorEditor.tsx:540-560`, `monitorKindFields.test.ts:149-160` and `MonitorEditor.lifecycle.test.tsx`.
- Create `MonitorConditionFields.diskRunway.test.tsx`.
- Modify `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/monitoring.json`.

**Interfaces:**
- Consumes: Task 1's schema.
- Produces:
  - `KindField.hintKey?: string`, rendered as `<p data-testid="condition-field-hint-<key>">` under the input;
  - `NEW_MONITOR_AUTO_RESOLVE: Partial<Record<MonitorKind, true>> = { disk_runway: true }`;
  - field `{ key: 'withinDays', labelKey: 'monitoring:monitors.fields.disk_runway.withinDays', hintKey: 'monitoring:monitors.fields.disk_runway.withinDaysHint', kind: 'number', min: 1, max: 365 }`;
  - `defaultConditionFor('disk_runway')` → `{ withinDays: 30 }`.

English copy:
- `kinds.disk_runway`: "Disk projected to fill"
- `monitors.fields.disk_runway.withinDays`: "Projected to fill within (days)"
- `monitors.fields.disk_runway.withinDaysHint`: "Checked once a day after the nightly storage forecast. Only volumes with about three weeks of recorded history and a steady trend can alert."

Translate the copy in the other seven locales.

- [ ] **Step 1: Write the failing tests.** `MonitorConditionFields.diskRunway.test.tsx` uses the harness from the container-image test:

```tsx
it('edits withinDays, defaulting to 30, with its hint', async () => {
  render(<Harness kind="disk_runway" submit={submit} />);
  expect(screen.getByText('Projected to fill within (days)')).toBeTruthy();
  expect(screen.getByTestId('condition-field-hint-withinDays').textContent).toContain('once a day');
  const input = screen.getByTestId('condition-field-withinDays') as HTMLInputElement;
  expect([input.value, input.min, input.max]).toEqual(['30', '1', '365']);
  fireEvent.change(input, { target: { value: '14' } });
  fireEvent.click(screen.getByTestId('save'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0].condition).toEqual({ withinDays: 14 });
});
```

In `monitorKindFields.test.ts`, add `it('every field hintKey resolves to a string in the en monitoring catalog')`, mirroring the `labelKey` test at `:149-160`.

In `MonitorEditor.lifecycle.test.tsx`, using its `saveAndGetBody`:
- `it('a new disk_runway monitor saves auto-resolve on')` asserts `autoResolve` is `true` after picking the kind;
- `it('editing an existing disk_runway monitor keeps auto-resolve as stored')` asserts that a stored `null` saves as `null`.

- [ ] **Step 2: Run them and see them fail.** `cd apps/web && npx vitest run src/components/monitoring/MonitorConditionFields.diskRunway.test.tsx src/components/monitoring/monitorKindFields.test.ts src/components/monitoring/MonitorEditor.lifecycle.test.tsx`. Expected: FAIL, because there is no field-map entry.
- [ ] **Step 3: Implement.**
  - Add the field-map entry, default and hint rendering.
  - In `handleKindChange`, and in the hash prefill when `isNew`, set `autoResolve` to `true` when `NEW_MONITOR_AUTO_RESOLVE[kind]` is set and the form value is still `null`. Never touch an existing monitor.
  - Add the three keys to all eight `monitoring.json` files.
- [ ] **Step 4: Run them and see them pass.** Use the same command plus `src/components/monitoring/MonitorConditionFields.containerImageCurrency.test.tsx src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts src/locales/monitoringNoInternalWaveNames.test.ts`. Then `cd apps/web && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"`. Expected: PASS and `exit=0`.
- [ ] **Step 5: Commit** `feat(web): disk_runway field in the monitor editor`.

### Task 4: The `disk_runway` evaluation mode

**Files:**
- Modify `apps/api/src/services/alertService.ts:1270-1295,1373-1382,1402-1415`.
- Create `apps/api/src/services/alertService.diskRunway.test.ts`, modelled on `alertService.networkCheck.test.ts`.
- Create `apps/api/src/__tests__/integration/diskRunwayAlert.integration.test.ts` with its fixtures.

**Interfaces:**
- Consumes: Task 2.
- Produces:
  - `export async function evaluateDiskRunwayAlertsForDevice(deviceId: string): Promise<string[]>`. It runs `evaluateDeviceAlertsInMode(deviceId, { kind: 'disk_runway' })` and is called with **no** ambient context.
  - Inside the module, `DeviceEvaluationMode` gains `{ kind: 'disk_runway' }`, and one helper decides a rule's fate for both the evidence filter and the loop: `ruleDisposition(mode, rule, monitor): 'evaluate' | 'count_only' | 'skip'`.
    - `device_sweep`: `count_only` for `network_check` and `disk_runway`.
    - `disk_runway` mode: `evaluate` only for `disk_runway`.
    - The detach scan stays `device_sweep`-only.
  - Integration fixtures, used again by Task 5:

```ts
seedRunwayTenant(o?: { withinDays?: number; autoResolve?: boolean | null; assign?: 'partner' | 'firstOrg' }):
  Promise<{ partnerId: string; orgIds: [string, string]; siteIds: [string, string]; monitorId: string; policyId: string }>
  // partner-wide monitor_definitions row (org_id NULL), compiled with compileMonitorInTx; partner-owned policy,
  // 'monitors' feature link, config_policy_monitors attachment, assignment 'partner' (default) or 'organization' → orgIds[0]
seedDevice(orgId: string, siteId: string, o?: { status?: 'online' | 'offline'; hostname?: string }): Promise<string>
seedVolume(deviceId: string, orgId: string, o: { mountPoint: string; state: VolumeForecastState | null; inDays?: number;
  estimated?: boolean; computedFor?: string }): Promise<{ volumeId: string; volumeKey: string }>   // volumeKey = normalizeScanPath('windows', mountPoint)
setForecast(volumeId: string, patch: { state?: VolumeForecastState | null; inDays?: number; estimated?: boolean }): Promise<void>
runwayAlerts(orgId: string): Promise<Array<typeof alerts.$inferSelect>>   // context->>'source' = 'disk_runway'
```

The defaults are `withinDays` 30, monitor `autoResolve: true`, and `computedFor` `2027-03-01`. Writes use the system context, as `networkCheckSingleAlertDevice.integration.test.ts:51-82` does, including its cleanup.

- [ ] **Step 1: Write the failing tests.** Unit tests, following `alertService.networkCheck.test.ts:298-360`:

```ts
it('the per-device sweep raises no disk_runway alert and never calls its handler');
it('the per-device sweep counts a disk_runway monitor as evaluated, so its open episode is not detached');
it('the disk_runway pass evaluates only disk_runway monitors, on an offline device, and runs no detach scan');
it('during maintenance the disk_runway pass admits no breach but still resolves a recovered subject');   // Review Focus 3
```

Integration, which proves Review Focus 1 on real rows:

```ts
it('the minute device sweep leaves a disk_runway alert and its episode alone', async () => {
  const t = await seedRunwayTenant(); const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'SERVER01' });
  await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', state: 'growing', inDays: 21 });
  expect(await evaluateDiskRunwayAlertsForDevice(d)).toHaveLength(1);
  await drainSubjectAlertOutbox(d);
  const episodeBefore = await currentEpisodeId(t.monitorId, d);
  expect(await evaluateDeviceAlerts(d)).toEqual([]);
  expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);
  expect(await currentEpisodeId(t.monitorId, d)).toBe(episodeBefore);
});
```

- [ ] **Step 2: Run them and see them fail.** `cd apps/api && npx vitest run src/services/alertService.diskRunway.test.ts src/services/alertService.networkCheck.test.ts`. Then `pnpm test-stack up` and, on a fresh stack, this file alone: `pnpm --filter @breeze/api test:integration src/__tests__/integration/diskRunwayAlert.integration.test.ts`. Expected: FAIL, because `evaluateDiskRunwayAlertsForDevice` is not exported.
- [ ] **Step 3: Implement** the mode and `ruleDisposition`, then rewire the two existing `network_check` branches through it without changing their behaviour.
- [ ] **Step 4: Run them and see them pass** (same commands). `alertService.networkCheck.test.ts` must stay green with no assertion edits. Expected: PASS.
- [ ] **Step 5: Commit** `feat(alerts): disk_runway evaluation mode, skipped by the device sweep`.

### Task 5: The org sweep, with retirement and the integration proofs

**Files:**
- Create `apps/api/src/services/monitors/diskRunway/orgSweep.ts` and `orgSweep.test.ts`.
- Modify `apps/api/src/__tests__/parkedFanoutModules.ts:30`, and `unassignedPoolVisibility.contract.test.ts:200-227` (add a dated comment line and raise the pin by one; re-read the current value first).
- Modify the integration file.

**Interfaces:**
- Consumes: Task 4; C4 columns; `resolveAlert` (`alertService.ts:930`); `stageRetiredSubjectResolution`; `drainSubjectAlertOutbox`.
- Produces:

```ts
export interface DiskRunwayOrgSweepResult {
  orgId: string; gated: boolean; candidates: number; devicesEvaluated: number; devicesFailed: number;
  retired: number; alertIds: string[];
}
export async function evaluateDiskRunwayAlertsForOrg(orgId: string): Promise<DiskRunwayOrgSweepResult>;   // no ambient context
export async function retireDiskRunwayAlertsWithoutForecast(orgId: string): Promise<{ retired: number; deviceIds: string[] }>;  // caller holds a transaction
export async function selectDiskRunwayCandidateDeviceIds(orgId: string): Promise<string[]>;      // caller holds a context
```

What `evaluateDiskRunwayAlertsForOrg` does:

1. Throw if `hasDbAccessContext()`.
2. In a short system context, read the org. Skip it unless it is `active`, is not `quick_support`, and `!isUnassignedPoolOrgType(type)`.
3. Gate: an enabled `disk_runway` definition must exist that is owned by the org **or** partner-wide for the org's partner, **or** the org must have an open `disk_runway` alert. If neither, return `gated: false`.
4. Retirement, in its own system context and transaction:
   - select open alerts (`status IN RESOLVABLE_ALERT_STATUSES`, `context->>'source' = 'disk_runway'`, this org);
   - left-join `device_volumes` on `(device_id, volume_key = subject_key)`;
   - for rows where the volume is missing or `forecast_state IS NULL`, call `resolveAlert(id, 'Volume no longer has a storage forecast', undefined, true, 'source_retired')` and then `stageRetiredSubjectResolution(id)`.
5. Candidates: devices in the org (`isEphemeral = false`, `notParkedDeviceCondition()`) that have a volume with `growing`, `forecast_uses_estimated = false` and `projected_full_on <= forecast_computed_for + 365`, unioned with devices that have an open `disk_runway` alert.
6. For each candidate, call `evaluateDiskRunwayAlertsForDevice` and then `drainSubjectAlertOutbox(deviceId)`. Catch errors per device: count them and call `captureException` with `{ area: 'monitors', issue: 'disk_runway_device_failed', orgId, deviceId }`.
7. Drain every retired device that was not a candidate.

- [ ] **Step 1: Write the failing tests.**

Unit tests (`orgSweep.test.ts`, mocked db):

```ts
it('refuses to run inside a held DB context');
it('skips an inactive, Quick Support or holding org without reading devices');
it('returns gated:false and evaluates nothing when neither a definition nor an open alert exists');
it('one device failure is reported and does not stop the others');
it('drains every evaluated device and every retired device after commit');
```

Integration tests (`describe('nightly disk runway')`). Each calls `evaluateDiskRunwayAlertsForOrg(orgId)` with no ambient context, as the worker does:

```ts
it('fires at the threshold and titles the alert by volume and device');      // inDays 30 → 1 alert, title 'D: on SERVER01 is projected to fill in 30 days', subjectKey = volumeKey, orgId = device org
it('does not fire on a forecast built from estimated history');              // estimated, inDays 5 → 0
it.each(['variable', 'stable', 'stale', 'insufficient_history'])('does not fire in state %s');
it('opens one alert per volume when two volumes on one device qualify');     // C: 10, D: 20 → 2 alerts, distinct subject keys
it('a second run raises no duplicate, also while the alert is acknowledged'); // run, run → 1; set acknowledged, run → 1, still acknowledged
it('holds at N + 3 and resolves past N + 7 with condition_cleared');         // 21 → open; 33 → open; 38 → resolved, resolution_reason 'condition_cleared'
it('retires with source_retired when the forecast is cleared, even with auto-resolve off');   // seedRunwayTenant({ autoResolve: false }); state null
it('a partner-wide policy reaches a device in a child org');                 // device in orgIds[1]; assignment at partner level → 1 alert with org_id = orgIds[1]
it('a device with no disk_runway monitor gets nothing');                     // assign 'firstOrg'; qualifying device in orgIds[1] → gated true, 0 alerts
// Review Focus
it('resolves an OFFLINE device whose forecast went stale');                  // RF2: status 'offline', 21 → open; state 'stale' → resolved
it('during a maintenance window opens nothing but still retires and resolves');   // RF3: maintenance settings as networkCheckSingleAlertDevice.integration.test.ts:281-300
it('a volume projected before the computed day fires with "today"');        // RF4: inDays -2 → title ends 'is projected to fill today'; message contains '2027-02-27'
it('retires the alert when the volume catalog row is gone');                // RF5: delete device_volumes row → resolution_reason 'source_retired'
it('with auto-resolve inherited off, a volume past N + 7 keeps its alert open');  // Contract note: autoResolve null, partner default false
```

- [ ] **Step 2: Run them and see them fail.** `cd apps/api && npx vitest run src/services/monitors/diskRunway src/__tests__/parkedFanout.contract.test.ts src/__tests__/unassignedPoolVisibility.contract.test.ts`, then `pnpm --filter @breeze/api test:integration src/__tests__/integration/diskRunwayAlert.integration.test.ts`. Expected: FAIL, because the module is missing and the contract tests flag an unclassified file.
- [ ] **Step 3: Implement** as described above. Add the `FANOUT_MODULES` entry `'services/monitors/diskRunway/orgSweep.ts': { guards: 2, reason: 'disk runway nightly alert sweep: org eligibility and candidate devices exclude the holding org and parked devices' }`, and raise the ephemeral pin with a comment line naming #10489 W04.
- [ ] **Step 4: Run them and see them pass** (same commands). Expected: PASS, with the integration file green when run alone.
- [ ] **Step 5: Commit** `feat(alerts): nightly disk_runway org sweep with retirement`.

### Task 6: The hook, the worker job, and the pre-PR checks

**Files:**
- Create `apps/api/src/services/monitors/diskRunway/forecastHook.ts` and `forecastHook.test.ts`.
- Modify `apps/api/src/jobs/alertWorker.ts:117-146,169-197` and `jobs/alertWorker.test.ts:157-190,380-420`.
- Modify the `volumeForecast` entry in `apps/api/src/services/workerRegistry.ts` (written by W03a; not verified).
- Modify the C4 and C7 text in `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md` (Contract notes, owner-approved wording).

**Interfaces:**
- Consumes: Task 5; C4 `onVolumeForecastsComputed`.
- Produces:

```ts
interface EvaluateDiskRunwayJobData { type: 'evaluate-disk-runway'; orgId: string; today: string }   // alertWorker.ts AlertJobData union
export async function enqueueDiskRunwayEvaluation(orgId: string, today: string): Promise<void>;
//   getAlertQueue().add('evaluate-disk-runway', data, { jobId: bullmqJobId('alert-disk-runway', orgId, today), removeOnComplete: true, removeOnFail: false })
//   never throws: captureException({ area: 'monitors', issue: 'disk_runway_enqueue_failed', orgId })
export function registerDiskRunwayForecastHook(): void;   // idempotent; calls onVolumeForecastsComputed(enqueueDiskRunwayEvaluation) once per process
```

- [ ] **Step 1: Write the failing tests.**

`forecastHook.test.ts`:

```ts
it('registers one handler however often it is called', () => {
  registerDiskRunwayForecastHook(); registerDiskRunwayForecastHook();
  expect(onVolumeForecastsComputed).toHaveBeenCalledTimes(1);
});
it('enqueues one job per org and day', async () => {
  await enqueueDiskRunwayEvaluation(ORG, '2027-03-01');
  expect(queue.add).toHaveBeenCalledWith('evaluate-disk-runway', { type: 'evaluate-disk-runway', orgId: ORG, today: '2027-03-01' },
    expect.objectContaining({ jobId: `alert-disk-runway-${ORG}-2027-03-01` }));
});
it('a failed enqueue is reported and never thrown into the forecast job', async () => {
  queue.add.mockRejectedValueOnce(new Error('redis down'));
  await expect(enqueueDiskRunwayEvaluation(ORG, '2027-03-01')).resolves.toBeUndefined();
  expect(captureException).toHaveBeenCalledWith(expect.any(Error), undefined, expect.objectContaining({ issue: 'disk_runway_enqueue_failed' }));
});
```

In `alertWorker.test.ts`, add a `vi.mock('../services/monitors/diskRunway/orgSweep')` and then `it('runs evaluate-disk-runway with no DB context wrapper; the sweep drains after commit itself')`. It asserts that `evaluateDiskRunwayAlertsForOrg` was called with the org and that `runWithSystemDbAccess` was not called for this job, mirroring the `evaluate-device` cases at `:380-420`.

- [ ] **Step 2: Run them and see them fail.** `cd apps/api && npx vitest run src/services/monitors/diskRunway/forecastHook.test.ts src/jobs/alertWorker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Add the job case, **unwrapped**, with a comment that cites #10859 the way `evaluate-device` does. `processEvaluateDiskRunway` logs a one-line summary when `devicesFailed > 0`.
  - Make the `volumeForecast` registry entry's `load()` call `registerDiskRunwayForecastHook()` before it returns `init`. Placement stays `global`.
  - Check C4 and C7 in the index still describe what was built; change them in this PR if not.
- [ ] **Step 4: Run them and see them pass.** Use the same command plus `src/services/workerEntrypointClosure.contract.test.ts src/services/workerRegistry.test.ts`, then `pnpm --filter @breeze/api worker:closure`. Expected: PASS, with the `volumeForecast` entry still `global`.
- [ ] **Step 5: Commit** `feat(alerts): run disk_runway after each nightly forecast`.
- [ ] **Step 6: Pre-PR checks** (from the index's "What every wave plan assumes"):
  - **Whole unit suites.** `pnpm --filter @breeze/api test --run`, `pnpm --filter @breeze/shared test --run` and `pnpm --filter @breeze/web test --run`. The registry contracts (`parkedFanout`, `unassignedPoolVisibility`, `kinds/index`, `monitorDefinitions`) go red only in the full run.
  - **Typecheck.** Run `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"`, then `pnpm --filter @breeze/shared typecheck`, then `cd apps/web && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"`. Read each exit code directly; never pipe these to `tail`.
  - **Against `pnpm test-stack up`.** Run `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`. Then run `pnpm --filter @breeze/api test:integration` on these files, one at a time first on a fresh stack: `src/__tests__/integration/diskRunwayAlert.integration.test.ts`, `src/services/alertSubjects.integration.test.ts`, `src/__tests__/integration/networkCheckSingleAlertDevice.integration.test.ts`, `src/__tests__/integration/builtInMonitors.integration.test.ts`, `src/__tests__/integration/alertRearm.integration.test.ts`.
  - **Migrations.** `pnpm db:migrate && pnpm db:check-drift` (no drift), and `scripts/check-migration-naming.sh --against-ref origin/main` after re-checking that no newer migration landed.
  - **Tear down.** `pnpm test-stack down`, and say in the PR what was left running (nothing).
  - **PR body.** `Closes #<W07 sub-issue>`. Include the settings line: "No settings page touched; the monitor is a `monitor_definitions` row (dual-owner already); no new config table." Include the two machine-draft lines from `apps/web/src/locales/README.md`. Add a release-note line: "No new alerts fire unless a `disk_runway` monitor is configured." No internal hostnames.
