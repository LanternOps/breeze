---
tracking_issue: LanternOps/breeze#13184
---

# Device Groups Absorb Saved Filters — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** The device group becomes the one saved set of devices: saved filters convert into dynamic
groups, the Devices list saves and opens groups, pickers take a group by reference, and partner-wide
groups become targets for partner-wide automations and fleet-scope script runs. Fleet-scope software deployments moved to #13183 (Q3).

**Architecture:** Freshness work lands first (status transitions and time-relative rules re-evaluate
stored membership; org groups report an evaluated time and can be refreshed), then a measured
benchmark decides the sweep. An application job converts each saved filter into a dynamic org group
with the same id, report-only until an operator switches it on per region; `/filters` keeps a
read-and-create shim for one release. The web moves the Devices list and the pickers onto groups.
Partner-group targeting extends the existing resolvers. A later release drops `saved_filters`.

**Tech stack:** PostgreSQL + Drizzle (forced RLS), Hono/TypeScript API, BullMQ, prom-client, Astro +
React web, Vitest unit and integration suites.

**Spec:** `docs/superpowers/specs/devices/2026-12-04-device-groups-absorb-saved-filters-spec.md`
(rulings in §8, 2026-12-04). § numbers below refer to it.

**Written against:** `origin/main` at `371104b26f`. Every `path:line` is from that revision; re-check
before editing, lines drift.

**Read before any wave:** `docs/agents/tenancy-rls.md`, `docs/agents/testing.md`,
`apps/api/migrations/README.md` (waves with a migration), `docs/agents/settings.md` and
`docs/agents/ui-coherence.md` (W3; the latter is in the merge queue as PR #13132 and binds W3).

## Global Constraints

- One object: the device group. "Saved filter" and "saved view" are retired terms in new copy;
  "view" means per-user presentation (#13124) and is not built here.
- Execution gating is unchanged everywhere. A converted or partner group is judged by exactly the same
  rules as any other group. No task edits `EXECUTION_REFUSED_AGENT_FIELDS`, the gating helpers'
  rules, or any AI tier list.
- `manage_groups` `create` stays Tier 3 supervised (ruling 5). `manage_saved_filters` is removed with
  no alias.
- Org-owned consumers keep refusing partner groups (ruling 6, #10498 OD2). Only the consumers named in
  W4 and W5 start accepting them, and only for groups of the caller's own partner.
- Partner-Wide First: the owner field in every new create surface is `GroupOwnerScopeField`.
- Request path uses `withDbAccessContext`; jobs use `runOutsideDbContext(() =>
  withSystemDbAccessContext(...))`. A caught query failure is isolated with `withDbTransaction` (catch
  outside), never a raw savepoint.
- Web mutations go through `runAction`; transient UI state lives in `window.location.hash`.
- Every new or removed en locale key changes in all 8 locales: en, pt-BR, es-419, fr-FR, fr-CA, de-DE,
  it-IT, tr-TR (`apps/web/src/lib/i18n/localeParity.test.ts:422-424`).
- Public repository: no person, customer or company names; no internal hosts or IPs in code, tests,
  commits or PR bodies.
- After the last commit of every wave, run the **whole** API unit suite (`cd apps/api && npx vitest
  run`), not only touched files: several registry contracts fail only in the full run.

## Review Focus

Inputs the spec implies that no happy-path test reaches. Each has a test in the task named.

1. **A saved filter that the group writer refuses** (unknown field, wrong operator for the field,
   a `groupId` naming a partner group, a rule that forms a cycle, malformed JSON). It stays
   unconverted, is listed with its reason, and the run continues. (W2a Task 2)
2. **The conversion job running twice, or an old API replica writing a saved filter during a rolling
   deploy.** No duplicate group; the late row converts on the next run; a group the user deleted is
   never re-created. (W2a Task 2)
3. **A device that flaps online/offline many times a minute.** One coalesced re-evaluation per device,
   only for groups whose rule uses `status`. (W1a Task 3)
4. **Refresh pressed repeatedly, or on a group with no rule.** One queued evaluation per minute per
   group; 429 after that; a group without a rule answers 400. (W1a Task 2)
5. **A partner user with selected org access, or another partner's group id, on a W4/W5 target.**
   Refused at save and at run; nothing resolves across partners. (W4 Task 1, W5a Task 1)

---

## Waves

| Wave | Scope | PRs | Depends on | Exit criterion |
|---|---|---|---|---|
| W1a | Freshness API: columns, org-group evaluation state, Refresh, status and time-relative re-evaluation, SQL overlap, changed-field counter, benchmark scenario | 1 | — | merged; integration suite green; counter live on hosted regions |
| W1b | Every dynamic org group in the 6-hourly sweep, run per org | 1, **conditional** | W1a + operator benchmark (O2) | benchmark sweep ≤ 10 min during churn; if not, W1b is closed unbuilt (ruling 8 option a) |
| W2a | Conversion job (report mode default), `saved_filters.converted_at`, `/filters` shim, unconverted-filters endpoint, filters docs | 1 | W1a | merged; dry-run report readable per region |
| W2b | Remove `manage_saved_filters`; AI docs | 1 | — (W2a only for the docs sentence) | whole API unit suite green; tool-index budget not larger |
| W3a | Device Groups page: shared create dialog, org-group evaluation status and Refresh, unconverted list, "Monitor this group" | 1 | W1a, W2a | merged |
| W3b | Devices list: groups menu, Save as group, Make partner-wide, toolbar link | 1 | W3a | merged |
| W3c | Pickers by reference, Alerts list, settings redirect, retire saved-filter web code and keys | 1 | W3b | merged; no web caller of `/filters` CRUD except the legacy menu section |
| W4 | Partner groups as targets of partner-wide automations | 1 | — | integration fan-out test green |
| W5a | Partner groups for fleet-scope script runs | 1 | W4 | integration test green |
| ~~W5b~~ | Moved out of this feature to #13183 (owner answer Q3 b) | — | — | — |
| W6a | Next release: conversion default `enforce`; upgrade note | 1 | W2a, W3c released | release cut |
| W6b | Release after W6a: drop `saved_filters`, shim, registries, legacy menu section, dry-run CLI | 1 | W6a released | Integration Tests green (cascade and export suites) |

Branches: `feature/<parent#>-device-groups-absorb-saved-filters/wave-<sub-issue#>`, one PR per row,
body `Closes #<sub-issue#>`. GitHub state is the source of truth, not this table.

## Sequencing and gates

1. **W1a before W3** (ruling 4): the groups menu filters by stored membership, which needs status and
   time-relative freshness live first.
2. **W1b is gated on the measured benchmark** (ruling 8). Operator step O2 runs it on W1a code. Pass:
   the widened sweep finishes in ≤ 10 minutes while churn runs, plus the other criteria in C9. Fail:
   W1b is closed as not built and the record goes on #13117.
3. **Conversion switch-on per region** (operator step O5) waits on: W3a–W3c deployed in that region,
   and the owner reading the dry-run counts (rulings 2, 10, 11). Before switch-on nothing is converted
   and the pre-W3 web keeps working unchanged.
4. **W2b is independent** and may merge any time after the plan is approved.
5. **W4 → W5a** run beside W2/W3; they share no files with them except `DeviceTargetSelector`
   (W3c edits the saved-filter block, W4 the group list fetch). Whichever lands second rebases.
6. A stacked PR (base ≠ main) runs no CI: `gh workflow run CI --ref <branch>`.
7. `pnpm test` runs neither the RLS coverage nor the integration suites. Waves that touch a tenant
   table run `pnpm test-stack up`, the named integration files, and
   `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`, then
   `pnpm test-stack down`.

## Operator steps (not fixer tasks)

| Id | When | What | Output goes to |
|---|---|---|---|
| O1 | W1a deployed + 7 days | Read `breeze_device_group_reeval_changed_field_total` per field per region | #13117 comment (rates only) |
| O2 | after O1 and O3 | Run the benchmark with the org-group scenario (C9) on a production-class Postgres, criteria fixed in code first | W1b go / no-go on #13117 |
| O3 | any time | Spec §5 per-org query and the field-count query, read-only, per region | #13117 (counts only, no org names) |
| O4 | W2a deployed | `pnpm --filter @breeze/api saved-filter-conversion:report` per region (C7) | owner reads counts (rulings 2, 10, 11) |
| O5 | W3c deployed in region + owner OK on O4 | Set `SAVED_FILTER_CONVERSION_MODE=enforce` for that region, restart workers, re-run O4 to confirm `converted` | #13117 |
| O6 | before W2b merges | Flow inventory query (W2b Task 1) per region | W2b PR body (counts only) |

## Migration slots

Newest committed migration at `371104b26f`: `2027-02-03-110000-device-volume-history.sql`. Proposed
names, re-checked against `origin/main` when the wave starts and again before enqueue (a newer merged
migration must not sort after ours; the pre-push hook checks this):

- W1a: `2027-02-04-100000-device-groups-description-created-by.sql`
- W2a: `2027-02-04-110000-saved-filters-converted-at.sql` (as built: `2027-02-11-120000-saved-filters-converted-at.sql`)
- ~~W5b~~: no slot; moved to #13183 (Q3 b)
- W6b: `<date after the newest>-drop-saved-filters.sql`

Rules for every file: idempotent (`ADD COLUMN IF NOT EXISTS`, `DROP TABLE IF EXISTS`, guarded `DO
$$`), no inner `BEGIN;`/`COMMIT;`, never edit a shipped file, `SELECT set_config('breeze.scope',
'system', true);` before the first row write (`apps/api/src/db/migrationRlsScope.test.ts` enforces
it), then `pnpm db:check-drift`.

## Contracts between waves

A wave's implementer sees only their own wave. These names and shapes are shared; a wave that changes
one updates it here in the same PR.

### C1. `device_groups` columns (W1a)

Drizzle in `apps/api/src/db/schema/devices.ts` (table at :763-788):

| Property | Column | Type |
|---|---|---|
| `description` | `description` | text, null |
| `createdBy` | `created_by` | uuid, null, FK `users(id)` `ON DELETE SET NULL` |

Export policy (`apps/api/src/services/tenantExportPolicyRegistry.ts:435`): both in `included`. No
cascade or merge registry change (`device_groups` stays at `tenantCascade.ts:611`,
`orgMergeRegistry.ts:1041`). No partner-export material trigger covers `device_groups`
(`migrations/2026-07-20-partner-export-reconstruction-material-state.sql:357-385` covers device and
site children only), so the `ADD COLUMN` needs no export lock. Both group create paths in
`routes/groups.ts` (partner :645-669, org :674+) and `manage_groups` create (`aiToolsFleet.ts` create
branch) set `createdBy: auth.user.id` and accept `description` (max 1000).

**As built (W1a, #13185).** Every create and update goes through `services/deviceGroupSave.ts`:
`createOrgDeviceGroup` / `createPartnerDeviceGroup` take `createdBy: string | null` (required) and
`description`; the org and partner patches take `description` (`null` clears it). Callers pass
`createdBy` from their authenticated user: `POST /groups` (both owner kinds), the legacy
`POST /devices/groups` (now through `createOrgDeviceGroup`) and `manage_groups` create. Migration
`2027-02-11-110000-device-groups-description-created-by.sql` (FK `device_groups_created_by_users_id_fk`).
`manage_groups:create` writes a users FK, so it is in `USER_OWNED_RELEASE_ACTIONS`
(`jobs/intentReleaseWorker.ts`) and checks `approverReleaseMismatch` before the write. The tool takes
`description` (create and update, max 1000) and the approval impact text shows it quoted and escaped
(`describeGroupSaveImpact`); a description whose shown text exceeds `MAX_GROUP_DESCRIPTION_TEXT`
(2000) is refused before filing. The group routes return `description` (redacted to `null`).

### C2. Group evaluation state (W1a)

`mapGroupRow` (`routes/groups.ts:341`, mapping :360-363) returns for every group the caller may see
unredacted:

```ts
evaluation: { state: 'pending' | 'partial' | 'current'; evaluatedAt: string | null; failedOrgs: number }
```

Org groups: `failedOrgs` is 0; `state` is `pending` while `evaluatedRevision < filterRevision`.
`evaluation` stays `null` only when redacted. Org-group `PATCH` that changes `filterConditions` or
`siteId` bumps `filterRevision` (today only the partner branch does, `routes/groups.ts:888-900`).
`evaluateGroupMembership` (`services/groupMembership.ts:399`) reads `filterRevision` at its start and,
on success only, sets `evaluatedRevision = greatest(evaluatedRevision, <read revision>)` and
`evaluatedAt = now()` (precedent: `jobs/partnerGroupEvaluationJobs.ts:161-162`).

**As built (W1a, #13185).** The state is computed by `groupEvaluationState`
(`services/deviceGroupEvaluationState.ts`). A save evaluates an org group in its own transaction, so
a create or a `PATCH` of the rule, the site, or a change to dynamic bumps `filterRevision`, evaluates,
stamps and answers `current`; a refused save (400, 409, 422) changes neither counter; the groups the
save re-evaluates are stamped too. An org group is `pending` only while its evaluated revision is
behind (every group that existed before W1a, until its first stamp, which `initial_stamp` queues).
An org group with no rule in effect (static, dynamic with no rule, or dynamic with a stored value that
is not a rule: `hasEvaluableRule` in `services/deviceGroupFilterShape.ts`, the same test
`evaluateGroupMembership` applies) is `{ state: 'current', evaluatedAt: null, failedOrgs: 0 }`. A queued
evaluation of a group whose stored value is not a rule (`{}`, `false`, `""`) does not evaluate it: it
answers `unreadable_rule`, logs a warning naming the group, and under the row lock sets
`evaluatedRevision = greatest(evaluatedRevision, filterRevision)` (no `evaluatedAt`, membership
untouched), so neither the pending backstop (C5) nor the initial stamp, which also requires
`evaluated_revision < filter_revision`, queues it again. The stamp writes the group row, so every
caller holds that row's lock first (C3).

### C3. Org-group evaluation queue (W1a)

File `apps/api/src/jobs/orgGroupEvaluationJobs.ts`. Queue `org-group-evaluation`, worker concurrency 2,
`attempts: 3`, exponential backoff.

```ts
export type OrgGroupEvaluationReason =
  'refresh' | 'conversion' | 'time_relative_sweep' | 'periodic_sweep' | 'initial_stamp';
export function requestOrgGroupEvaluation(groupId: string, reason: OrgGroupEvaluationReason): Promise<void>;
export function requestOrgGroupEvaluationAfterCommit(groupId: string, reason: OrgGroupEvaluationReason): void;
```

jobId `org-group-eval:<groupId>` coalesces; the processor runs
`runOutsideDbContext(() => withSystemDbAccessContext(() => evaluateGroupMembership(groupId)))`.

**As built (W1a, #13185).** BullMQ refuses `:` in a custom job id, so the id is
`org-group-eval-<groupId>` (`orgGroupEvaluationJobId`); a request while the job runs adds a
follow-up (`org-group-eval-<groupId>-follow-up`). Delay 2 s, `attempts: 3`, exponential backoff.
The reason union adds `'referenced_group_changed'`. The processor is
`processOrgGroupEvaluation(data, deps)`, which runs `evaluateOrgGroupUnderRowLock`
(`services/orgGroupEvaluation.ts`): in one fresh system transaction it takes the group's row lock with
the save path's `lockGroupRows` (moved to `services/deviceGroupRowLocks.ts`), then evaluates and
stamps. When the members changed it enqueues `requestOrgGroupEvaluation(id, 'referenced_group_changed')`
for each org group whose rule references the group directly (`orgGroupsReferencing`); nothing when
nothing changed. The fan-out is at least once: the worker (`processOrgGroupEvaluationJob`) sets
`fanOutOwed` on the job's data (`job.updateData`) before evaluating and clears it once every
referencing group is enqueued; a failed read or enqueue throws (`AggregateError` for enqueues), and a
retry that starts with the mark set fans out even when its own evaluation changes nothing. The 6-hourly software sweep (`runPartnerGroupSweep`) evaluates org groups through
`processOrgGroupEvaluation(..., 'periodic_sweep')`. `initial_stamp` runs at worker init, guarded by
the Redis marker `device-groups:org-initial-stamp:done:v1`, set only when every enqueue succeeded.
Dispatcher for callers that hold either owner kind, `apps/api/src/services/groupEvaluationRequests.ts`:

```ts
export function requestGroupEvaluation(group: { id: string; orgId: string | null }, reason: OrgGroupEvaluationReason): Promise<void>;
```

Partner groups go to the existing partner queue (`schedulePartnerGroupEvaluation`, awaited, so a
failed enqueue reaches the caller), org groups to C3.

### C4. Refresh endpoint (W1a)

`POST /groups/:id/evaluate` on `routes/groups.ts` (also reachable as `/device-groups/:id/evaluate`).
`devices:write`; org groups need org access and site access as `PATCH` does; partner groups need
`canManagePartnerWidePolicies`. No MFA: it changes no configuration (noted default). Rate limit one
request per group per 60 s via Redis `SET group-refresh:<id> 1 NX EX 60`; a second call answers 429
`{ code: 'GROUP_REFRESH_RATE_LIMITED', retryAfterSeconds }`. A group with `type = 'static'` or no
`filterConditions` answers 400. Success: 202 `{ data: { evaluation } }` (C2 shape, state `pending`).
New error code in `packages/shared/src/constants/errorCodes.ts`; its `errors.json` copy lands with
the web wave that shows it (W3a).

**As built (W1a, #13185).** A group with a stored value that is not a rule answers 400 as a group with
no rule does (`hasEvaluableRule`, C2). The 429 also sets a `Retry-After` header. The window and the enqueue are
`queueGroupRefresh` (`services/groupEvaluationRequests.ts`). With no Redis, or when claiming the
window fails, the route answers 503 (fail closed: the window cannot be enforced). The enqueue (either
owner kind) is awaited for at most 5 s (`GROUP_REFRESH_ENQUEUE_TIMEOUT_MS`); a failed or timed-out
enqueue releases the window (a failed release is logged) and answers 503 with no audit row. Audit
action `device_group.refresh`, written only when the evaluation was queued.

### C5. Status-transition and time-relative re-evaluation (W1a)

- `apps/api/src/jobs/deviceGroupJobs.ts`:
  `export function requestStatusTransitionReevaluation(args: { deviceId: string; orgId: string; from: string | null; to: string }): void`
  — no-op when `from === to`; otherwise `requestDeviceGroupReevaluation` with
  `changedFields: ['status']`, reason `'status_transition'`. Callers fire it after their write commits.
- Callers (every `devices.status` writer at `371104b26f`): `routes/agentWs.ts:1504`
  (`updateDeviceStatus`, callers :3357, :4680), `routes/agents/heartbeat.ts:1227`/:1809,
  `routes/agents/heartbeatParked.ts:160`/:167, `routes/agents/mtls.ts:1584`, `jobs/offlineDetector.ts:428`
  and `:520`, `services/deviceLifecycle.ts:237`. Decommission paths already request a full
  re-evaluation (`offlineDetector.ts:767`, `services/deviceDecommission.ts`); leave them.
- `apps/api/src/services/groupFilterRefs.ts`:
  `export const TIME_RELATIVE_FIELDS = ['daysSinceLastSeen', 'daysSinceEnrolled', 'logShippingFailing'] as const;`
  `export function filterHasTimeRelativeRule(filter: unknown): boolean` — true when any node has
  operator `withinLast` or `notWithinLast` (`services/filterEngine.ts:832-843`) or a field in
  `TIME_RELATIVE_FIELDS` (`filterEngine.ts:146, :154-155`).
  `export const TIME_RELATIVE_GROUP_SQL: SQL` — the same test as a `jsonb_path_exists` predicate on
  `device_groups.filter_conditions`, used by the sweep's discovery query.
- Sweep `apps/api/src/jobs/timeRelativeGroupSweep.ts`, `runTimeRelativeGroupSweep(): Promise<{ orgGroups: number; partnerGroups: number }>`;
  cron key `device-group-time-relative-sweep` in `jobs/scheduleRegistry.ts`, four runs an hour on
  minutes ≡ 2 (mod 5) that `scheduleRegistry.contract.test.ts:540` accepts (the registry is dense;
  pick by running the test). Maximum lag stated in docs: 15 minutes.
  **As built (W1a, #13185):** `'12,27,42,57 * * * *'` (sub-hourly, so outside the coarse collision
  check; the quarter-hour set in the ≡ 2 lane with the fewest coarse neighbours). The sweep has its own
  queue and worker (`timeRelativeGroupSweep` in the worker registry); partner groups go to
  `schedulePartnerGroupEvaluation`. Each run is also the backstop for org groups that read `pending`:
  a second, separately named discovery (`timeRelativeGroupSweep.pendingDiscovery`: org-owned, dynamic,
  rule not null, `evaluated_revision < filter_revision`, id order, `PENDING_BACKSTOP_BATCH` = 500 per
  run, a warning when the batch is full) queues them with reason `'pending_backstop'` (added to the
  C3 union) through `requestOrgGroupEvaluation`, skipping any the time-relative pass already queued.
  It covers a queued evaluation that exhausted its attempts and an initial stamp whose discovery or
  enqueue failed (the stamp's marker is set when its jobs are queued, not when they have run). A
  failure of either discovery or of any enqueue fails the run. The result is
  `{ orgGroups, partnerGroups, pendingGroups }`.

### C6. Per-device discovery by SQL overlap (W1a)

`evaluateDeviceGroupMemberships` (`services/groupMembership.ts:619`, candidate query :627-631, overlap
filter :632-636) selects candidates in SQL: `options.all OR 'siteId' = ANY(changed) OR
filter_fields_used && changed OR cardinality(filter_fields_used) = 0`. The last term keeps groups
whose field list was never backfilled on the old TypeScript walk. Predicate precedent:
`events/deviceEvents.ts:104-132` (`getGroupsFilteringOnFields`, which has no non-test caller; delete
it in the same task and move its test cases).

### C7. Conversion job (W2a)

- Env `SAVED_FILTER_CONVERSION_MODE`: `off | report | enforce`, default `report`; anything else warns
  and runs `report` (precedent: `config/partnerTrustMode.ts:3-14`, `jobs/retentionBatch.ts:174`).
  Register in `system/connections/internalEnvVars.ts` and satisfy
  `config/envReadComposeCoverage.test.ts:25-60`.
- File `apps/api/src/jobs/savedFilterConversion.ts`:

```ts
export type SavedFilterSkipReason = 'invalid_json' | 'invalid_filter' | 'partner_group_reference' | 'cycle' | 'id_conflict' | 'evaluation_failed';
export interface SavedFilterConversionReport {
  mode: 'report' | 'enforce';
  rows: number; alreadyConverted: number; converted: number; wouldConvert: number;
  skipped: Record<SavedFilterSkipReason, number>;
  nameCollisions: number;
  createdBySiteRestrictedUsers: number;   // ruling 10
  createdByPartnerUsers: number;          // ruling 11
  partnerUserRowsQualifyingForPartnerWide: number; // no orgId/groupId condition
  orgs: number;
}
export function runSavedFilterConversion(mode: 'report' | 'enforce'): Promise<SavedFilterConversionReport>;
export function classifySavedFilter(row: SavedFilterRow): { ok: true; filter: FilterConditionGroup } | { ok: false; reason: SavedFilterSkipReason; details: string[] };
```

- Per row, in `runOutsideDbContext(() => withSystemDbAccessContext(() => withDbTransaction(...)))`,
  one transaction per row, rows read `WHERE converted_at IS NULL ORDER BY org_id, id`:
  `classifySavedFilter` (parse, `validateFilter` `filterEngine.ts:1255`, partner-reference check as
  `routes/groups.ts:704`, cycle check `groupFilterRefs.ts:56`) → if a `device_groups` row with this id
  exists: skip `id_conflict` (quarantine; row untouched) → name: the filter's name, or with ` (2)`,
  ` (3)` … in id order when another group in the org has it, truncated to 255 → insert the dynamic org
  group with the **same id**, `org_id`, `name`, `description`, `created_by`, both timestamps,
  `filter_conditions`, `filter_fields_used`, `site_id NULL`, `type 'dynamic'` → `UPDATE saved_filters
  SET converted_at = now() WHERE id = $1 AND converted_at IS NULL` → after commit
  `requestOrgGroupEvaluationAfterCommit(id, 'conversion')` → audit `device_group.converted_from_saved_filter`
  (orgId of the row). Skips write one audit `device_group.saved_filter_conversion_skipped` per row per
  day at most (dedupe by Redis key) and are re-tried every run.
- `report` mode does every read and classification and writes nothing. It logs one line
  `saved_filter_conversion_report <json>` (counts only).
- Scheduling: BullMQ queue `saved-filter-conversion`, fixed jobId, enqueued at worker init and hourly
  (cron key `saved-filter-conversion`, a ≡ 2 (mod 5) minute); `off` enqueues nothing. Worker entry in
  `services/workerRegistry.ts` (`placement: 'global'`).
- CLI `apps/api/scripts/saved-filter-conversion-report.ts`, package script
  `saved-filter-conversion:report`: runs `runSavedFilterConversion('report')` once and prints the JSON.
- Groups with `evaluated_at IS NULL` among converted ids are re-enqueued on each run (lost enqueue).

**As built (W2a, #13187).** Amended by the wave brief; these win over the text above.
- **Through the save service.** The job writes no `device_groups` row itself. It calls
  `createConvertedOrgDeviceGroup` (`services/deviceGroupSave.ts`), the service's one fixed-id entry:
  it takes the saved filter's `id`, `createdBy`, `description`, `createdAt` and `updatedAt`, refuses to
  run outside system scope, and is reached by no route (`deviceGroupSave.conversionEntry.test.ts`).
  It runs `checkConvertedOrgGroup` (the rule's shape, `validateFilter`, the partner-wide reference
  check pinned to the org's own partner with `findPartnerOwnedGroupIdsOfPartner`, self-reference and
  cycle over `readOrgRuleGroups(orgId)`, the referencing-group walk and its limit, and an org-scoped
  id conflict), then the save path's sorted row locks on the id and every referencing group, the
  insert, the evaluation and the re-evaluation of the referencing groups, in one savepoint.
- **Evaluation is in the conversion transaction**, so a converted group is `current` on commit.
  `requestOrgGroupEvaluationAfterCommit(id, 'conversion')` and the re-enqueue of converted ids with
  `evaluated_at IS NULL` are not built.
- `SavedFilterSkipReason` adds `'evaluation_failed'`: the save refused (a referencing group that
  cannot be evaluated, more referencing groups than one save re-evaluates, a lock race that is not a
  retry) or could not evaluate (timeout, deadline). Nothing is written; the row is tried again after
  a backoff of about 1, 2, 4 hours (±20% jitter, at most 24 hours) kept in Redis under
  `saved-filter-conversion:backoff:<id>:<updated_at>` (7-day TTL), so an edit resets it.
- `classifySavedFilter(row, partnerId): Promise<{ ok: true } | { ok: false; reason; details }>` is
  async (it reads the org's rules and partner groups) and reuses `checkConvertedOrgGroup`. A row past
  the referencing-group limit classifies `ok` (enforce attempts it and counts `evaluation_failed`).
- `runSavedFilterConversion(mode, options?)`; options `orgIds`, `store`, `now`, `perOrgLimit` (25),
  `rowDeadlineMs` (60 s), `beforeMark` (test seam). The report adds `rowsInUnavailableOrgs`,
  `deferred` (backoff, or over the per-org limit) and `retryNextRun` (org busy, or the row changed).
  `report` writes nothing and evaluates nothing; its `evaluation_failed` is always 0.
- **Per row (enforce):** one system transaction with `lock_timeout` 10 s and `statement_timeout` =
  the row deadline; `pg_try_advisory_xact_lock(hashtextextended('saved_filter_conversion:<orgId>', 0))`
  (busy → retry next run, no backoff); the org row `FOR SHARE`, refused unless its status is in
  `AUTOMATION_ELIGIBLE_ORG_STATUSES` and `deleted_at IS NULL` (so no group for an org whose erasure or
  merge has started; a merge fence waits for a running conversion); the save; then
  `UPDATE saved_filters SET converted_at = now() WHERE id AND org_id AND updated_at = <as read> AND
  converted_at IS NULL`. Zero rows rolls the whole attempt back (retry next run). No `saved_filters`
  row lock is held before that mark. A unique violation on the insert (another org holds the id) is
  `id_conflict`.
- **Bounded work:** at most 25 due rows per org per run, taken one per org in turn.
- Audits after commit: `device_group.converted_from_saved_filter` (resource `device_group`);
  `device_group.saved_filter_conversion_skipped` (resource `saved_filter`) at most once per row per
  day (`saved-filter-conversion:skip-audit:<id>`, `SET NX EX 86400`), none without Redis.
- Cron key `saved-filter-conversion`, `'22 * * * *'`; a startup job at worker init; `off` enqueues
  nothing and removes the schedule. Migration `2027-02-11-120000-saved-filters-converted-at.sql`.

### C8. `/filters` shim (W2a, lives until W6b)

`routes/filters.ts`, mounted `index.ts:1155`. Every response from the CRUD routes carries
`Deprecation: true` and `Sunset: <date of the W6b release, set in W6a>`.

| Route | Behaviour |
|---|---|
| `GET /` | unconverted rows as today, plus each converted row served from its group (same id; current name, description, conditions); a converted row whose group is gone is omitted. Each item gains `converted: boolean`. |
| `GET /:id` | same rule for one id; 404 when converted and the group is gone |
| `POST /` | as today, plus `validateFilter` (400 `Invalid filter conditions` with details); the row converts on the next `enforce` run |
| `PATCH /:id`, `DELETE /:id` | unconverted row: as today. Converted row: 410 `{ code: 'SAVED_FILTER_CONVERTED', groupId }` |
| `POST /:id/preview` | unconverted: as today; converted: the group's rule |
| `POST /preview` | unchanged, permanent (not part of the shim) |

### C9. Benchmark org-group scenario (W1a code, O2 run)

In `apps/api/scripts/partner-group-eval-benchmark.ts` after the sweep phase (:336-343), before the
result (:344). New measures added to `PartnerGroupBenchmarkResult` (`.lib.ts:24`), `CRITERIA`
(`.lib.ts:39`), `PARTNER_GROUP_BENCHMARK_PASS_CRITERIA` (`.lib.ts:9`) and the pinned `toEqual`
(`.lib.test.ts:26`), **fixed before the first run**:

| Measure | Pass |
|---|---|
| org-group churn job p95, K = 10 / 50 / 200 groups in the 2,000-device org | ≤ 200 ms |
| 10k-device churn drain (software, tag, custom field, heartbeat fields, status) | ≤ 15 min, 0 failed jobs, 0 deadlocks |
| steady-state re-run of every org group | 0 membership writes |
| widened sweep (every dynamic org group, per org) **while churn runs** | ≤ 10 min |
| queue-to-membership lag p95 | reported (no pass line) |
| Devices-list request with a `groupId` filter during churn | p95 ≤ 300 ms |

Rule mix comes from O1 and O3; until then the scenario uses the spec §5 default mix (status, osType,
siteId, software.installed, tags, custom field). Options: `--org-groups=10,50,200`, `--skip-churn`.

### C10. Unconverted list endpoint (W2a)

`GET /groups/unconverted-saved-filters` (`devices:read`, org scoping as `GET /filters`):
`{ data: Array<{ id; orgId; name; description: string | null; conditions: unknown; reason: SavedFilterSkipReason; details: string[] }> }`
— rows with `converted_at IS NULL` that `classifySavedFilter` refuses, recomputed on read. Removed in
W6b.

**As built (W2a, #13187).** Also lists rows with a recorded evaluation failure from the job's retry
state (`reason: 'evaluation_failed'`, `details` from the failure); nothing is evaluated on read. The
handler is `routes/groupsUnconverted.ts`, registered in `routes/groups.ts` before `/:id`.

### C11. Web components (W3)

- `apps/web/src/components/devices/DeviceGroupFormDialog.tsx` (W3a), extracted from the inline form in
  `DeviceGroupsPage.tsx:1436-1721` and its state (:96-113, :230-293, :533-597, :659-797), rendered in
  the shared `Dialog`:

```ts
export interface DeviceGroupFormDialogProps {
  open: boolean;
  mode: 'create' | 'edit';
  group?: DeviceGroup;                       // edit
  initialFilter?: FilterConditionGroup | null; // Save as group
  notSaved?: string[];                       // labels of list state not saved (W3b)
  onClose(): void;
  onSaved(group: DeviceGroup): void;
}
```

  It posts through `runAction` (`POST`/`PATCH /device-groups`), keeps `GroupOwnerScopeField`, the
  fleet org picker, type, `FilterBuilder`, `FilterPreview`, the static member chooser, and adds an
  optional description field.
- `apps/web/src/components/devices/GroupEvaluationStatus.tsx` (W3a): generic successor of
  `PartnerGroupEvaluationStatus` (`PartnerGroupDetails.tsx:19-28`), props `{ evaluation; ownerScope;
  onRefresh?(): void; refreshing?: boolean }`; partner copy keeps the per-org wording.
- `apps/web/src/components/devices/DeviceGroupMenu.tsx` (W3b) replaces `SavedViewsMenu.tsx`; props
  `{ value: FilterConditionGroup | null; onApply(filter: FilterConditionGroup | null): void }`.
  Default-view key stays `breeze.devices.defaultView` and now holds a group id.

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | naming and sort order, replay on Postgres 16 and 18, drift, RLS coverage contract |
| Test API | unit tests; `migrationRlsScope.test.ts`; `scheduleRegistry.contract.test.ts`; `workerRegistry.test.ts:30`; `workerEntrypointClosure.contract.test.ts:89`; `__tests__/parkedFanout.contract.test.ts`; every AI registry contract (W2b list); `aiToolIndex.test.ts`; `goldenPrompts.test.ts`; `mcpCoverage`; `envInventory.test.ts:57`; `orgMerge.test.ts` (full suite only) |
| Integration Tests | `tenantCascade.integration.test.ts`, `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `orgMergeRegistry.integration.test.ts`, and every new `*.integration.test.ts` below. These never fail in Test API. |
| Test Web | `localeParity.test.ts`, `humanizedKeyRegression.test.ts`, `no-silent-mutations.test.ts`, `settingsPageRegistry.test.ts`, `settingsCatalog.test.ts`, `SettingsCatalog.test.tsx`, component tests |
| Lint | `.github/scripts/related-tests.test.mjs` (file-reading tests listed in `.github/scripts/unit-always-tests.txt`), `integration-suites.test.mjs`, shard partition coverage |

Combined API + web PR rule: `apps/web/src/components/filters/filterFields.apiParity.test.ts:12-31` and
`apps/web/src/lib/executionRefusedFields.test.ts:22-33` read API source. No wave changes
`FILTER_FIELDS` or `EXECUTION_REFUSED_AGENT_FIELDS`; if one has to, that wave is one PR.

---

## W1a — Freshness API

**Goal:** stored membership stays correct for status and time-relative rules, every group reports when
it was last evaluated, a writer can refresh one, and the benchmark can measure org groups.

**Files:** `apps/api/migrations/2027-02-04-100000-device-groups-description-created-by.sql` (create);
`apps/api/src/db/schema/devices.ts`; `services/tenantExportPolicyRegistry.ts`; `routes/groups.ts`;
`services/groupMembership.ts`; `services/groupFilterRefs.ts`; `services/groupEvaluationRequests.ts`
(create); `jobs/orgGroupEvaluationJobs.ts` (create); `jobs/timeRelativeGroupSweep.ts` (create);
`jobs/deviceGroupJobs.ts`; `jobs/scheduleRegistry.ts`; `services/workerRegistry.ts`; the status
writers in C5; `events/deviceEvents.ts`; `services/aiToolsFleet.ts` (create sets `createdBy`);
`packages/shared/src/constants/errorCodes.ts`; `apps/api/scripts/partner-group-eval-benchmark{,.lib,.lib.test}.ts`;
tests named per task.

### Task 1: Columns and evaluation state

- [ ] Red: `apps/api/src/__tests__/integration/groupEvaluationState.integration.test.ts`:
  `org group create stamps createdBy and returns evaluation.state "current" with evaluatedAt after
  inline evaluation`; `org group PATCH of filterConditions bumps filterRevision and returns "pending"
  until evaluated`; `a failed evaluation leaves evaluatedAt unchanged`. Unit: `routes/groups.test.ts`
  `mapGroupRow returns evaluation for org groups` (C2 shape, `failedOrgs: 0`).
- [ ] Run: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/groupEvaluationState.integration.test.ts`. Expected: FAIL.
- [ ] Migration (C1, writes no rows) and Drizzle columns; export policy `included` for both.
- [ ] `routes/groups.ts`: C1 create fields, C2 mapping, org-branch revision bump; `evaluateGroupMembership` stamping (C2).
- [ ] `manage_groups` create sets `createdBy` (no tier or schema change beyond optional `description`
  in `aiToolSchemasFleet.ts:95-104`).
- [ ] Green, then `pnpm db:check-drift`; run `tenant-export-policy.integration.test.ts` and
  `tenantExportErasureRoundtrip.integration.test.ts`.
- [ ] Commit `feat(groups): org group evaluation state and created_by (#13117 W1a)`.

### Task 2: Org-group evaluation queue and Refresh

- [ ] Red: `jobs/orgGroupEvaluationJobs.test.ts` (`coalesces by group id`, `runs evaluateGroupMembership
  in a fresh system context`); `routes/groups.evaluate.test.ts`: `202 for a dynamic org group`,
  `429 GROUP_REFRESH_RATE_LIMITED on the second call within 60 s`, `400 for a static group`,
  `400 for a dynamic group with null filterConditions`,
  `403 for a partner group without partner-wide rights`, `404 for another org's group`.
- [ ] Implement C3 and C4; register the worker in `services/workerRegistry.ts` and update
  `services/workerRegistry.test.ts:30` and `services/workerEntrypointClosure.contract.test.ts:89`.
- [ ] One-shot `initial_stamp`: at worker init enqueue `requestOrgGroupEvaluation(id, 'initial_stamp')`
  for every dynamic org group with `evaluated_at IS NULL`, guarded by a Redis done-marker (precedent
  `jobs/ipClassifyBackfill.ts:40, :170-176, :200`).
- [ ] Classify the new job file in `__tests__/parkedFanout.contract.test.ts` if it reads `devices`.
- [ ] Green; commit.

### Task 3: Status transitions

- [ ] Red: `jobs/deviceGroupJobs.statusTransition.test.ts`: `no-op when from equals to`, `requests
  changedFields ['status'] on a transition`. Integration
  `groupStatusFreshness.integration.test.ts`: `a device going offline joins a status=offline group
  and leaves it when it comes back`; `a group not using status is not evaluated` (spy on the per-group
  evaluator); `ten flaps inside the coalescing window produce one job`.
- [ ] Implement C5 helper; call it after commit at each writer in C5 (read the previous status in the
  same statement that writes the new one, `RETURNING` the old value where the writer can).
- [ ] Green; commit.

### Task 4: Time-relative rules

- [ ] Red: `services/groupFilterRefs.test.ts`: `filterHasTimeRelativeRule` true for `withinLast`,
  `notWithinLast`, each `TIME_RELATIVE_FIELDS` member, nested groups; false otherwise; a parity test
  that `TIME_RELATIVE_GROUP_SQL` and the function agree on the same fixtures (integration).
  `timeRelativeGroupSweep.integration.test.ts`: `a lastSeenAt notWithinLast 7d group gains a device
  whose last heartbeat ages past 7 days on the next sweep`.
- [ ] Implement C5 sweep and cron key; `scheduleRegistry.contract.test.ts` green.
- [ ] Green; commit.

### Task 5: SQL candidate selection and changed-field counter

- [ ] Red: `services/groupMembership.discovery.test.ts`: candidates match C6 for `all`, `siteId`,
  overlap, empty field list, and no overlap (zero filter queries). Move the
  `getGroupsFilteringOnFields` cases from `events/deviceEvents.test.ts:41, :320-339`.
- [ ] Implement C6; delete `getGroupsFilteringOnFields`.
- [ ] Counter `breeze_device_group_reeval_changed_field_total{field}` in `jobs/deviceGroupJobs.ts`,
  registered on `metricsRegistry` (precedent `middleware/agentAuthNegativeCache.ts:68-80`),
  incremented once per field per processed job. Test: `counts each changed field once per job`.
- [ ] Green; commit.

### Task 6: Benchmark scenario (code only)

- [ ] Red: `partner-group-eval-benchmark.lib.test.ts` pins the C9 criteria (`toEqual` at :26) and
  `evaluateBenchmarkResult` fails each new measure at its threshold.
- [ ] Implement the scenario (C9). Not run in CI.
- [ ] Commit `perf(groups): org-group benchmark scenario (#13117 W1a)`.

**Exit:** whole API unit suite green; Integration Tests green; PR body states the C5 lag (15 minutes)
and that the benchmark has not been run. Docs: `apps/docs/.../features/device-groups.mdx` gains
"Evaluated at", Refresh and the 15-minute lag for time-relative rules.

## W1b — Widened sweep (conditional)

**Starts only** when O2 records a pass on #13117. Otherwise close the wave as not built (ruling 8a).

**Files:** `jobs/partnerGroupEvaluationJobs.ts` (`runPartnerGroupSweep` :172, org discovery :189-192);
test files named below.

- [ ] Red: `partnerGroupSweep.orgGroups.integration.test.ts`: `the sweep enqueues every dynamic org
  group once through requestOrgGroupEvaluation`; `one org's failure does not stop the others and is
  reported`.
- [ ] Replace the inline `software.%` org-group loop (:189-203) with enqueueing every dynamic org group
  (`periodic_sweep`) through C3, jittered like the partner heads. Keep the AggregateError behaviour for
  enqueue failures.
- [ ] Green; whole API unit suite; commit. PR body links the O2 numbers.

## W2a — Conversion job and `/filters` shim

**Goal:** saved filters can be converted into groups per region, after a readable dry run, while
every existing caller of `/filters` keeps working.

**Files:** `apps/api/migrations/2027-02-04-110000-saved-filters-converted-at.sql` (create);
`db/schema/filters.ts`; `services/tenantExportPolicyRegistry.ts:924`; `jobs/savedFilterConversion.ts`
(create); `apps/api/scripts/saved-filter-conversion-report.ts` (create); `apps/api/package.json`;
`routes/filters.ts`; `routes/groups.ts` (C10); `jobs/scheduleRegistry.ts`; `services/workerRegistry.ts`;
`system/connections/internalEnvVars.ts`; `.env.example`; `packages/shared/src/constants/errorCodes.ts`;
`apps/docs/src/content/docs/reference/{filters-and-search,api}.mdx`.

### Task 1: `converted_at`

- [ ] Red: extend `tenant-export-policy.integration.test.ts` expectations via the registry (column in
  `included`); run it — FAIL on the unclassified column after the migration.
- [ ] Migration `ADD COLUMN IF NOT EXISTS converted_at timestamptz` (no row writes); Drizzle;
  `included` at `tenantExportPolicyRegistry.ts:924`.
- [ ] Green; `pnpm db:check-drift`; commit.

### Task 2: Conversion job

- [ ] Red, unit `jobs/savedFilterConversion.test.ts`: `classifySavedFilter` returns each
  `SavedFilterSkipReason` for its fixture and `ok` for a valid rule; name suffixing is deterministic in
  id order and truncates to 255; `report` mode issues no write.
- [ ] Red, integration `savedFilterConversion.integration.test.ts` (no ambient context, real Postgres):
  - `enforce converts a valid row into a dynamic org group with the same id, name, description,
    created_by and timestamps, and sets converted_at`
  - `a second run converts nothing and creates no duplicate`
  - `a row inserted after the first run (old replica) converts on the next run`
  - `a group the user deleted after conversion is not re-created`
  - `a row whose id already exists as a group is skipped as id_conflict and left unconverted`
  - `each invalid fixture stays unconverted and is counted under its reason`
  - `the report counts rows created by site-restricted users and by partner users, and partner rows
    without orgId/groupId conditions`
  - `org erasure and org merge run cleanly between conversion and evaluation` (call
    `cascadeDeleteOrg` / the merge executor on a converted org)
- [ ] Implement C7 (job, env, worker entry, cron key, CLI script). Update `workerRegistry.test.ts:30`,
  `workerEntrypointClosure.contract.test.ts:89`, `envInventory.test.ts`, compose env coverage, and
  `.github/scripts/unit-always-tests.txt` if a new test reads files.
- [ ] Green; commit `feat(groups): saved filter conversion job, report mode (#13117 W2a)`.

### Task 3: Shim and unconverted list

- [ ] Red, `routes/filters.shim.test.ts`: every C8 row (list merge and `converted` flag, omitted when
  the group is gone, 410 with `SAVED_FILTER_CONVERTED` on PATCH and DELETE of a converted id, POST
  validation 400, `Deprecation` header present); `routes/groups.unconverted.test.ts`: C10 shape and org
  scoping.
- [ ] Implement C8 and C10. Keep audit resource type `saved_filter` for row writes.
- [ ] Docs: `filters-and-search.mdx` (saved filters become device groups; fix the "referenced by"
  sentence at :15), `api.mdx:1054-1064` (deprecation, sunset).
- [ ] Green; whole API unit suite; Integration Tests; commit.

**Exit:** merged and deployed with mode `report`; O4 runnable on every region. Nothing user-visible
changes in the web.

## W2b — Remove `manage_saved_filters`

**Goal:** one AI tool for saved sets. No alias (ruling 5a). `manage_groups` tiers are untouched.

### Task 1: Inventory stored flows (O6 feeds the PR body)

- [ ] Query per region, read-only after `set_config('breeze.scope','system',true)`:
  `SELECT count(*) FROM flows WHERE definition->'steps' @> '[{"tool":"manage_saved_filters"}]'`, and the
  same on `flow_versions.definition` (`db/schema/flows.ts:36,44`; `db/schema/flowRuns.ts:69,81`).
  Non-zero counts mean rewriting those steps to `manage_groups` in a migration in this PR (owner
  answer Q4 a).

### Task 2: Remove the tool

- [ ] Red: delete the tool from `services/aiToolsUI.ts` registration and run the whole API unit suite;
  the following fail and are updated in this task, each to drop the tool:
  - `services/aiAgentSdkTools.ts:853` (`TOOL_TIERS`) and the declaration :3039-3044
  - `services/aiToolSchemas.ts:2571` (`toolInputSchemas`)
  - `services/aiGuardrails.ts:298` (`TIER2_ACTIONS`), `:502` (`TIER1_READ_ACTIONS`), `:2489-2495` (`TOOL_PERMISSIONS`)
  - `services/aiToolMfaGate.ts:119`; `services/aiToolRateLimits.ts:180`
  - `services/mcpCoverage.ts:572`: `filters.ts` now maps to `{ tools: ['manage_groups'], note: 'saved filters are device groups (#13117); the CRUD shim retires in W6b' }`
  - `services/wisp/toolSubjects.ts:318` (`WISP_NON_FOCAL_TOOLS`); `services/aiAgents/agentToolCatalog.ts:441` (`TOOL_CAPABILITY`)
  - `services/llm/toolEval/goldenPrompts.ts:94`: re-point g72 to `{ tool: 'manage_groups', action: 'create' }` (count stays 144, `goldenPrompts.test.ts:50-51`)
  - `services/aiToolIndex.ts:40`: move "saved filters" vocabulary from `admin` to the `devices` domain; update the pin `aiToolIndex.test.ts:431` to the measured value and keep B1–B3 (:404-450) under budget
  - delete `services/aiToolsUI.ts`, its import and call (`aiTools.ts:114`, `:572`), and the key in `middleware/automationPrincipal.contract.test.ts:88`
  - tests: `aiAgentSdkTools.registryParity.contract.test.ts:358`, `aiGuardrailsAiDocs.parity.test.ts:165`,
    `aiAgents/agentToolCatalog.contract.test.ts:272`, `aiGuardrails.routeBinding.contract.test.ts:878-879`,
    `aiToolMfaGate.routeParity.contract.test.ts:101-102, :225`, `aiGuardrails.approvalScope.contract.test.ts:820-821, :1057`,
    `mcpToolPresentation.test.ts:50-51` (swap fixture), `flows/referenceFields.contract.test.ts:394` (snapshot line) and :84 comment,
    `__tests__/integration/aiToolsPsaAdminWritesScope.integration.test.ts:7, :35, :57, :212-230` (drop the block)
  - web `apps/web/src/components/ai-risk/tierConfig.ts:315, :394, :751, :1266` (checked by
    `aiGuardrailsTierConfig.parity.test.ts` and `agentToolCatalog.categoryParity.test.ts` on the API side, so this is one PR)
  - locales `apps/web/src/locales/*/settings.json:4252, :4830` in all 8
- [ ] Docs `features/ai.mdx:802-803`, `features/mcp-server.mdx:435`; regenerate
  `apps/api/src/data/docsIndex.json` with `npx tsx scripts/build-docs-index.ts` (`aiToolsDocs.test.ts:316-321`).
- [ ] Whole API unit suite and Test Web green; Integration Tests for the psa-admin suite.
- [ ] Commit `feat(ai): fold manage_saved_filters into manage_groups (#13117 W2b)`.

**Exit:** merged; tool-index byte totals equal or smaller than before (state both in the PR body).

## W3a — Device Groups page

**Goal:** the shared create dialog exists and the Device Groups page shows freshness, Refresh, the
unconverted list and "Monitor this group". UI rules: `docs/agents/ui-coherence.md` rules 13–14
(Dialog, not a hand-written overlay); the PR body carries the §6 statement.

**Files:** `DeviceGroupFormDialog.tsx` (create, C11); `DeviceGroupsPage.tsx`; `GroupEvaluationStatus.tsx`
(create); `PartnerGroupDetails.tsx`; `UnconvertedSavedFilters.tsx` (create);
`apps/web/src/components/monitoring/DeployMonitorDialog.tsx` (props :18-31); `MonitorEditor.tsx:1322-1331`;
locales; `apps/web/src/lib/__tests__/no-silent-mutations.test.ts` (add new files); `runActionAllowlist.ts`.

- [ ] Task 1 — Red `DeviceGroupFormDialog.test.tsx`: create posts through `runAction` with
  `ownerScope`, `filterConditions`, `description`; `initialFilter` prefills the builder; partner option
  disabled with reason when the filter has `orgId` or `groupId` (`partnerGroupFilterHasRefusedField`,
  `partnerGroups.ts:15-19`); edit mode PATCHes; a `withinLast`/`notWithinLast` condition shorter than
  15 minutes shows the lag hint (spec §4.8, uses `filterHasTimeRelativeRule` semantics on the client).
  Extract; `DeviceGroupsPage` uses it; `#create` still opens it. Green; commit.
- [ ] Task 2 — Red `GroupEvaluationStatus.test.tsx` (org copy "Evaluated <time>", partner copy
  unchanged, Refresh calls C4 and shows "Evaluating…", 429 shows the retry time). Implement; add
  `errors.json` copy for `GROUP_REFRESH_RATE_LIMITED` in 8 locales. Commit.
- [ ] Task 3 — Red `UnconvertedSavedFilters.test.tsx`: lists C10 rows with reason copy, JSON download,
  "Open in editor" links to `/devices#filtersV2=<encoded conditions>` (`filterUrl.ts`); hidden when
  empty. Implement; commit.
- [ ] Task 4 — Red `DeployMonitorDialog.test.tsx`: `preselectedGroupId` opens with level
  `device_group` and that group selected. Add props `preselectedGroupId?: string` and a monitor picker
  step when opened from a group ("Monitor this group" on the group row menu, `ActionMenu`). Commit.

**Exit:** Test Web green; PR body §6 statement (page type List; shared parts Dialog, ActionMenu,
EmptyState; hand-written overlays removed: 1, added: 0).

## W3b — Devices list on groups

**Files:** `DeviceGroupMenu.tsx` (create, C11) and test; delete `SavedViewsMenu.tsx` and
`SavedViewsMenu.test.tsx`; `DeviceFilterToolbar.tsx:27, :56, :209, :440-442, :465`;
`FilterAddDropdown.tsx:125-134`; `DevicesPage.tsx:767, :2544`; toolbar test mocks
(`DeviceFilterToolbar.test.tsx:28-29`, `DeviceFilterToolbar.customFields.test.tsx:50`);
`no-silent-mutations.test.ts:76` (swap entry); locales (`devices.json:3846-3865`).

- [ ] Task 1 — Red `DeviceGroupMenu.test.tsx` (the menu button is labelled "Groups", owner answer Q2):
  - lists groups from `/device-groups?ownerScope=all` with "Created by me" and "All" sections and an
    "All orgs" badge
  - choosing a group calls `onApply({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] })`
    and shows its `GroupEvaluationStatus`
  - the default star stores the group id under `breeze.devices.defaultView` and applies it once when
    `value` is null; a stored id that is not a visible group is ignored
  - a "Saved filters" legacy section lists `GET /filters` items with `converted: false` and applies
    their conditions; hidden when there are none
  - "Edit rule" applies the group's `filterConditions` as the advanced filter
  Implement; delete `SavedViewsMenu`; commit.
- [ ] Task 2 — Red: **Save as group** opens `DeviceGroupFormDialog` with `initialFilter = value` and
  `notSaved` listing active search text, VPN facet, device class and non-default sort; the toolbar
  "New group" opens the same dialog (no navigation). Implement; commit.
- [ ] Task 3 — Red: **Make partner-wide** shows only when the all-organizations view is active,
  `canCreatePartnerGroup` is true (`partnerGroups.ts:34`) and the group is org-owned with no
  `orgId`/`groupId` condition; it POSTs `ownerScope: 'partner'` with the same rule through `runAction`
  and leaves the org group. Implement; commit.
- [ ] Task 4 — Changing an opened group's rule offers "Save as new group" and, for writers, "Update
  group" behind `ConfirmDialog`. Test, implement, commit.

**Exit:** Test Web green; locale keys added and retired in all 8; `humanizedKeyBaseline.json` entries
for retired keys removed; §6 statement in the PR body.

## W3c — Pickers, Alerts list, settings redirect

**Files:** `filters/DeviceTargetSelector.tsx:46, :105, :119-120, :192-201, :225-235, :356-370` and test;
`filters/DeviceFilterBar.tsx:3, :12, :40, :47-88, :105-118` and
`DeviceFilterBar.customFields.test.tsx:34, :60-62`; `DeploymentWizard.tsx:1083-1088`;
`pages/settings/filters.astro`; delete `settings/SavedFiltersPage.tsx`, `filters/SavedFilterList.tsx`
and test, export at `filters/index.ts:10`; `lib/settingsCatalog.ts:110`; `lib/settingsCatalog.test.ts:120`;
`components/settings/SettingsCatalog.test.tsx:56`; `no-silent-mutations.test.ts:74`; locales
(`common.json:76, :501-522, :538-539`, `settings.json:6149-6152`, `pages.json:150`) and
`locales/humanizedKeyBaseline.json:879, :1135, :3980`.

- [ ] Task 1 — Red `DeviceTargetSelector.test.tsx`: no `/filters` request in any mode; filter mode
  shows **Save as group**, which opens `DeviceGroupFormDialog` and on save switches the target to
  `{ type: 'groups', groupIds: [id] }`; stored `type: 'filter'` targets render unchanged. Drop the
  `showSavedFilters` prop and its call-site arguments. Commit.
- [ ] Task 2 — Red `DeviceFilterBar.customFields.test.tsx`: no saved-filter select; Alerts list
  (`AlertsPage.tsx:721-725`) renders without it. Remove; commit.
- [ ] Task 3 — `pages/settings/filters.astro` becomes `return Astro.redirect('/devices/groups', 301);`;
  remove the catalog entry and update both catalog tests; `settingsPageRegistry.test.ts` passes via
  the redirect (:43-58). Delete the settings components and their keys. Commit.
- [ ] Task 4 — Search synonyms (spec §4.1, `docs/agents/ui-coherence.md:234`): the Device groups entry
  in the command palette also matches "filter", "view", "saved search", "collection". Locate the
  palette's entry list first (not mapped in this plan); test that each synonym returns Device groups.
- [ ] Docs: `features/devices.mdx:50, :436`, `getting-started/introduction.mdx:60`,
  `features/device-groups.mdx` (Save as group, groups menu, Make partner-wide).

**Exit:** Test Web green; settings rule 9 count in PR body (3 places before, 1 after); no web caller of
`/filters` except `DeviceGroupMenu`'s legacy section and the permanent `POST /filters/preview`.

## W4 — Partner groups for partner-wide automations

**Goal:** a partner-wide automation may target groups of its own partner; it resolves them per owner
org from stored membership. Org-owned automations keep refusing partner groups.

**Files:** `services/automationTargetValidation.ts:47-99`; `routes/automations.ts:1427, :1557-1563`;
`services/automationRuntime.ts:1086-1151, :1159-1202`; `services/deploymentTargetResolver.ts:185-204`;
`services/deviceGroupOwnership.ts`; `AutomationForm.tsx:705-726`; `DeviceTargetSelector.tsx:178`;
`locales/*/scripts.json:216-217`.

- [ ] Task 1 — Red `automationTargetValidation.test.ts`: partner-owned automation with its own
  partner's group → valid; another partner's group → `PARTNER_GROUP_TARGET_UNSUPPORTED`; org-owned
  automation with a partner group → refused as today; partner-owned with an org group → refused as today
  (`PARTNER_WIDE_ID_TARGET_ERROR`, :31-32, :74). Implement in `validateAutomationTargetConditions`
  using `findPartnerOwnedGroupIds` (`deviceGroupOwnership.ts:37-72`) plus an explicit
  `partner_id = owner.partnerId` check. Commit.
- [ ] Task 2 — Red integration `partnerWideAutomationGroupTarget.integration.test.ts`: a partner-wide
  automation on a partner group runs on members in two orgs and nothing else; a member moved to an org
  of another partner drops out; a group whose rule the existing gate refuses for execution resolves to
  zero devices and fails the run visibly, exactly as an org group does today
  (`automationGroupTargetFanout.integration.test.ts:176` is the shape to copy).
- [ ] Implement in `resolveAutomationTargetsDetailed` (:1141-1151): for a partner-owned automation,
  per owner org (`automationOwnerOrgIds` :260-283) read memberships of the group with
  `groupOwnerMatchesMembershipOrg()` (`deviceGroupOwnership.ts:15-20`) and `deviceGroups.partnerId =
  automation.partnerId`, apply the same execution-refused filtering the org path applies
  (`filterOutExecutionRefusedGroups`, extended to read partner-owned groups by the automation's
  partner), and keep the run's existing admission and lock checks (:3156-3163, :3236-3286) as they are.
- [ ] Task 3 — Web: `DeviceTargetSelector` gains `groupOwnerScope?: 'organization' | 'partner'`
  (fetch `/device-groups?ownerScope=partner`); `AutomationForm` partner-wide modes become
  `['all','groups','filter']`; retire `automationForm.partnerGroupsNote` in 8 locales.
  `AutomationForm.groups.test.tsx` red first. One PR with the API tasks.
- [ ] Docs `device-groups.mdx`: partner groups as automation targets.

**Exit:** Integration Tests green; whole API unit suite green.

## W5a — Partner groups for fleet-scope script runs

**Files:** `services/scriptRunTargets.ts:36, :79-129, :165-216`; `routes/scripts.ts:1311-1489`;
`services/scriptExecution.ts:133-139, :393-431, :518-520`; `components/scripts/GroupTargetPicker.tsx:80`;
`ScriptExecutionModal.tsx:83-100, :530-536`.

- [ ] Task 1 — Red `scriptRunTargets.test.ts`: a partner user with `canManagePartnerWidePolicies`
  and no site restriction may target their partner's group; selected-access → 403; site-restricted →
  403; another partner's group → `PARTNER_GROUP_TARGET_UNSUPPORTED`; the aggregate cap
  (`MAX_SCRIPT_RUN_TARGETS = 500`, :36) applies across orgs. Implement: replace the two refusals
  (:79-82, :90-93) with an owner check for that caller class, and resolve per org through membership.
- [ ] Task 2 — Red integration `scriptRunPartnerGroup.integration.test.ts`: one request, members in two
  orgs, one batch per org (:393-431), one `script.execute_group_target` audit per org carrying the
  admission `requestId`; device ids fixed at admission (a member joining after admission is not run).
  Implement the per-org audit in `routes/scripts.ts` (:1461-1489).
- [ ] Task 3 — Web: `GroupTargetPicker` lists partner groups in fleet scope for partner-wide users;
  tests first.
- [ ] The AI script path (`actionIntents/runScriptGroupTarget.ts:83-150`) is unchanged.

**Exit:** Integration Tests green.

## W5b — Partner groups for fleet-scope software deployments

**Moved out of this feature (owner answer Q3 b, 2026-12-04): tracked as #13183. Not dispatched from this plan; the text below is kept as that issue's starting point.** Software deployment rows are single-org (`db/schema/software.ts:110`), so a
partner-group deployment creates one deployment per member org in one request.

- [ ] Migration `2027-02-04-120000-software-deployments-request-id.sql`: `request_id uuid NULL` and a
  unique index `(request_id, org_id)`; export `included`; `pnpm db:check-drift`.
- [ ] Red integration `softwareDeploymentPartnerGroup.integration.test.ts`: `POST /software/deployments`
  in fleet scope with a partner group creates one deployment per org with members, each audited with
  the shared `request_id`; a retried request with the same `requestId` creates nothing new; selected
  access, site restriction and another partner's group are refused.
- [ ] Implement in `routes/software.ts:1135-1163` and `services/softwareDeploymentOps.ts:461-543`;
  per org, its own transaction; per-org catalog validation as today.
- [ ] Web: `DeploymentWizard.tsx:1083-1091` offers partner groups in fleet scope; tests first.

**Exit:** Integration Tests green.

## W6a — Conversion on by default (next release)

- [ ] Red `config` test: unset `SAVED_FILTER_CONVERSION_MODE` resolves to `enforce`.
- [ ] Default `enforce`; set the `Sunset` date (the W6b release) in C8 headers; release note: "Saved
  filters are now device groups. Upgrade through this release before the next one, which removes the
  saved-filter table."

## W6b — Remove `saved_filters` (release after W6a)

Everything listed here exists only for the shim; the wave is complete when this list is empty.

- [ ] Migration `<date>-drop-saved-filters.sql`: elect system scope; `DO $$` block that counts rows with
  `converted_at IS NULL` and `RAISE WARNING 'dropping % unconverted saved filters', n` when non-zero;
  `DROP TABLE IF EXISTS saved_filters`.
- [ ] Remove in the same PR: `tenantCascade.ts:999`, `orgMergeRegistry.ts:1317`,
  `tenantExportPolicyRegistry.ts:924` (no device or user list names the table); `db/schema/filters.ts`
  and its barrel export; `routes/filters.ts` CRUD routes (keep `POST /preview`; `index.ts:1155` mount
  stays); `mcpCoverage.ts` note; C10 endpoint and `UnconvertedSavedFilters.tsx`;
  `DeviceGroupMenu` legacy section; `jobs/savedFilterConversion.ts`, its worker entry, cron key, env
  var registration and CLI script; `SAVED_FILTER_CONVERTED` error code; docs `api.mdx` section.
- [ ] Keep: audit resource type `saved_filter` and its label (`apps/web/src/locales/*/admin.json:1182`).
- [ ] Integration Tests: `tenantCascade.integration.test.ts`, `tenant-export-policy.integration.test.ts`,
  `tenantExportErasureRoundtrip.integration.test.ts`, `orgMergeRegistry.integration.test.ts`; plus the
  whole API unit suite (`orgMerge.test.ts` reds only there).

---

## Spec deviations

All eight accepted by the owner at Gate B (2026-12-04, "approve recommendations").

1. **Conversion marks `saved_filters.converted_at` instead of deleting the row** (spec §4.5 step 2).
   The shim must serve a converted id from its group and keep unconverted rows editable, and a marked
   row cannot be converted twice. It adds one column to an org-cascade table, classified `included`.
2. **Shim `PATCH`/`DELETE` keep working on unconverted rows** and answer 410 only for converted ids
   (ruling 3). Before switch-on the current web uses both; after it, they let a user fix or discard an
   invalid row.
3. **Switch-on also waits for W3 in that region**, because the pre-W3 web edits through `PATCH`.
4. **W6 is two releases** (W6a default on, W6b drop) so self-hosted installs convert before the table
   goes. See Q1.
5. **Per-row transactions**, not one per org (spec §4.5), as instructed for this plan.
6. **Org groups need new stamping and a revision bump**: today only partner groups maintain
   `evaluated_at` and `filter_revision` (`routes/groups.ts:888-900`, `partnerGroupEvaluationJobs.ts:161-162`).
7. The SQL overlap the spec cites at `events/deviceEvents.ts:128` belongs to a function with no
   caller; W1a moves the predicate into the per-device path and deletes that function.
8. Golden prompt g72 is re-pointed to `manage_groups` rather than deleted, keeping the pinned count.

## Owner answers (Gate B, 2026-12-04)

The owner approved every recommendation: Q1 (a), Q2 (a), Q3 (b, follow-up #13183), Q4 (a). The
questions as asked are kept below for the record.

### Questions as asked

- **Q1. Self-hosted rollout.** (a) `report` in release N, `enforce` default in N+1, drop in N+2 with a
  warning count; an install that skips N+1 loses its unconverted filters. (b) Keep the conversion job
  and the table one more release (drop in N+3). (c) N+1 refuses to drop and leaves the table until
  empty (schema drift). **Recommend (a)** with the release note in W6a.
- **Q2. Menu label.** The glossary reserves "view" for presentation, but spec §4.3 calls the menu
  "Views". (a) Label it "Groups"; (b) keep "Views". **Recommend (a).**
- **Q3. W5b scope.** Deployments are one org per row, so W5b needs a migration and per-org creation.
  (a) Keep W5b in this feature; (b) move it to a follow-up issue and close the feature after W5a.
  **Recommend (b)**: W5a gives fleet-scope runs today, and W5b is the only wave that changes a
  deployment table.
- **Q4 (only if O6 finds stored flows naming `manage_saved_filters`).** (a) Rewrite those steps to
  `manage_groups` in a migration; (b) leave them to fail visibly with an upgrade note. **Recommend (a).**
