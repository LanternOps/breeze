---
tracking_issue: LanternOps/breeze#13824
---

# Reviewed Group Membership and Multiple Triggers — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A device group whose rule uses a value the device reports becomes a valid execution target
through reviewed membership (the rule proposes, a person admits), every target picker says before saving
what a feature will do with a group, every run that reaches no device is recorded as skipped, and a
config-policy automation (later a flow) can carry several triggers with per-device de-duplication.

**Architecture:** The execution-target judge learns a "reviewed" verdict and keeps walking the reference
graph so hard refusals still win. A new tenant table, `device_group_admissions`, holds a person's
decisions beside the rule's memberships. One shared member reader replaces every execution path's own
membership read; it returns stored members for ordinary groups and admitted rows for reviewed groups.
The reader ships dark (reviewed groups still refused) and is switched on in the same wave that lets a
person admit. Config-policy automation items gain a stable key, so their run history and later their
triggers survive the policy save that rewrites their rows. Part B adds a shared trigger shape, a child
trigger table under config-policy automations, and de-duplication in the automation worker; flows take
the same shape in a new document version.

**Tech Stack:** PostgreSQL + Drizzle (forced RLS), Hono/TypeScript API, BullMQ + Redis, Zod validators in
`packages/shared`, Astro + React web, Vitest unit and integration suites.

**Spec:** `docs/superpowers/specs/devices/2026-12-06-reviewed-group-membership-and-multiple-triggers-spec.md`
(rulings in §8, 2026-12-11; code re-check in §0). § numbers below refer to it.

**Written against:** `origin/main` at `49f8db3f43`. Every `path:line` is from that revision; re-check
before editing, lines drift. Paths are relative to `apps/api/src/` unless they start with `apps/`,
`packages/`, `docs/` or `.github/`.

**Read before any wave:** `CLAUDE.md`, `docs/agents/tenancy-rls.md`, `docs/agents/testing.md` and the
`breeze-testing` skill; `apps/api/migrations/README.md` (waves with a migration); `docs/agents/ui-coherence.md`
and `docs/agents/settings.md` (web waves).

## Global Constraints

- **No silent change in who a job runs on.** Until a person admits a device, a reviewed group runs on no
  device, exactly as it is skipped today. Pins and hand-adds are not admissions. Inline filters and
  automation target conditions that use a device-reported field, or reference a reviewed group with any
  operator, stay refused (§4.A.4).
- **A device cannot add or remove itself.** Only a person's decision creates or ends an `admitted` row,
  except the server-controlled events in §4.A.3 (delete, decommission, org move, leaving a site-bound
  group's site, organization leaving a partner-wide group's partner).
- **Who admits** (rulings 2, 3): an interactive user session (`requireInteractiveSession()`,
  `middleware/auth.ts:121`), MFA through `requireMfa()` (`:1154`, the check script
  runs use; Q1), `devices:write` and `devices:execute`, access to the device's organization and site; for a
  partner-wide group also `canManagePartnerWidePolicies`
  (`services/partnerWideAccess.ts:26`). API keys, MCP OAuth clients, AI agents and flow principals get 403
  with no write, whatever the MFA setting (ruling 5).
- **No automatic admission** of any kind (ruling 4). **No notification** for proposals beyond in-product
  counts (ruling 7).
- **Execution gating rules are unchanged.** No task edits `EXECUTION_REFUSED_AGENT_FIELDS`
  (`services/filterEngine.ts:130-151`) or the web copy `apps/web/src/lib/executionRefusedFields.ts`. If a
  wave has to, it is one combined API + web PR (`executionRefusedFields.test.ts` reads API source).
- **Per-request admission cap:** 1,000 device ids. **Verdict request cap:** 20 group ids.
- **Triggers** (rulings 8, 9): 0 to 5 per job; at most 3 `schedule`; at most one `event` per event type;
  at most one `webhook`, flows only. Quiet period default 60 minutes, range 0 to 1,440. Event rate limit 60
  event-started device runs per job per minute. Standalone Jobs get no trigger list.
- Request path uses `withDbAccessContext`; jobs use `runOutsideDbContext(() => withSystemDbAccessContext(...))`.
  A caught query failure is isolated with `withDbTransaction`, catch outside, never beside siblings in a
  `Promise.all` (`docs/agents/tenancy-rls.md`).
- Web mutations go through `runAction`; transient UI state lives in `window.location.hash`. Shared parts
  only: `Dialog`, `ConfirmDialog`, `EntityLink`, `EmptyState`, `FilterSelect`, `lib/dateTimeFormat.ts`.
- Every new or removed `en` locale key changes in all 8 locales (`apps/web/src/lib/i18n/localeParity.test.ts`).
- Public repository: no person, customer or company names; no internal hosts or IPs in code, tests,
  commits or PR bodies. PR bodies describe what the product does.
- After the last commit of every API wave, run the **whole** API unit suite (`cd apps/api && npx vitest
  run`): registry contracts (`orgMerge.test.ts`, AI tool registries) fail only in the full run.
- Settings rule 9 (every PR that touches a group or policy screen): no setting is added; places a group's
  execution set is configured: 1 before, 1 after. The quiet period is a field of the job.

## Review Focus

Inputs the spec implies that no happy-path test reaches. Each has a test in the task named.

1. **A rule edit that moves a group into or out of review while jobs use it, including an edit of an
   inner group that changes the groups referencing it, or a change from dynamic to static.** Every
   group whose reviewability changes is listed; leaving review is refused without a confirmation bound
   to each revision; an AI or MCP caller cannot confirm leaving (A3a Task 3).
2. **A device that reports its way into a reviewed group, flaps, or reports its way out.** It is a
   proposal and runs nothing; an admitted device that stops matching keeps running until a person
   removes it (A2b Task 3 behaviour matrix, A3a Task 1).
3. **A stale admission screen.** The person admits 133 devices from a page loaded before a rule edit:
   409 `GROUP_REVISION_CHANGED`, nothing written; ids that are no longer members are answered per id
   (A3a Task 1).
4. **A device that comes online at 06:10 for a job scheduled 06:15, or reconnects 50 times in an
   hour.** One run; the slot counts it as covered; the flapping device runs once per quiet period
   (B1b Task 2).
5. **A group that references a reviewed group, or a reviewed group that also has a cycle or an
   unavailable reference deeper down.** The hard refusal wins at any depth; the referencing group needs
   its own admissions (A2a Task 2).

---

## Waves

Each row is one PR off `main`, never stacked. An API PR and the web PR of the same wave letter are
written in parallel against the contract in this plan; the web PR merges after its API PR.

| Wave | Scope | Depends on (merged) | Exit criterion |
|---|---|---|---|
| A0a | API: `POST /groups/execution-verdicts`, policy-assignment effect per feature | — | merged; Test API green |
| A0b | Web: picker messages from the server verdict in every group picker | A0a | merged; Test Web green |
| A1a | API: `skipped` run status, `skip_reason`, `devices_not_admitted`; not-run path writes `skipped`; stable automation item key; config-policy item run list; partner-owned policy runs readable (list and detail) | — | merged; Integration Tests green incl. export suites |
| A1b | Web: run history shows skipped runs; per-item run history from the policy Automation tab | A1a | merged |
| A2a | API: `device_group_admissions` table, RLS, registrations, server-controlled deletes; judge "reviewed" verdict with continued walk (dark) | — | merged; Integration Tests green incl. cascade and export suites |
| A2b | API: shared member reader; device-scope winner selection moved (dark) | A2a | merged; Integration Tests green |
| A2c | API: group-scope expansion and flows moved; contract and upgrade-snapshot tests (dark) | A2b | merged; Integration Tests green; operator step O2 recorded |
| A3a | API: admissions routes, group execution summary, review-change confirmation, consumers lookup, audit; reader honours admissions (switch-on) | A2c | merged; Integration Tests green |
| A3b | Web: Admission column, filter and bulk actions on the Devices list; Device Groups counts and filter; picker counts; save confirmations; run-history counts | A3a | merged; Test Web green |
| A4a | API: partner-wide groups, cross-organization review and per-organization audit | A3a | merged; Integration Tests green |
| A4b | Web: partner-wide review in the all-organizations Devices list | A4a, A3b | merged |
| A5 | API: `manage_groups` `review_state` action, approval text for review changes | A3a | whole API unit suite green; tool-index budget stated |
| B1a | Shared + API: trigger schema, `config_policy_automation_triggers`, backfill, save path, export projection; one trigger per item until B1b | A1a, A2b | merged; Integration Tests green |
| B1b | API: worker runs every trigger, de-duplication, quiet period, event rate limit, run trigger columns; cap raised to 5 | B1a **released**, A3a | merged; Integration Tests green |
| B1c | Web: Automation tab triggers list and quiet period; run history trigger column and counters | B1a (merge after B1b) | merged |
| B2a | Shared + API: flow document v2 `triggers` | B1a | merged |
| B2b | Web: flow editor trigger list | B2a **deployed** | merged |
| B3 | API: drop the legacy single-trigger columns (release after B1b ships) | B1b released | Integration Tests green |

Sub-issues of #13824: A0a #13825, A0b #13826, A1a #13827, A1b #13828, A2a #13829, A2b #13830,
A2c #13831, A3a #13832, A3b #13833, A4a #13834, A4b #13835, A5 #13836, B1a #13837, B1b #13838,
B1c #13839, B2a #13840, B2b #13841, B3 #13842.

Branches: `feature/13824-reviewed-membership-triggers/wave-<sub-issue#>`, one PR per row, body
`Closes #<sub-issue#>`. GitHub state is the source of truth, not this table.

## Sequencing and gates

1. **Start in parallel** (Q5): A0a, A1a, A2a (file-disjoint; see each wave's file
   list). A0b and A1b start at the same time against their contracts. B1a starts when A1a and A2b have
   merged: A1a changes the same item settings, decomposition and export projection, and A2b edits
   `featureConfigResolver.ts` and `configurationPolicy.ts`, which B1a also edits.
2. **A2b waits for A2a, A2c for A2b; A3a waits for A2c** and for operator step O2 (reader cost). Part A's
   user-visible change happens only in A3a.
3. **A4a and A5 wait for A3a.** A4b waits for A4a and A3b.
4. **B1b waits until B1a is released and deployed everywhere, and until A3a has merged** (its event and
   schedule parity test covers a reviewed group with admissions, read through the A2b reader). During a rolling deploy an older replica
   saves a policy by deleting and re-inserting its automation rows, which drops trigger rows; until every
   replica runs B1a code, reads fall back to the legacy single trigger, and the cap stays at one. B1c is
   developed beside B1b and merges after it, so the web never offers a second trigger the API refuses.
5. **B2a waits for B1a** (shared schema) and may run beside B1b. **B2b merges only after B2a is
   deployed**: the runtime must read both document versions (per-trigger schedule cursors, event
   discovery for v1 and v2) before the editor publishes v2.
6. **B3** is cut into the release after the one that carries B1b (rolling-deploy compatibility, §4.B.3).
7. A stacked PR (base ≠ `main`) runs no CI. Never stack; if you must, `gh workflow run CI --ref <branch>`.
8. `pnpm test` runs neither the RLS coverage contract nor the integration suites. A wave that touches a
   tenant table, a migration or an RLS policy runs `pnpm test-stack up`, the named integration files,
   and `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`, then
   `pnpm test-stack down`. The org-cascade (`tenantCascade`), merge (`orgMergeRegistry`) and
   export-policy (`tenant-export-policy`, `tenantExportErasureRoundtrip`) suites fail only under
   **Integration Tests**, never in Test API.

## Operator steps and owner items

| Id | When | Who | What | Output goes to |
|---|---|---|---|---|
| O1 | before A3a merges | operator | Per region, read-only after `set_config('breeze.scope','system',true)`: count device groups the judge refuses for device-reported fields, the pinned and hand-added members in them, and config-policy automations per `trigger_type` | #9900 comment (counts only) |
| O2 | A2b merged, before A3a merges | operator | Run the reader benchmark (A2b Task 3) on a production-class Postgres: group scope at 20,000 members and device scope with 500 admitted groups | A3a PR body; go / no-go on #9900 |
| O3 | B1a deployed, per region | operator | Read-only: trigger rows equal `schedule` + `event` automations; zero for `manual` | #9900 (counts only) |
| O4 | before the release that carries A3a | owner | Read the upgrade note (`deploy/upgrades.mdx`) and the release-note paragraph for reviewed groups | release PR |
| O5 | before B3 | owner | Confirm B3 goes into the release after B1b's | release planning |
| O6 | plan approval | owner | done 2026-12-11 (see "Owner rulings") | #9900 |

## Migration slots

Newest committed migration at `49f8db3f43`: `2027-02-16-210000-webhook-deliveries-generation-backfill.sql`.
Distinct slots, in expected merge order. Re-check against `origin/main` when the wave starts and again
before enqueue; if a newer migration merged, rename yours before merging (never after). The pre-push hook
runs `check-migration-naming.sh --against-ref origin/main`.
`2027-02-16-220000-device-groups-evaluation-failure-and-fan-out-mark.sql` (PR #13821) is expected on main
first; the slots listed below already sort after it.

| Wave | File | Writes rows |
|---|---|---|
| A1a | `2027-02-17-100000-automation-run-status-skipped.sql` (enum value only) | no |
| A1a | `2027-02-17-100100-automation-runs-skip-reason.sql` (columns `skip_reason`, `devices_not_admitted`, `config_item_key`; partner SELECT policy) | no |
| A1a | `2027-02-17-100150-automation-runs-terminal-index-skipped.sql` (`-- @no-transaction`: `CREATE INDEX CONCURRENTLY` the terminal index with `skipped`, then `DROP INDEX CONCURRENTLY` the old one) | no |
| A1a | `2027-02-17-100200-config-policy-automation-item-key.sql` (item key, backfill, export projection) | yes (backfill) |
| A2a | `2027-02-17-110000-device-group-admissions.sql` | no |
| B1a | `2027-02-17-120000-config-policy-automation-triggers.sql` | yes (backfill) |
| B1b | `2027-02-17-130000-automation-runs-trigger-key.sql` | no |
| B3 | `<date after the newest>-drop-config-policy-automation-trigger-columns.sql` | no |

Rules for every file: idempotent, no inner `BEGIN;`/`COMMIT;`, `SELECT set_config('breeze.scope',
'system', true);` before the first row write (`db/migrationRlsScope.test.ts`), RLS in the creating file,
never edit a shipped file, then `pnpm db:check-drift` and
`pnpm --filter @breeze/api test --run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts src/db/migrationPartnerExportLocks.test.ts`.

## Contracts between waves

A wave's implementer sees only their own wave. These names and shapes are shared; a wave that changes
one updates it here in the same PR.

### C1. Group execution summary and verdict endpoint (A0a; extended in A3a)

`packages/shared/src/types/deviceGroupExecution.ts` (new):

```ts
export type GroupExecutionSource = 'members' | 'admissions' | 'refused';
export interface GroupExecutionSummary {
  source: GroupExecutionSource;
  reason?: 'refused_fields' | 'unavailable' | 'cycle' | 'limit' | 'unexplained_members' | 'unreadable_rules';
  fields?: string[];          // device-reported fields that make the group reviewed or refused
  causeGroupId?: string;      // the group in the reference graph that decided
  memberCount: number;        // stored members
  admitted?: number;          // source 'admissions' only (A3a)
  proposed?: number;          // A3a
  removalProposed?: number;   // A3a
}
export interface PolicyAssignmentEffect { skips: string[]; applies: string[] } // ConfigFeatureType values
```

`POST /groups/execution-verdicts` in `routes/groupsExecution.ts` (new, registered in `routes/groups.ts`
before `/:id`), `devices:read`. Body `{ groupIds: string[] (1..20, uuids), policyId?: string }`. Response
`{ data: Array<{ groupId: string; execution: GroupExecutionSummary; policyEffect?: PolicyAssignmentEffect }> }`.
A group the caller cannot read is answered `{ source: 'refused', reason: 'unavailable' }` with
`memberCount: 0` (no existence leak). The verdict does not depend on the caller, but what it says does:
when the group that decided (`causeGroupId`) is one the requested group's rules reference and the caller
cannot read it (`canReadGroup`, `groupSiteAllowed`, or not found), the answer is `{ source: 'refused',
reason: 'unavailable' }` with no `fields` and no `causeGroupId` (`services/groupRefusalDisclosure.ts`; the
save rule's 400 body, its warnings and the policy-assignment notice report the same way). Shipped in A3a
(`services/groupExecutionSummary.ts`, `summarizeGroupExecution`, shared by this endpoint, the group list,
read and save answers and the assistant's `manage_groups get`): while reviewed groups run a reviewable group
answers `source: 'admissions'` with `fields`/`causeGroupId` (same disclosure rule), `memberCount` (stored
members the caller's organizations hold, proposals included), `admitted`, `proposed` and `removalProposed`
(`admissionSummaryCounts`, `services/groupAdmissions.ts`); a group with no answer is `UNAVAILABLE_EXECUTION`
(`{ source: 'refused', reason: 'unavailable', memberCount: 0 }`). `policyEffect` treats every group that is
not refused (an admissions group included) as `applies`. The save rule and the
notice take client-supplied ids, so they check the requested group too: one the caller cannot read is treated as
not found, as on this endpoint (no refusal, warning or notice for it). One `judgeGroupGraph` call for all ids. Until A3a, a group whose only
refusal is device-reported fields answers `source: 'refused', reason: 'refused_fields'`. `policyEffect`
lists, for the policy's linked feature types, which are `execution_gated`
(`packages/shared/src/constants/configFeatureTypes.ts`) and would skip the group, and which apply.

### C2. Run status and skip reasons (A1a)

- Enum `automation_run_status` gains `skipped` (own migration file). Drizzle `db/schema/automations.ts:18`.
- `automation_runs` columns: `skip_reason varchar(64) NULL`, `devices_not_admitted integer NULL`,
  `config_item_key uuid NULL`. The status lists that name every run status gain `skipped`:
  `packages/shared/src/types/index.ts:531`, `apps/api/src/openapi.ts:777, :4743`,
  `services/automationRuntime.ts:95`.
- The terminal-status index `automation_runs_terminal_completed_idx` was built concurrently
  (`migrations/2027-01-23-130000-history-retention-indexes.sql`); its replacement with `skipped` is built
  concurrently in its own `-- @no-transaction` file under a new name, then the old one dropped
  concurrently. Its predicate equals the retention job's `WHERE` exactly (`jobs/historyRetention/runHistory.ts:42-48`).
- `packages/shared/src/constants/automationRunSkipReasons.ts`:
  `export const AUTOMATION_RUN_SKIP_REASONS = ['no_target_devices', 'no_admitted_members', 'policy_inactive', 'all_devices_in_maintenance'] as const;`
- `recordSlotNotRun` (`jobs/automationWorker.ts:1588-1611`) has four callers (`:1616`, `:1669`, `:1711`,
  `:1755`) and a `status` parameter. A deliberate skip (`completed` today) writes `status 'skipped'` and
  `skip_reason`; a call that writes `failed` (`:1711` when it fails, `:1755`) stays `failed` with no
  `skip_reason`. Both keep the `:not-run` occurrence key (`CONFIG_POLICY_NOT_RUN_SUFFIX`).
- **Stable item key.** `config_policy_automations.item_key uuid NOT NULL DEFAULT gen_random_uuid()` and the automation item's
  settings field `itemKey` (uuid). The save copies `itemKey` onto every re-inserted row
  (`services/configurationPolicy.ts:1134-1139` decompose, `:1579` delete) and generates one for a new
  item; reads return it (`:1677-1693`). Runs record `automation_runs.config_item_key uuid NULL` and keep
  `config_item_name` as the name at run time. Backfill: system scope, the configuration-material lock
  pair (`breeze_partner_export_lock_partners_exclusive`, then
  `breeze_partner_export_lock_orgs_under_exclusive_partners`), `item_key` on every row (retired rows
  too) and each live row's key written into the link settings (`jsonb_set` per item, by position),
  counts raised as `NOTICE`. The
  canonical export projection (latest `migrations/2027-01-28-100000-maintenance-window-day.sql:72-77`)
  is redefined to serialize `itemKey`. A legacy replica's save during the rolling deploy inserts rows
  that take the column default, so it mints new keys once; that item's history then starts again (older
  runs stay listed at policy level). The release note says so.
- `GET /configuration-policies/:id/automation-runs?itemKey=<uuid>&cursor=<runId>&limit=<1..100>` in
  `routes/configurationPolicies/automationRuns.ts` (new): runs where `config_item_key = itemKey` under any
  assigned policy the caller can read (an item defined on `:id` runs under every policy that inherits it;
  runs record the assigned policy, `automationWorker.ts:1595`), newest first, keyset on `(started_at, id)`. Without
  `itemKey`: every run of the policy, including older runs that carry only a name. Item shape: the
  `/automations/:id/runs` item plus `itemName`, `skipReason`, `devicesNotAdmitted`. Read authorization is
  the policy's own read (`routes/configurationPolicies/crud.ts` GET `/:id`), including partner-owned
  policies for callers who may read them. Device lists in run detail pass through the caller's site
  scope (`services/automationReadProjection.ts`); counts are shown to every reader of the policy.
- `GET /automations/runs/:runId` (`routes/automations.ts:1140-1160`) answers a config-policy run to a
  caller who may read the policy (same authorization), instead of 404.
- RLS: a SELECT-only policy `automation_runs_partner_policy_select` on `automation_runs`, `USING
  (automation_id IS NULL AND EXISTS (SELECT 1 FROM configuration_policies cp WHERE cp.id =
  automation_runs.config_policy_id AND cp.org_id IS NULL AND public.breeze_has_partner_access(cp.partner_id)))`.
  Separate and additive; the existing per-command policies
  (`migrations/2026-07-02-automations-partner-ownership.sql:83-150`) are not changed.

### C3. `device_group_admissions` (A2a)

```sql
CREATE TYPE device_group_admission_state AS ENUM ('admitted', 'dismissed');  -- guarded DO $$
CREATE TABLE IF NOT EXISTS device_group_admissions (
  group_id       uuid NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
  device_id      uuid NOT NULL,
  org_id         uuid NOT NULL,                         -- the DEVICE's org, as on memberships
  state          device_group_admission_state NOT NULL,
  decided_by     uuid NULL REFERENCES users(id) ON DELETE SET NULL,
  decided_at     timestamptz NOT NULL DEFAULT now(),
  group_revision integer NOT NULL,                      -- device_groups.filter_revision the person saw
  kept_at        timestamptz NULL,                      -- a person chose to keep it while the rule does not match
  PRIMARY KEY (group_id, device_id),
  CONSTRAINT device_group_admissions_device_org_fk FOREIGN KEY (device_id, org_id)
    REFERENCES devices(id, org_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS device_group_admissions_device_idx ON device_group_admissions (device_id);
CREATE INDEX IF NOT EXISTS device_group_admissions_org_idx ON device_group_admissions (org_id);
```

- **Tenancy shape 1** (direct `org_id`): RLS enabled and forced; `breeze_has_org_access(org_id)` for
  SELECT/INSERT/UPDATE/DELETE, in this file. `org_id NOT NULL` is justified in the PR body: per-device
  state, like `device_group_memberships`, not a config table.
- **The device FK is `DEFERRABLE INITIALLY DEFERRED`**, the documented exception in
  `docs/agents/tenancy-rls.md` step 1: `breeze_cascade_device_org_id()` deletes these rows on a device
  org move, as it deletes memberships (`device_group_memberships_device_org_fk`,
  `migrations/2026-10-09-000200-device-group-memberships-composite-tenant-fks.sql:151-156`). It is the
  only composite org FK on the table; there is no `INITIALLY IMMEDIATE` composite FK to add. The group FK
  is by id because partner groups have no `org_id`.
- **Owner integrity:** deferred constraint triggers in the pattern of
  `device_group_memberships_group_owner_check` and `device_groups_membership_owner_revalidate`
  (`migrations/2027-01-12-200100-device-group-membership-owner-integrity.sql`): an org group's admission
  carries that org; a partner group's carries an org of that partner.
- **Server-controlled deletes in the same file:** redefine `breeze_cascade_device_org_id()` (copy its
  latest body, add `DELETE FROM device_group_admissions WHERE device_id = OLD.id`, skipped during an org
  merge exactly as memberships are) and `organizations_detach_partner_group_memberships` (also delete
  admissions of the organization's devices in the old partner's groups); add trigger
  `devices_decommission_clears_admissions` (AFTER UPDATE OF status, when the new status is
  `decommissioned`) so every decommission writer is covered (`services/deviceDecommission.ts:24`,
  `services/quickSupportEnd.ts:103` and any other); `SECURITY DEFINER` with system scope, as
  `breeze_cascade_device_org_id()` is. Replay checks use
  `__tests__/integration/replayMigration.ts`.
- **Application deletes beside the triggers**, mirroring memberships: the device org-move transaction
  (`services/deviceOrgMove/moveDeviceOrgInTransaction.ts`, next to the membership delete at `:1003-1005`,
  before the generic restamp loop; `routes/devices/moveOrg.coverage.test.ts:1604-1612` checks that order
  for memberships and is extended to admissions);
  the device site move (`services/deviceSiteMove.ts`, rows in site-bound groups of the old site); a group
  site change (`services/deviceGroupSave.ts:486`, beside `pruneGroupMembershipsOutsideSite`). These paths
  write `device_group.admission.ended` (system actor, cause) for the rows they delete; the triggers are
  the backstop for other writers.
- **Admitting locks the device** (`SELECT … FOR SHARE` on the device rows) and re-checks org, site,
  decommission state and current membership in the same transaction, so a concurrent move cannot leave
  a decision behind.
- **Registrations (grep each, do not judge):** `CORE_ORG_CASCADE_DELETE_ORDER` (`services/tenantCascade.ts`,
  alphabetical, before `device_group_memberships` at `:612`); `REPOINT_TABLES` in
  `services/orgMergeRegistry.ts:867` (beside `:1047`); `CORE_TENANT_EXPORT_POLICY`
  (`services/tenantExportPolicyRegistry.ts`, beside `:441`): every column `included`;
  `CORE_DEVICE_CASCADE_DELETE_TABLES` (`services/deviceCascadeTables.ts:138`, beside `:181`);
  `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (`routes/devices/core.ts:255`, beside `:296`) with the same
  disposition memberships have in `routes/devices/moveOrg.coverage.test.ts`. Not the detach list.
  Drizzle: `deviceGroupAdmissions` in `db/schema/devices.ts` after memberships (`:825-846`), composite FK
  declared (the move coverage test reads it).

### C4. Judge verdict (A2a)

`services/deviceGroupTargetJudge.ts`:

```ts
export type GroupTargetVerdict =
  | { allowed: true }
  | { allowed: false; reason: GroupTargetRefusalReason; fields: string[]; causeGroupId: string; reviewable: boolean };
```

`reviewable` is `true` only when `reason === 'refused_fields'` and the whole reference graph was walked
with no hard refusal (`unavailable`, `cycle`, `limit`, `unexplained_members`, `unreadable_rules`) at any
depth. `judgeRow` records device-reported fields and continues; `stepWalk` keeps loading references of a
row that is only reviewable. A group whose rule references a reviewable group is reviewable with its own
`causeGroupId`. Every existing caller keeps reading `allowed` and is unaffected.

### C5. Shared member reader (A2b; switch-on in A3a)

`services/executionGroupMembers.ts` (row reads in `services/executionGroupMemberRows.ts`, imported by the
reader only):

```ts
export interface ExecutionGroupMembers { groupId: string; source: 'members' | 'admissions'; deviceIds: string[]; notAdmitted: number }
export interface ExecutionGroupReadResult { groups: ExecutionGroupMembers[]; refusedGroups: RefusedExecutionGroup[] }
export function readExecutionGroupMembers(
  groupIds: string[],
  options: { orgId?: string; scan?: ExecutionTargetScan; siteIds?: string[] | null; deviceIds?: readonly string[] },
): Promise<ExecutionGroupReadResult>;
export interface DeviceExecutionGroups {
  storedGroupIds: string[]; executionGroupIds: string[]; refusedGroups: RefusedExecutionGroup[];
  notAdmittedGroupIds: string[]; // A3a: reviewed groups the device waits in (not refusals; never audited); [] while off
}
export function executionGroupsForDevice(
  deviceId: string,
  options: { scope: 'device' | 'group'; scan?: ExecutionTargetScan; candidateGroupIds?: readonly string[]; executor?: DbExecutor },
): Promise<DeviceExecutionGroups>;
export function executionGroupsForDevices(deviceIds: readonly string[], options: /* as above */): Promise<Map<string, DeviceExecutionGroups>>;
export function storedGroupIdsForDevice(s)(...);   // unjudged stored groups (hierarchy loads, restrictive reads)
export function admittedGroupIdsForDevice(s)(...); // admitted groups in effect; none, and no read, while the switch is off
export function reviewedGroupsExecute(): boolean; // false in A2b, true from A3a (shipped); tests override with __setReviewedGroupsExecuteForTest
// A2c:
export function readProtectiveGroupMembers(groupIds: string[], options: { judge: boolean; scan?: ExecutionTargetScan; onRead?: () => void }):
  Promise<{ members: Map<string, string[]>; refusedGroups: RefusedExecutionGroup[] }>; // every stored member, + a reviewed group's admitted devices while on
export function storedDeviceIdsForGroups(groupIds: readonly string[]): Promise<Map<string, string[]>>; // unjudged stored members, never admissions
export function reviewedGroupMembersPredicate(groupId: string, orgId: string): SQL; // flows: admitted-row predicate on `devices`; throws while off
```

- Verdict and read in one call: the reader judges through `judgeExecutionTargetGroups`
  (`executionTargetGating.ts`, the body of `resolveExecutionSafeGroupIds`, which also returns the
  reviewable refusals and the `filter_revision` each requested group was judged at) and the scan memo,
  then reads. Group scope reads members after the judgement and the revisions after the members; device
  scope reads the device's rows (with their groups' revisions) before the judgement. While reviewed
  groups run, a requested group judged at another revision than it was read at (or deleted meanwhile)
  is read and judged once more (a scan forgets its rows first); if it moved again it is refused as
  `unavailable` for that call. While they do not run, each group is judged once and no revision is read,
  as the callers did before. (A3a, shipped: that refusal carries the marker field `changed_while_read`
  (`CHANGED_WHILE_READ_EXECUTION_GROUP_FIELD`, reason `unavailable`); it is not classified as not found, and
  its warning says the rules changed while the members were read and it runs again at the next attempt.)
- `scope` is required for device scope and is the member check the caller used before
  (`'device'`: the device's own rows; `'group'`: the whole group, shared through `scan`).
  `executor` runs the row reads inside a caller's transaction (the effective-configuration preview).
  `candidateGroupIds` limits the read and the judgement to those of the device's groups.
- `source 'members'`: stored `device_group_memberships` rows **exactly as the callers read them before**,
  decommissioned devices included. (A2b deviation: excluding decommissioned devices here would change
  what policy evaluation resolves today, since it includes them for group targets as it does for site and
  organization targets; the reader ships dark instead. Excluding them is a separate decision.)
- `source 'admissions'` (only when `reviewedGroupsExecute()`): `admitted` rows joined to the device, the
  device not decommissioned, in the group's site when the group is site-bound, and for an org group in
  the group's org, for a partner group in an org of the group's partner. With the switch off a reviewable
  group is a refusal exactly as today (same reason, same warnings, same audit action), and no admission
  row is read.
- `notAdmitted`: for an admissions group, current members with no `admitted` row (proposals).
- `deviceIds` (group scope): reads only those devices' rows, for a membership check; the group is still
  judged whole, and such a read is not kept in the scan.
- `executionGroupsForDevice` finds candidate groups in memberships **and** admissions (an admitted
  device the rule no longer matches has no membership row). It returns the stored set and the
  execution set separately: a feature that grants a capability chooses by `executionGroupIds`; a
  feature that restricts or protects keeps reading `storedGroupIds`, as it reads stored members today, so
  an unadmitted member stays under a restrictive policy. With the switch off `executionGroupIds` is
  today's accepted stored groups and every stored group is either in it or refused.
- Reviewed groups never enter the legacy `allowedGroupIds` of `resolveExecutionSafeGroupIds`, and inline
  conditions that reference one (including "is not in") stay refused.
- **Flows:** for an ordinary group the reader keeps the live rule predicate the flows gate compiles
  today (`services/flows/fleetFilterGroupGate.ts:102`, with the run-org snapshot, pins and nested
  exclusions); for a reviewed root it reads admissions (A2c: `reviewedGroupMembersPredicate`, a verdict
  `{ verdict: 'ok', reviewed: true }` that only `fleetFilter.groupId` may use; a legacy `group`
  condition naming a reviewed group stays refused at save and at run). A general switch of flows to
  stored membership is not part of this feature. The gate's own compiled predicate is named in the
  `executionMemberReads.contract.test.ts` allowlist with that reason.
- The scan memo (`ExecutionTargetScan`, `services/executionTargetGating.ts`) has an admitted-rows cache
  keyed by group id (`admitted`), filled by whole-group reads only.
- Moved in A2b, and each one's choice (named in its tests): automation winner, security agents,
  containment permits, helper level, standalone maintenance windows, auto-remediation and compliance-scan
  targets: capability (`executionGroupIds` / the reader's groups); containment and helper keep a refused
  stored group's row as a restriction or ceiling; effective configuration: protective rows from
  `storedGroupIds`, execution-gated rows from `executionGroupIds`; precedence reads the reached devices'
  stored and admitted groups, and keeps its per-group verdict. Precedence's per-device answer with the
  switch on also depends on `expandAssignmentsToDevices` (`configPolicyAssignmentDevices.ts`, G1g),
  which A2c moves.
- Moved in A2c: the schedule's group expansion (`resolveDeviceIdsForAssignment`) and
  `resolveAssignmentDevices` mode `exclude` (update-ring counts): capability (`readExecutionGroupMembers`);
  mode `resolve` (patch scheduling, policy reach and precedence): protective
  (`readProtectiveGroupMembers`: every stored member whatever the verdict, plus a reviewed group's
  admitted devices while on); deployment, script-run and partner-wide automation group targets:
  capability (the partner member read rechecks the groups' owner); flows as above. Stored-member reads
  of protective features in `featureConfigResolver.ts` (patch winners, backup assignment and legal
  hold, vulnerability scanning, software-policy candidates) and the assignment-target scope checks in
  `configurationPolicy.ts` read through `storedGroupIdsForDevices` / `storedDeviceIdsForGroups`,
  unchanged in result. The caller selects the reader's ids from `devices` with its own filters and
  `groupOwnerMatchesDeviceOrg()` (`deviceGroupOwnership.ts`). Open for A3a: with the switch on, the
  patch scheduler's expansion reaches an admitted device the rule no longer matches, while the
  per-device patch winner reads stored groups only; decide one rule before switch-on. Policy reach
  charges a device group 2 statements, which undercounts once the switch is on.
  **Resolved in A3a:** the patch winner (batched `resolvePatchPolicyWinnersForDevices` and per device
  `resolvePatchConfigPolicyForDevice`) adds `admittedGroupIdsForDevice(s)` to the stored groups, so the
  winner reads the groups the protective expansion reaches the device through (parity test in
  `reviewedGroupExecution.integration.test.ts`). Policy reach counts what it reads: `onRead` is threaded
  through `resolveAssignmentDevices`, `readProtectiveGroupMembers` and the judge's group reads
  (`judgeExecutionTargetGroups` option `onRead`); an expansion needs 4 statements of budget for a device
  group while reviewed groups run (2 while off) and is charged what it ran. A group that references
  others is judged one read per reference level and may run past the remaining budget once; the budget
  is then exhausted. Per-device answers for a reviewed group the device is not admitted to moved from
  `refusedGroups` to `notAdmittedGroupIds`, so no caller audits them as refusals.

### C6. Admissions API and audit (A3a)

- `GET /groups/:id/admissions?state=admitted|proposed|removal_proposed|dismissed|pinned_unmatched&cursor=&limit=`
  (`devices:read`, org and site access as group reads): `{ data: Array<DeviceSummary & { admission: { state: 'admitted' | 'proposed' | 'removal_proposed' | 'dismissed' | 'pinned_unmatched'; decidedBy: { id: string; name: string } | null; decidedAt: string | null; ruleMatches: boolean } }>, nextCursor: string | null, counts: { admitted; proposed; removalProposed; dismissed; pinnedUnmatched } }`.
  Shipped: each row is `GroupAdmissionDevice` (`packages/shared/src/types/deviceGroupExecution.ts`), a narrowed
  device row (id, org and site ids and names, hostname, displayName, status, os, lastSeenAt, enrolledAt), not
  the full Devices list row; the page also carries `groupRevision`.
- `POST /groups/:id/admissions` in `routes/groupsAdmissions.ts` (new): body
  `{ action: 'admit' | 'dismiss' | 'remove' | 'undismiss' | 'keep'; deviceIds: string[] (1..1000); groupRevision: number }`.
  Middleware order: auth, `requireInteractiveSession()`, `requireMfa()`, permissions `devices:write` +
  `devices:execute`. Revision not current: 409 `{ code: 'GROUP_REVISION_CHANGED', currentRevision }`,
  nothing written. Not reviewable: 409 `GROUP_NOT_REVIEWED`. Per id result:
  `{ results: Array<{ deviceId; outcome: 'ok' | 'not_member' | 'no_access' | 'not_admitted' | 'not_dismissed' }> }`.
  `admit` accepts a current member (proposal or pinned) only; `remove` deletes an `admitted` row;
  `dismiss` upserts `dismissed`; `undismiss` deletes a `dismissed` row. Writes and audit rows in one
  `withDbTransaction`.
- States over the whole set (so counts and keyset paging agree): **proposed** = a membership row added by
  the rule with no admission row; **removal_proposed** = an `admitted` row with `kept_at IS NULL` whose
  device has no membership row, or whose membership row is pinned or hand-added and the rule does not
  match it; **pinned_unmatched** = a pinned or hand-added membership with no admission row that the rule
  does not match; **dismissed** = a `dismissed` row. Rule matching is evaluated only for pinned and
  hand-added rows (the filter engine's preview path), not for every member; O2 measures it.
- Action `keep` (spec §4.A.3, "keeps it") sets `kept_at` on an `admitted` row so it is no longer offered
  for removal; `remove` and a new `admit` clear it.
- Audit actions (string literals at the write site, as the group routes do today; one row per
  request and organization, `requestId`, details capped at 200 device ids plus `count`):
  `device_group.admission.admitted`, `.dismissed`, `.undismissed`, `.removed`, `.kept`, `.cleared`, `.ended`
  (system actor), `device_group.review.entered`, `device_group.review.left`.
- Group list and read (`mapGroupRow`, `routes/groups.ts`) gain `execution: GroupExecutionSummary` (C1),
  computed for the listed page in one judge call; `redacted` rows get `null`. Shipped: the PATCH answer
  (org and partner groups) carries it too; create and delete answers omit it.

### C7. Review-change confirmation (A3a)

In `services/deviceGroupSave.ts`, `planOrgGroupUpdate` (`:304`) and `updatePartnerDeviceGroup` (`:793`)
judge the planned rule for the saved group **and every group in its locked reference graph** (the
groups the save already re-evaluates, `:530`), before and after. Any group whose reviewability changes,
in either direction, without a matching confirmation returns
`{ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED', changes: Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number; effect: { runsOnBefore: number; runsOnAfter: number; consumers: GroupConsumer[]; consumersTotal: number; consumersHidden?: Partial<Record<GroupConsumer['kind'], number>>; removalProposed?: number } }> } } }`.
The same save with `confirmReviewChange: Array<{ groupId; direction; revision }>` matching every change
proceeds. A change from dynamic to static is a new revision for org groups too (`filter_revision`
bumped by the save, `:392`), so the confirmation can bind to it. `exit` is accepted only from an
interactive session (`auth.isInteractive` as `requireInteractiveSession` reads it); otherwise 403
`REVIEW_EXIT_REQUIRES_PERSON`. An AI caller may confirm `enter`, never `exit` (Q3). On `exit` the save deletes the group's admissions and audits
`device_group.admission.cleared`, for a partner group too (see "Partner exit settled in the save" below). On `enter` from a
previously reviewed state the save deletes any stale admissions (fresh set on every entry).
**Partner exit settled in the save (shipped in A3a):** a partner save stores the union of the old and new
rules' fields until the zero-failure finalize narrows it, so it judges the group *after* by the new rule alone
(`readReviewSnapshot(..., { byRuleAlone })`, `createRuleAloneScan`), and *before* by the current rule alone when
`review_settled_revision = filter_revision` (a save settled it; otherwise as it reads now). An exit takes the
409/403 gate, writes `device_group.review.left` and ends the admissions; the group then reads as reviewed with no
admitted device, so it runs on nobody until the finalize (forever, if no evaluation of that revision completes);
`isReviewableGroup` judges such a group by its rule alone, so no admission is taken in that window.
The save writes `review_settled_revision = filter_revision + 1`. The finalize narrows the list in a way that
changes review state (`storedFieldListChangesReview`) only when `review_settled_revision` equals the revision it
finalizes; otherwise it keeps the union and logs. The org-side list writers (`ensureFilterFieldsUsed`,
`lockSavedAndReferencingGroups`) never narrow a list in a way that changes review state.
**Deferral:** the assistant's `manage_groups update` sends no confirmation
(it passes only a consumer reader), so any review change from it is refused with 409 `GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED`;
confirming `enter` from the assistant is A5's (its schema lives in a B1a-owned file). `exit` from a
non-interactive caller answers 403 `REVIEW_EXIT_REQUIRES_PERSON`; a stale confirmation revision answers
409 `GROUP_REVISION_CHANGED`. Audit: `device_group.review.entered` / `.left`, and
`device_group.admission.cleared` per organization with `{ requestId, count, cause }`, written after commit.
**Site ceiling (shipped in A3a):** a save settles a review change only on groups the caller can write through the
groups API (`groupSiteAllowed`, passed as `groupVisible`). When a referencing group outside the caller's sites (or
an org-wide group, for a site-restricted caller) would change, the whole save answers 403
`GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS` before any change is listed or confirmed: no group id, revision, count or
consumer, and no admission of that group ends. A partner save's graph is the saved group alone (partner-wide rules
reference no group, and org rules cannot reference a partner-wide group).
**Reference graph = the judge's reading (shipped in A3a):** the save's graph is built with `collectGroupRefs`
(`groupFilterRefCollect.ts`), the same function the judge takes a reference node's ids from: every `groupId`
operator at any depth, ids read in lower case (Postgres and the judge compare a uuid case-insensitively), and a
node carrying both `field` and `conditions` collected both ways. `groupReferenceParity.test.ts` feeds one fixture
set to both walks.

`services/groupConsumers.ts` (new):
`export function listGroupExecutionConsumers(groupId: string, reader: ConsumerReader | undefined, limit = 50): Promise<{ consumers: GroupConsumer[]; total: number; hidden: Partial<Record<GroupConsumer['kind'], number>> }>`,
`GroupConsumer = { kind: 'policy_assignment' | 'automation' | 'flow'; id: string; name: string; orgId: string | null }`:
config-policy assignments at level `device_group`, standalone automations whose stored target references
the group, published flow versions whose document references the group id. **Read grants (shipped in A3a):** a
consumer is named only when the caller could read it through its own API: a policy with `devices:read` and
`policyReadCondition`; an automation with `automations:read` and `canAccessAutomation`, and never to a
site-restricted caller (the automations API resolves targets against the caller's sites; the save does not); a
flow with `automations:read` while flows are on. The rest are counted by kind (`consumersHidden` in the 409); no
reader names none. The routes pass the request's permissions; the assistant resolves the user's.

### C8. Shared trigger shape (B1a)

`packages/shared/src/validators/automationTriggers.ts` (new):

```ts
export const jobTriggerSchema: z.ZodDiscriminatedUnion<'kind', [...]>;
// { id: uuid; kind: 'schedule'; cron: five-field string (..100); timezone: string (1..64) }
// { id: uuid; kind: 'event'; eventType: string (1..100); filter?: unknown }
// { id: uuid; kind: 'webhook' }
export const jobTriggerInputSchema; // the same, `id` optional (a new trigger; the server mints its key)
export function jobTriggerListSchema(host: JobTriggerHost, maxTriggers?: number): z.ZodType<JobTrigger[]>;
export function jobTriggerInputListSchema(host: JobTriggerHost, maxTriggers?: number): z.ZodType<JobTriggerInput[]>;
export function isJobTriggerLimitIssue(issue): boolean; // count and per-kind cap issues (answered TRIGGER_LIMIT)
export function isFiveFieldCron(expr: string): boolean;
export const quietPeriodMinutesSchema; // integer 0..1440
export const QUIET_PERIOD_MINUTES = { default: 60, min: 0, max: 1440 } as const;
export const MAX_TRIGGERS = 5; export const MAX_SCHEDULE_TRIGGERS = 3;
export type JobTrigger = z.infer<typeof jobTriggerSchema>;
export type JobTriggerHost = 'config_policy' | 'flow';
```

As built (B1a, #13837): the exports are named `jobTrigger*`, not `automationTrigger*`, because the
shared barrel already exports an `automationTriggerSchema` (`validators/automationActions.ts`, the
standalone automation's trigger) and the API has its own `AutomationTrigger` type. Later waves use
these names.

As built (B2a, #13840), for host `flow`, in `packages/shared/src/validators/flows.ts`:

- `flowDocumentV2Schema` (stored) and `flowDocumentV2InputSchema` (as sent, trigger `id` optional) hold
  `triggers` and `quietPeriodMinutes` (default 60); `flowDocumentSchema` reads either version. Nothing
  rewrites a v1 document. `flowTriggersOf(doc)` gives either version's triggers as a list,
  `flowQuietPeriodMinutes(doc)` is 0 for v1, and `flowTriggerViews(doc)` gives the v1 display shape.
- A flow's trigger items are the shared shape plus flow fields, so `jobTriggerListSchema('flow')` is not
  the stored schema: `event.filter` is the flow event filter, and `webhook` carries `auth`, `orgResolver`
  and the optional `devicePath` (where the body names devices). The list rules are shared
  (`refineJobTriggerList`).
- Ids: `services/flows/triggerIds.ts`, the C9 key rules. A new flow keeps no sent id.
- Cursor: no migration. `flows.schedule_last_occurrence_key` holds the plain key for v1 and a JSON object
  (trigger id → key) for v2 (`services/flows/scheduleCursor.ts`).
- Dedupe keys: `schedule:<trigger id>:<key>` (a converted flow keeps the claim key verbatim) and
  `event:<event id>` (at most one trigger per event type, so the trigger adds nothing). The run's
  trigger payload records the trigger as `id`; `flow_runs` has no trigger column.
- Quiet period: `services/flows/quietPeriod.ts`, Redis `flow-quiet:<flowId>:<orgId>:<deviceId>` =
  `<claimed at>|<run dedupe key>`, kept past the period to ask whether that run is still active. It is
  claimed at event admission for the event's device, and per step for the devices the step acts on
  (`services/flows/deviceGate.ts`). On-demand runs are not held back but hold their devices. Event limit:
  `flow-event-rate:<flowId>:<orgId>:<epoch minute>`, 60. Covered and dropped events are Prometheus
  counters; the per-trigger Redis counters of C10 are config-policy only.

Refinements: unique `id`s; at most `MAX_SCHEDULE_TRIGGERS` schedules; one event per `eventType`; `webhook`
only for host `flow`, at most one; for `config_policy`, `eventType` in `POLICY_AUTOMATION_EVENT_TYPES`
(`packages/shared/src/constants/policyAutomationEventTypes.ts`). Cron validated by the same five-field
rule as `validateCronExpression` (`services/automationRuntime.ts:559-564`; move the predicate to shared).

### C9. Config-policy trigger storage (B1a)

- Automation item settings (which carry `itemKey` from A1a) gain `triggers: AutomationTrigger[]` and
  `quietPeriodMinutes: number`. Legacy `triggerType`/`cronExpression`/`timezone`/`eventType` are accepted for one release and
  mapped to a one-item list with a generated id; the save writes both shapes back (legacy from the first
  trigger, `manual` when the list is empty).
- As built (B1a, #13837), in `services/configPolicyAutomationTriggers.ts`:
  - An item's list as read is its trigger rows by `sort_order`, else its legacy columns' single trigger
    with `id` = the item's `itemKey` (an item last saved by code that writes no trigger rows, such as an
    older replica during a rolling deploy). The SQL
    function `breeze_config_policy_automation_triggers_json` applies the same rule for the export.
  - Which shape a save meant: legacy fields only → their trigger, legacy columns as sent; `triggers` only
    → the list (checked by `jobTriggerInputListSchema('config_policy', 1)`), legacy columns from its first
    trigger; both and agreeing → the list, legacy as sent; both and disagreeing → whichever changed from
    the live item (an editor that edits the legacy fields sends back the list it read), both changed or a
    new item → 400 `TRIGGER_CONFLICT`. Over the cap → `TRIGGER_LIMIT`; a bad list or quiet period →
    `TRIGGER_INVALID`.
  - Keys: a sent `id` is kept only when it is one of the same live item's keys; otherwise the key of a live
    trigger with the same schedule or event, or (legacy edit) of the live trigger of the same kind, else a
    server `randomUUID()`. A new link (create, copy, override) never keeps a sent key.
  - Column widths follow the legacy columns, so the verbatim backfill cannot fail: `timezone varchar(100)`,
    `event_type varchar(200)`; the API caps authored values at 64 and 100 (C8). The FK is composite,
    `(automation_id, feature_link_id) REFERENCES config_policy_automations(id, feature_link_id) ON DELETE
    CASCADE` (a unique index on the parent pair), so a trigger row cannot name another link.
    `quiet_period_minutes` has `CHECK (0..1440)`.
  - The device-acting automation gate signs an item's legacy fields, its list's schedules and events (ids
    and order ignored) and its quiet period.
- Table (original design; the as-built widths and composite FK are in the bullet above)
  `config_policy_automation_triggers`: `id uuid PK default gen_random_uuid()`, `automation_id uuid
  NOT NULL REFERENCES config_policy_automations(id) ON DELETE CASCADE`, `feature_link_id uuid NOT NULL`
  (copied from the parent, so the export trigger needs no join through a row a cascade may already have
  deleted), `trigger_key uuid NOT NULL`,
  `kind varchar(16) NOT NULL CHECK (kind IN ('schedule','event'))`, `cron_expression varchar(100)`,
  `timezone varchar(64)`, `event_type varchar(100)`, `sort_order integer NOT NULL`, `created_at`,
  `updated_at`; unique `(automation_id, trigger_key)`; index `(kind, event_type)`.
  `config_policy_automations` gains `quiet_period_minutes integer NOT NULL DEFAULT 60`.
- RLS: parent-FK join up to `configuration_policies` (same predicate as `config_policy_automations`,
  `migrations/2026-07-26-a-normalized-policy-tenant-integrity.sql:296-330`, plus its partner-wide SELECT
  branch, `2026-10-05-110000-…:149`). Registered in `PARENT_FK_JOIN_POLICY_TABLES`
  (`__tests__/integration/rls-coverage.integration.test.ts:1284`).
- Partner export: the new table gets the existing `breeze_partner_export_normalized_{insert,update,delete}`
  triggers on `breeze_partner_export_normalized_policy_child()`, whose default branch reads
  `feature_link_id` (`migrations/2026-07-25-partner-export-canonical-configuration.sql:217-258`); no new
  trigger function (the lock guard, `db/migrationPartnerExportLocks.test.ts:26`, recognises this one).
  The canonical projection is redefined to serialize `triggers` and `quietPeriodMinutes`. A test proves a
  trigger edit invalidates the partner export.
- Backfill: system scope; `breeze_partner_export_lock_partners_exclusive` then
  `breeze_partner_export_lock_orgs_under_exclusive_partners` over every policy owning a live automation
  row; one trigger row per live row with `trigger_type`
  `schedule` or `event` that has none yet, `trigger_key = gen_random_uuid()`; the feature link settings
  get the same keys (as built: each mirror item without `triggers` whose `itemKey` names a live row of
  its link; other items are left as they are and counted). `GET DIAGNOSTICS` counts raised as `NOTICE`.

### C10. Run trigger record and de-duplication (B1b)

- `automation_runs` gains `trigger_kind varchar(16) NULL` (`schedule | event | webhook | manual`) and
  `trigger_key uuid NULL`.
- Occurrence keys: `<itemKey>:<triggerKey>:schedule:<slot>`, `<itemKey>:<triggerKey>:event:<deviceId>:<eventId>`;
  not-run rows keep the `:not-run` suffix.
- BullMQ job ids for schedule slots and event fan-out include the trigger key. Jobs queued before B1b
  (legacy occurrence prefix `<automationId>:schedule:<slot>`) still execute, and the replay check
  (`jobs/automationWorker.ts:1875`) accepts both prefixes for one release. During B1b's own rolling
  deploy, new code also checks the legacy key for the same slot before running it, so an old and a new
  replica never both run one slot.
- Run reads gain `triggerKind` and `triggerKey`. A slot whose every device is covered writes a
  `skipped` run with `skip_reason 'all_devices_covered'` (added to `AUTOMATION_RUN_SKIP_REASONS`) and the
  covering run ids in its log ("covered by run R").
- Quiet period, atomic per item and device across every trigger: Redis `SET automation-quiet:<configPolicyId>:<itemKey>:<deviceId> <runId> NX EX <quietPeriodMinutes*60>`
  at dispatch; a failed `SET` means covered (`quietPeriodMinutes = 0` skips the check). A device whose
  run is still running at expiry is covered while its run row is `running`.
- Event rate limit: Redis `INCR automation-event-rate:<configPolicyId>:<itemKey>:<epochMinute>` `EX 120`;
  above 60 the event is dropped.
- Counters (labelled "last 7 days" wherever shown): Redis hash `automation-trigger-counters:<triggerKey>:<YYYY-MM-DD>` fields `covered`,
  `dropped`, TTL 8 days; read by `GET /configuration-policies/:id/automation-runs` as
  `triggerCounters: Array<{ triggerKey; day; covered; dropped }>` for the last 7 days.
- As built (B1b, #13838):
  - Trigger reads: `services/configPolicyAutomationTriggerReads.ts` (`loadItemTriggers`, the C9 read rule).
    The scan emits one candidate per schedule trigger. Job shapes, occurrence keys and job ids:
    `jobs/configPolicyAutomationJobShapes.ts`. An added trigger's slot job carries `triggerKey` and its job id is
    `cp-automation-schedule-<automationId>-<triggerKey>-<policyId>-<slot>`; execute job ids add the trigger
    key the same way (`cp-automation-run-…`, `cp-automation-event-…`). A slot job whose trigger the item no
    longer has is skipped (`trigger_not_found`).
  - Rolling deploy from v0.133.0 (one release; removed with B3, #13842): a v0.133.0 replica rejects a slot
    job with an unknown field (strict schema, no retry) and refuses an execute job whose run's occurrence key
    does not start with `<automationId>:`. So the item's legacy trigger (the one its legacy columns describe)
    keeps every v0.133.0 shape: slot job without `triggerKey` and with the v0.133.0 job id, occurrence keys
    `<automationId>:schedule:<slot>` and `<automationId>:event:<deviceId>:<eventId>`, v0.133.0 execute job
    ids. Its runs still record `trigger_kind`/`trigger_key` (resolved from the list). Only added triggers use
    the new shapes; a v0.133.0 replica never scans them, but it can still take an added trigger's execute job
    and refuse it during the window (that run is then not executed; it holds no device, see below). A save
    that reorders the list between scan and slot is covered by two cross checks (`occurrence_ran_under_legacy_key`,
    `occurrence_ran_under_trigger_key`).
  - Redelivery: a slot or event whose occurrence already has a run row (any id: an older replica gives a row
    a random id) takes no quiet-period claim and no rate-limit slot; a row still `running` and unclaimed is
    queued again under its stable execute job id, any other row is left (`occurrence_recorded`).
  - Run id: `configPolicyRunIdFor(policyId, occurrenceKey)`, a name-based (v5) uuid, so the quiet-period
    claim (value = run id) is taken before the row exists and a replay meets its own claim. The running
    check (`runningItemRunsHolding`) counts only `running` runs of the item under the policy that an execute
    job claimed (`execution_claimed_at`) within the claim window (6 hours), never the run that owns the
    claiming occurrence. A row nobody executes holds no device.
  - Runs nobody executes are closed `failed` with a reason: when the slot stage's execute enqueue fails after
    it recorded the run (its claims are given back too), and when the execute stage refuses the run it names
    (`run_record_mismatch`; the close keeps its guards: same policy, the item's occurrence, unclaimed by
    another job). An event whose execute enqueue fails gives its claims back and leaves the row for the event
    dispatcher's retry, which queues it. `closeUnexecutedConfigPolicyRun` matches the item-key prefix too.
  - Covered events and dropped events are counters only (no run row). A slot that is partly covered runs
    the rest; its first log line carries `devicesCovered` and `coveredBy` (up to 20 run ids). The rate
    limit is taken after the quiet period, and a replayed event is not counted again.
  - `triggerCounters` lists only days with a non-zero count, newest first, and is `null` when Redis cannot
    be read. Without `itemKey` it covers every live item of the policy (own and inherited).
  - `trigger_kind`/`trigger_key` are on every config-policy run and skipped record the worker writes;
    `triggerKind`/`triggerKey` are on the policy run list and the standalone run projection.

---

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | naming and order, replay on Postgres 16 and 18, drift, RLS coverage contract |
| Test API | unit tests; `db/migrationRlsScope.test.ts`; `db/migrationPartnerExportLocks.test.ts`; `__tests__/groupTargetJudging.contract.test.ts`; the new `executionMemberReads.contract.test.ts`; `routes/devices/moveOrg.coverage.test.ts`; `routes/devices/cascadeDelete.test.ts`; AI registry contracts (A5); `orgMerge.test.ts` (full suite only) |
| Integration Tests | `rls-coverage` (own config), `tenantCascade`, `orgMergeRegistry`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, `orgLifecycleFoundations` (merge contract), `deviceGroupMembershipTenantFks`, and every new `*.integration.test.ts` below. **These never fail in Test API.** |
| Test Web | `localeParity.test.ts`, `no-silent-mutations.test.ts`, `settingsPageRegistry.test.ts`, component tests |
| Test Shared | `packages/shared` validators (C8) |
| Lint | `.github/scripts/integration-suites.test.mjs` (new integration files land in the suite their glob names: `__tests__/integration/device*` → `device`), shard coverage, `related-tests` |

---

## A0a — Verdict endpoint (API)

**Goal:** one server call tells a picker what a feature will do with a chosen group (C1).

**Files:** `routes/groupsExecution.ts` (create) and `routes/groupsExecution.test.ts`; `routes/groups.ts`
(register before `/:id`); `packages/shared/src/types/deviceGroupExecution.ts` (create) and its barrel;
`services/configPolicyGroupGating.ts` (effect helper); `apps/docs/src/content/docs/reference/api.mdx`.

### Task 1: Endpoint

- [ ] Red, `routes/groupsExecution.test.ts`:
  - `answers members for a static group and a dynamic group on server-controlled fields`
  - `answers refused/refused_fields with fields ["hostname"] for a hostname rule`
  - `answers refused/cycle for a cycle even when a device-reported field is also used`
  - `answers refused/unavailable with memberCount 0 for another org's group and for an unknown id`
  - `400 for 0 or 21 ids, and for a non-uuid`
  - `403 without devices:read`
  - `with policyId, lists execution_gated features as skips and the rest as applies`
- [ ] Run `cd apps/api && npx vitest run src/routes/groupsExecution.test.ts`. Expected: FAIL (route missing).
- [ ] Implement `groupsExecutionRoutes` (one `judgeGroupGraph` call; member counts in one grouped query)
  and `policyAssignmentEffect(policyId, auth): Promise<PolicyAssignmentEffect>` in
  `configPolicyGroupGating.ts` (reuse its feature-type classification).
- [ ] Green; whole API unit suite; commit `feat(groups): execution verdicts for target pickers (#9900 A0a)`.

### Task 2: Save-time rule (spec §4.A.9)

- [ ] Red, `services/automationTargetValidation.test.ts` and `routes/software.deployments.groupTarget.test.ts`:
  `a standalone automation saved with a group refused for a broken definition (cycle, unavailable,
  limit, unreadable_rules, unexplained_members) answers 400 GROUP_TARGET_BROKEN with the reason`; `a
  group refused only for device-reported fields is saved and the response carries the warning`; `a
  policy assignment to a broken group is saved and carries the warning` (its other features apply).
- [ ] Implement in `validateAutomationTargetConditions` (`services/automationTargetValidation.ts`), the
  software deployment create path (`routes/software.ts`), the generic `POST /deployments`
  (`routes/deployments.ts:367`, takes `groupIds`) and the policy-assignment warning
  (`warningsForSelfReportedGroupAssignment`, `services/configPolicyGroupGating.ts:51`, surfaced by
  `routes/configurationPolicies/assignments.ts`); error code in `packages/shared/src/constants/errorCodes.ts`.
- [ ] Green; commit.

**Execution split and parallelism:** Task 1 ∥ Task 2 (disjoint files). Both Opus (permission read path,
save validation).

## A0b — Picker messages (web)

**Goal:** every group picker shows the server verdict before saving (spec §4.A.9, slice A0 copy).

**Files:** `apps/web/src/lib/groupExecutionVerdicts.ts` (create, fetch + cache per id for the dialog's
life); `apps/web/src/components/filters/GroupExecutionNotice.tsx` (create);
`components/filters/DeviceTargetSelector.tsx` (replace the client field-list flag; callers
`AutomationForm`, `DeploymentWizard`, `SweepDialog`, `flows/editor/TargetSection.tsx`);
`components/configurationPolicies/appliesTo/TargetPicker.tsx` and `appliesTo/appliesToApi.ts`;
`components/scripts/GroupTargetPicker.tsx`; locales (8).

- [ ] Task 1 — Red `GroupExecutionNotice.test.tsx`: `refused_fields` renders "Scripts, automations and
  software deployments will skip this group: its rule uses host name, which the device reports itself."
  with the field label from `executionRefusedFields.ts` labels; `cycle`/`unavailable` render the existing
  reason and fix text; `members` renders nothing; with `policyEffect`, renders "Software policy,
  maintenance … will skip this group. Patching and monitoring still apply." Implement; commit.
- [ ] Task 2 — Red `DeviceTargetSelector.verdict.test.tsx`: choosing a group requests
  `/groups/execution-verdicts` once per chosen group (not per listed group) and shows the notice; a
  failed request shows nothing and does not block saving; a caller whose feature is not an execution
  target (`SweepDialog`) passes no consumer and shows no notice. Remove `flagRefusedGroups` and its client
  field-list check from the selector and its two callers. Commit.
- [ ] Task 3 — Red `TargetPicker.verdict.test.tsx` (policy Applies to): notice with `policyEffect`;
  `GroupTargetPicker.verdict.test.tsx` (scripts): a refused group shows the notice and the run button
  stays enabled only when the server would accept (A0 copy). Implement; commit.
- [ ] Locale keys in all 8; `localeParity` green.

**Exit:** Test Web green; PR body §6 statement (no new page; shared parts: none new beyond the notice;
overlays added: 0).

**Execution split and parallelism:** PARALLEL GROUP 1: Task 1 → then PARALLEL GROUP 2: Task 2 ∥ Task 3
(file-disjoint). Sonnet-eligible: Tasks 1–3 and locales (display only; the server decides).

## A1a — Skipped runs and item run history (API)

**Goal:** a run that reaches no device is recorded as `skipped` with its reason, every config-policy
automation item has a stable key, and an item's runs can be read, including for partner-owned
policies (C2).

**Files:** the three A1a migrations; `db/schema/configurationPolicies.ts`; `services/configurationPolicy.ts`
(item key through decompose, delete and read); `routes/automations.ts:1140-1160` (run detail); `db/schema/automations.ts`; `jobs/automationWorker.ts`
(`recordSlotNotRun` `:1588-1611` and its callers `:1616`, `:1669`, `:1711`, `:1755`); `services/automationRuntime.ts`
(`recordConfigPolicyAutomationRunNotStarted` `:5355`, status list `:95`); `packages/shared/src/types/index.ts:531`;
`openapi.ts:777, :4743`; `jobs/historyRetention/runHistory.ts:42-48`;
`routes/configurationPolicies/automationRuns.ts` (create) and `index.ts`;
`packages/shared/src/constants/automationRunSkipReasons.ts` (create);
`__tests__/integration/rls-coverage.integration.test.ts` (if the policy list is asserted).

### Task 1: Status, columns, retention

- [ ] Red, `__tests__/integration/automationRunSkipped.integration.test.ts`:
  - `a schedule slot whose assignments resolve to no devices writes one skipped run with skip_reason no_target_devices`
  - `an inactive policy writes skipped/policy_inactive; every device in maintenance writes skipped/all_devices_in_maintenance`
  - `a replay of the same slot writes nothing new`
  - `history retention deletes skipped runs past the cutoff and keeps newer ones`
- [ ] Run (test stack). Expected: FAIL.
- [ ] Migration 1 (`ALTER TYPE … ADD VALUE IF NOT EXISTS 'skipped'`, nothing else). Migration 2:
  columns (incl. `config_item_key`). Migration 2b (`-- @no-transaction`): the terminal index rebuilt
  concurrently with `skipped` (C2). Drizzle (`db/schema/automations.ts:18, :210-212`); `pnpm db:check-drift`.
- [ ] `recordSlotNotRun` takes `skipReason?: AutomationRunSkipReason`, used only when the status is not
  `failed`; keep the log line. Status lists gain `skipped`. Retention adds `skipped`.
- [ ] Green; commit `feat(automations): record skipped runs with a reason (#9900 A1a)`.

### Task 2: Stable item key

- [ ] Red, `services/configurationPolicy.itemKey.test.ts`: `a new item gets an itemKey`; `a save keeps
  each item's key across the delete and re-insert`; `two items with the same name keep different keys`;
  `a row without a key (legacy replica) gets one on the next save`. Red,
  `__tests__/integration/configPolicyAutomationItemKey.integration.test.ts`: `the backfill keys every live
  row and mirrors the key into the link settings`; `re-running is a no-op`; `the partner export
  projection carries itemKey`.
- [ ] Migration 3 (C2) with the configuration-material lock pair; `migrationPartnerExportLocks.test.ts`
  and `migrationRlsScope.test.ts` green; Drizzle; `pnpm db:check-drift`.
- [ ] Green; run `tenant-export-policy` and `tenantExportErasureRoundtrip` integration files; commit.

### Task 3: Item run list and partner-owned visibility

- [ ] Red, `routes/configurationPolicies/automationRuns.test.ts`: `lists runs of one item key newest
  first with keyset paging`; `without itemKey lists every run of the policy, older name-only runs
  included`; `404 for a policy the caller cannot read`; `a site-restricted reader sees counts but only
  devices in their sites`; `runs record config_item_key and the name at run time`. Red, `routes/automations.runDetail.test.ts`: `a config-policy run is readable
  by a reader of its policy, partner-owned included`; `404 for others`. Red,
  `__tests__/integration/automationRunsPartnerPolicyRls.integration.test.ts`: `a partner user reads runs
  of a partner-owned policy`; `an org user of that partner does not`; `a user of another partner does
  not (0 rows)`; `the SELECT policy grants no UPDATE or DELETE` (forged update matches 0 rows).
- [ ] Implement the route (C2), the run detail change, `config_item_key` written by the run writers, and
  the SELECT-only policy in migration 2.
- [ ] Run `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`.
- [ ] Green; whole API unit suite; commit.

**Exit:** Integration Tests green. Docs: `features/automations.mdx` (skipped runs; item history).

**Execution split and parallelism:** PARALLEL GROUP 1: Task 1 ∥ Task 2 (Task 1 owns migrations 1, 2 and
2b, `db/schema/automations.ts`, the worker and the run writers; Task 2 owns migration 3,
`db/schema/configurationPolicies.ts` and the policy service). Task 3 after both. All Opus (migrations, partner export, RLS, worker execution
path). No Sonnet tasks.

## A1b — Run history shows skipped runs (web)

**Files:** `components/automations/AutomationRunHistory.tsx` (status `skipped`, reason, "load more",
optional `source: { kind: 'automation'; id } | { kind: 'config_policy_item'; policyId; itemKey; itemName }`);
`components/automations/AutomationsPage.tsx:324, :645`; `components/configurationPolicies/featureTabs/AutomationTab.tsx`
("Run history" per item, saved items only); locales (8).

- [ ] Task 1 — Red `AutomationRunHistory.skipped.test.tsx`: a skipped run shows "Skipped" and the reason
  copy for each `AUTOMATION_RUN_SKIP_REASONS` value; "Load more" requests the next cursor; empty state
  uses `EmptyState`. Implement; commit.
- [ ] Task 2 — Red `AutomationTab.runHistory.test.tsx`: each saved item has "Run history", which opens
  `AutomationRunHistory` with the item source (`itemKey`); an unsaved item shows none; the policy-level
  "All runs" link lists earlier runs that carry only a name. Implement; commit.

**Exit:** Test Web green; §6 statement (history; "load more" per D2; overlays added: 0, reused modal).

**Execution split and parallelism:** Task 1 → Task 2 (Task 2 consumes Task 1's prop). Sonnet-eligible: both.

## A2a — Admissions table and reviewed verdict (API, dark)

**Goal:** the table, its tenancy and every server-controlled delete exist, and the judge can tell a
reviewable group from a broken one. Nobody reads or writes admissions yet; nothing changes for users.

**Files:** `apps/api/migrations/2027-02-17-110000-device-group-admissions.sql` (create);
`db/schema/devices.ts`; `services/tenantCascade.ts`; `services/orgMergeRegistry.ts`;
`services/tenantExportPolicyRegistry.ts`; `services/deviceCascadeTables.ts`; `routes/devices/core.ts`;
`routes/devices/moveOrg.coverage.test.ts`; `services/deviceOrgMove/moveDeviceOrgInTransaction.ts`;
`services/deviceDecommission.ts`; `services/quickSupportEnd.ts`; `services/deviceSiteMove.ts`;
`services/deviceGroupSave.ts` (group site change only); `services/deviceGroupTargetJudge.ts`; tests named
below.

### Task 1: Table, RLS, owner integrity, registrations

- [ ] Red, `__tests__/integration/deviceGroupAdmissionsTenancy.integration.test.ts` (as `breeze_app`):
  - `an org user cannot insert an admission for another org's device (42501)`
  - `an admission of a partner group carrying an org of another partner fails at commit`
  - `an org group's admission must carry the group's org`
  - `device delete cascades the admission`
  - `a device org move (route and raw UPDATE) deletes the device's admissions`
  - `an org merge repoints admissions and keeps them`
  - `org erasure (cascadeDeleteOrg) deletes admissions`
- [ ] Run; expected FAIL (table missing).
- [ ] Migration (C3) and Drizzle; every registration in C3; `pnpm db:check-drift`.
- [ ] Run `tenantCascade`, `orgMergeRegistry`, `tenant-export-policy`, `tenantExportErasureRoundtrip`,
  `orgLifecycleFoundations`, `deviceGroupMembershipTenantFks` integration files and the RLS coverage
  contract; `moveOrg.coverage.test.ts` and `cascadeDelete.test.ts` in the unit run.
- [ ] Commit `feat(groups): device_group_admissions table (#9900 A2a)`.

### Task 2: Judge keeps walking

- [ ] Red, `services/deviceGroupTargetJudge.test.ts`:
  - `a hostname group is refused_fields with reviewable true`
  - `a hostname group that references a group in a cycle is refused cycle (reviewable false)`
  - `a hostname group whose reference is unavailable is refused unavailable`
  - `a group referencing a reviewable group with "is in" or "is not in" is reviewable with its own causeGroupId`
  - `a hostname group over the 50-group limit is refused limit`
  - `a static group with a leftover hostname rule is allowed (as today)`
- [ ] Implement C4 in `judgeRow` (`:190`) and `stepWalk` (`:230`). Integration
  `groupTargetJudging.integration.test.ts` gains the cycle-behind-hostname case.
- [ ] Green; whole API unit suite; commit.

### Task 3: Server-controlled deletes outside the trigger

- [ ] Red, `__tests__/integration/deviceGroupAdmissionsLifecycle.integration.test.ts`:
  - `decommissioning a device (service path and a raw status UPDATE) deletes its admissions; the service path writes device_group.admission.ended`
  - `ending a support session that decommissions the device deletes its admissions`
  - `moving a device to another site deletes its admissions in site-bound groups of the old site only`
  - `changing a group's site deletes admissions of devices outside the new site`
  - `an organization detached from its partner loses admissions in that partner's groups`
  - `the org-move route deletes admissions itself and the trigger finds nothing left`
- [ ] Implement the application deletes (C3) in `moveDeviceOrgInTransaction.ts`, `deviceSiteMove.ts`,
  `deviceGroupSave.ts:486` and the decommission service paths; audit with system actor and cause.
- [ ] Green; commit.

**Exit:** Integration Tests green (all cascade and export suites); whole API unit suite green.

**Execution split and parallelism:** PARALLEL GROUP 1: Task 1 ∥ Task 2 (Task 2 touches only the judge and
its tests). Task 3 after Task 1. All Opus (tenancy, migration, execution path). No Sonnet tasks.

## A2b — Shared member reader (API, dark)

**Goal:** the shared reader exists and every device-scope winner selection uses it (C5). With
`reviewedGroupsExecute()` false, every resolved device set is the same as before. A2c moves the
group-scope callers and flows.

**Files:** `services/executionGroupMembers.ts` (create) and test; `services/executionTargetGating.ts`
(scan cache); the device-scope callers below (G1d, G2, G4); `apps/api/scripts/execution-reader-benchmark.ts`
(create).

Callers to move (the execution paths that read group members). A2b
moves G1d, G2 and G4; A2c moves G1g, G3 and G5:

| Group | Files |
|---|---|
| G1d device-scope policy winners | `services/featureConfigResolver.ts` (`loadDeviceHierarchy` `:139-160`, `resolveAutomationAssignmentForDevice` `:406-431`, `:433`, `:1466`, `:1607-1614`, `:3748`), `jobs/automationWorker.ts` (`devicesWonByPolicyAutomation` `:1471`) |
| G1g group-scope assignments | `jobs/automationWorker.ts` (`resolveDeviceIdsForAssignment` `:1271`, read `:1361-1408`), `services/configPolicyAssignmentDevices.ts:197-226` |
| G2 policy evaluation and precedence | `services/policyEvaluationService.ts:1660-1675, :2620-2631`, `services/configPolicyPrecedence.ts:294-333`, `services/configurationPolicy.ts:3698-3725` |
| G3 deployments, scripts, partner targets | `services/deploymentTargetResolver.ts:99-112, :157, :272`, `services/partnerGroupTargets.ts:95-140`, `services/scriptRunTargets.ts:300-306` |
| G4 device-scope features | `services/helperPermissions.ts:58-73`, `services/maintenanceService.ts:125-138` |
| G5 flows | `services/flows/fleetFilterGroupGate.ts:102-173` (C5: live predicate kept for ordinary groups) |
| not moved | `services/automationRuntimeConditionGroups.ts:55`, `services/configPolicyGroupGating.ts:132`: warnings only, they read no members; named in the A2c contract allowlist with that reason |

### Task 1: Reader

- [ ] Red, `services/executionGroupMembers.test.ts` and
  `__tests__/integration/executionGroupMembers.integration.test.ts`: `members source returns stored
  members without decommissioned devices`; `with the switch off a reviewable group is refused with today's
  reason and warning`; `with the switch on (test override) a reviewable group returns admitted devices
  only, in the group's site and owner`; `notAdmitted counts proposals`; `a revision change between judge
  and read re-judges once`; `executionGroupsForDevice finds an admitted device that has no membership row`.
- [ ] Implement C5. Switch overridable only in tests (`__setReviewedGroupsExecuteForTest`).
- [ ] Commit.

### Task 2: Move the device-scope callers (G1d, G2, G4)

- [ ] For each group, red first: extend the group's existing unit tests so the membership read is
  asserted to go through the reader (mock the reader), then move the code. Capability-granting features
  choose by `executionGroupIds`; restrictive ones (helper permission ceilings, restrictive remote
  access) keep `storedGroupIds` (C5); each file's choice is named in its test.
- [ ] Red, `__tests__/integration/configPolicyEventScheduleParity.integration.test.ts`: `for every device,
  the automation an event would run equals the one the schedule slot would run`, over org, site, group
  (server field, hostname with and without pins) and partner assignments. Both paths choose through
  `executionGroupsForDevice`.
- [ ] Commit per group: `refactor(<area>): read execution group members through the shared reader (#9900 A2b)`.

### Task 3: Benchmark (code only)

- [ ] `apps/api/scripts/execution-reader-benchmark.ts`: group scope at 20,000 members; device scope with
  500 admitted groups for one device; the review list's rule match over 5,000 pinned and hand-added rows
(C6); prints p50/p95. Pass lines, fixed before the run: group scope
  p95 ≤ 300 ms, device scope p95 ≤ 50 ms. Not run in CI (operator step O2).

**Exit (A2b):** whole API unit suite; Integration Tests green.

**Execution split and parallelism (A2b):** Task 1 first. Then PARALLEL GROUP: G1d ∥ G2 ∥ G4 (disjoint
files). The parity test after G1d. Task 3 (benchmark) any time after Task 1. All Opus (execution
paths). Sonnet-eligible: Task 3 only.

## A2c — Group-scope callers and flows (API, dark)

**Goal:** every remaining execution path reads through the shared reader, a contract test keeps it that
way, and an upgrade snapshot proves nothing changed.

**Files:** the group-scope callers G1g, G3, G5; `__tests__/executionMemberReads.contract.test.ts`
(create); `__tests__/groupTargetJudging.contract.test.ts`; `__tests__/integration/executionReviewedMatrix.integration.test.ts`
and `executionUpgradeSnapshot.integration.test.ts` (create).

### Task 1: Move the group-scope callers (G1g, G3, G5)

- [ ] As A2b Task 2, red first per group. G5 keeps the live predicate for ordinary groups and reads
  admissions for reviewed roots (C5); `flowFleetFilterGroups.integration.test.ts` stays green unchanged.
- [ ] Commit per group.

### Task 2: Behaviour matrix and contract

- [ ] Red, `__tests__/integration/executionReviewedMatrix.integration.test.ts`, switch on, for every
  caller in G1–G5, group scope and device scope: `a proposed-only device is excluded`; `an admitted device
  the rule no longer matches is included`; `a dismissed device is excluded`; `a device outside the group's
  site is excluded`; `an unadmitted member stays under a restrictive policy's stored-membership rule`.
- [ ] Red, `__tests__/executionMemberReads.contract.test.ts`: no file under `services/`, `jobs/` or
  `routes/` that calls `resolveExecutionSafeGroupIds` or `judgeGroupGraph` also selects from
  `deviceGroupMemberships` (allowlist: the reader, `groupMembership.ts`, non-execution readers named with a
  reason).
- [ ] Green; commit.

### Task 3: Upgrade snapshot

- [ ] Red, `__tests__/integration/executionUpgradeSnapshot.integration.test.ts`: seed static, dynamic
  server-field, dynamic hostname (with pins and hand-adds), referencing and partner groups; record each
  caller's resolved device set (fixture), then assert identical sets with the reader and the switch off.
  For config-policy winners the reference set is the schedule path's (the parity test in A2b).
- [ ] Green; commit.

**Exit (A2c):** whole API unit suite green; Integration Tests green; PR body states that no resolved set
changes.

**Execution split and parallelism (A2c):** PARALLEL GROUP 1: G1g ∥ G3 ∥ G5. Then Task 2 ∥ Task 3
(test-only files). All Opus.

## A3a — Admission API and switch-on (API)

**Goal:** a person can admit, dismiss and remove; reviewed groups run on admitted devices; review changes
need a confirmation (C6, C7).

**Files:** `routes/groupsAdmissions.ts` (create) and tests; `routes/groups.ts` (`mapGroupRow`, register);
`routes/groupsExecution.ts` (source `admissions` and counts); `services/deviceGroupSave.ts`;
`services/groupConsumers.ts` (create); `services/executionGroupMembers.ts` (switch on, warning text);
`services/executionTargetGating.ts` (`warningsForRefusedExecutionGroups` "no admitted members");
`jobs/automationWorker.ts` (`skip_reason no_admitted_members`, `devices_not_admitted`);
`packages/shared/src/constants/errorCodes.ts`; audit action constants; docs.

### Task 1: Admission routes

- [ ] Red, `routes/groupsAdmissions.test.ts`:
  - `admit writes admitted rows for current members and audits device_group.admission.admitted per org`
  - `409 GROUP_REVISION_CHANGED when groupRevision is stale; nothing written`
  - `409 GROUP_NOT_REVIEWED for a group that is not reviewable`
  - `per-id not_member for a device the group does not hold`
  - `per-id no_access for a device outside the caller's sites`
  - `400 above 1000 ids`
  - `403 for an API key, an MCP OAuth client, an AI agent principal and a flow principal, with 2FA off; no row written`
  - `403 without devices:execute`
  - `MFA required when 2FA is on`
  - `remove deletes the admitted row; dismiss and undismiss toggle dismissed; keep stops offering an unmatched admitted device for removal`
  - `an admit racing a device org move leaves no admission` (integration, two connections)
  - `GET lists each state with counts; ruleMatches distinguishes pinned_unmatched from removal_proposed`
- [ ] Integration `__tests__/integration/deviceGroupAdmissionsRoute.integration.test.ts`: the audit row
  and the decision commit together (a forced audit failure leaves no admission).
- [ ] Implement C6, including every A3a error code in `packages/shared/src/constants/errorCodes.ts`
  (`GROUP_REVISION_CHANGED`, `GROUP_NOT_REVIEWED`, `GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED`,
  `REVIEW_EXIT_REQUIRES_PERSON`); Task 3 imports them. Commit.

### Task 2: Switch-on and consumer behaviour

- [ ] Red, `__tests__/integration/reviewedGroupExecution.integration.test.ts`: `a config-policy schedule on
  a reviewed group with 2 of 5 admitted runs on 2 and records devicesNotAdmitted 3`; `with none admitted
  writes skipped/no_admitted_members with the proposal count`; `a script run to a reviewed group with none
  admitted is refused at submit`; `a deployment runs on admitted members only`; `an execution-gated
  policy feature applies to admitted devices and the broader assignment decides for the rest`; `a run on
  a reviewed group writes no execution_target_refused_* audit row`.
- [ ] Make `reviewedGroupsExecute()` return true; worker writes the new reason and counts; verdict endpoint
  returns `admissions` with counts; `mapGroupRow` `execution`.
- [ ] Green; commit.

### Task 3: Review-change confirmation and consumers

- [ ] Red, `services/deviceGroupSave.reviewChange.test.ts` and
  `__tests__/integration/deviceGroupReviewChange.integration.test.ts`:
  - `adding a hostname condition answers 409 with one enter change and runsOnAfter 0`
  - `removing the last device-reported field answers 409 with one exit change, consumers and counts`
  - `editing an inner group lists every referencing group whose reviewability changes`
  - `changing a reviewed org group from dynamic to static bumps filter_revision and needs the exit confirmation`
  - `a partner group's exit is confirmed in the save, ends its admissions, and runs on nobody until a complete evaluation`
  - `exit with confirmReviewChange from a non-interactive caller is 403 REVIEW_EXIT_REQUIRES_PERSON`
  - `exit confirmed deletes admissions and audits device_group.admission.cleared and device_group.review.left`
  - `a stale revision in confirmReviewChange answers 409 GROUP_REVISION_CHANGED`
  - `re-entering review starts with no admissions`
  - `narrowing a reviewed rule keeps admissions and reports removalProposed`
  - `listGroupExecutionConsumers lists policy assignments, automations and flows that use the group`
- [ ] Implement C7 and `groupConsumers.ts` (error codes from Task 1).
- [ ] Green; whole API unit suite; Integration Tests; commit.

**Exit:** Integration Tests green; O1 and O2 recorded on #9900. Docs: `features/device-groups.mdx`
(reviewed groups, trust model, review list, execution-target section), `features/configuration-policies.mdx`,
`deploy/upgrades.mdx` (upgrade behaviour; the refusal audit actions to search), `reference/api.mdx`,
`docs/release-notes/next-release-draft.md`.

**Execution split and parallelism:** Task 1 first (it owns `errorCodes.ts`), then Task 3 (save service;
reads admissions through a small query helper it owns), then Task 2. Task 2 last (switch-on after both). All Opus
(auth surface, execution switch-on). Sonnet-eligible: the docs step only.

## A3b — Review on the Devices list (web)

**Goal:** a person reviews and admits from the Devices list, sees counts on the Device Groups page and in
pickers, and confirms review changes when saving a group (spec §4.A.8, ui-coherence rules 5, 7, 9, 14).

**Files:** `components/devices/DeviceList.tsx` (Admission column, filter, bulk actions ~`:1129`);
`components/devices/bulkActionGating.ts`; `components/devices/admissions/` (create: `admissionApi.ts`,
`AdmissionColumn.tsx`, `AdmissionBulkActions.tsx`); `DeviceGroupMenu.tsx` (choosing a reviewed group turns
the column on); `DeviceGroupsPage.tsx` (To review count, Needs review filter, admitted/proposed split);
`DeviceGroupFormDialog.tsx` (409 confirmation flow); `filters/GroupExecutionNotice.tsx` (counts copy);
`AutomationRunHistory.tsx` ("13 proposals not admitted" link); locales (8);
`lib/__tests__/no-silent-mutations.test.ts` (new mutation files).

- [ ] Task 1 — Red `AdmissionBulkActions.test.tsx`: Admit/Dismiss/Remove post the selected ids with the
  revision through `runAction`; a 409 `GROUP_REVISION_CHANGED` reloads the list and says why; per-id
  outcomes summarize ("120 admitted, 13 not members"); actions hidden for a user without
  `devices:execute`, shown disabled with the server reason when the session is not interactive.
  Implement; commit.
- [ ] Task 2 — Red `DeviceList.admission.test.tsx`: choosing a reviewed group adds the Admission column
  and the admission filter (admitted, proposed, proposed for removal, dismissed, pinned not matched);
  each count opens its set; device id, organization, site, enrolled and last seen shown; reported values
  marked "reported by the device". Implement; commit.
- [ ] Task 3 — Red `DeviceGroupsPage.review.test.tsx`: To review count per reviewed group linking to the
  Devices list with the group and `proposed` filter in the hash; Needs review filter. Implement; commit.
- [ ] Task 4 — Red `DeviceGroupFormDialog.reviewChange.test.tsx`: a 409 lists every group in `changes`;
  an enter change shows "Jobs on this group will run on 0 devices until members are admitted" with "Open
  review list"; an exit change shows before and after counts and the consumers list; confirm resends with
  `confirmReviewChange` holding every change; narrowing offers
  "Also remove the N admitted devices the new rule does not match". `ConfirmDialog` only. Implement; commit.
- [ ] Task 5 — Red: picker notice counts ("Runs on 120 admitted devices. 13 proposals are not admitted.
  Review.") and run-history link. Implement; commit.

**Exit:** Test Web green; §6 statement (no new page; shared parts `ConfirmDialog`, `EntityLink`,
`EmptyState`; overlays added: 0; new noun: "admitted", "proposal", added to the glossary in
`docs/agents/ui-coherence.md` §2).

**Execution split and parallelism:** PARALLEL GROUP 1: Task 1 ∥ Task 3 ∥ Task 4 ∥ Task 5 (disjoint files).
Task 2 after Task 1 (mounts its bar). Opus: Task 1 (permission-gated mutation and its disabled reasons),
Task 4 (review-change confirmation). Sonnet-eligible: Tasks 2, 3, 5 and locales.

## A4a — Partner-wide groups (API)

**Goal:** a full-access partner operator reviews and admits devices of every organization into a
partner-wide group (ruling 3).

**Files:** `routes/groupsAdmissions.ts`; `services/executionGroupMembers.ts`;
`__tests__/integration/partnerGroupAdmissions.integration.test.ts` (create).

- [ ] Red: `a partner operator with canManagePartnerWidePolicies admits devices in two orgs; one audit row
  per org`; `a partner user with selected-org access gets 403`; `an org user gets 403 on a partner group`;
  `a device of another partner's org is not_member`; `between a confirmed exit and its finalize an
  admission answers the not-reviewed refusal` (A3a's `isReviewableGroup` already judges a group whose
  review_settled_revision = filter_revision by its rule alone; pin it through the route); `GET lists devices across the
  partner's orgs with an organization column`.
- [ ] Implement; whole API unit suite; Integration Tests; commit.

**Execution split and parallelism:** one task, Opus.

## A4b — Partner-wide review (web)

**Files:** `components/devices/admissions/*`; `DeviceList.tsx` (Organization column already present with
all organizations selected); `DeviceGroupMenu.tsx`.

- [ ] Red `DeviceList.admission.partner.test.tsx`: with all organizations selected and a partner-wide
  reviewed group chosen, the column and bulk actions appear for a user who may admit and not for an org
  user; the summary counts per organization. Implement; commit.

**Execution split and parallelism:** one task, Sonnet-eligible (the server enforces who may admit).

## A5 — Assistant read action (API)

**Goal:** `manage_groups` reads review state; no AI or MCP tool admits (ruling 5).

**Files:** `services/aiToolsFleet.ts:1949`; `services/aiToolSchemasFleet.ts:249`; `services/aiGuardrails.ts`
(`TIER1_READ_ACTIONS` `:484`, `TOOL_PERMISSIONS` `:2152`); `services/mcpCoverage.ts`;
`services/wisp/toolSubjects.ts:296`; `services/aiToolIndex.ts`; `apps/web/src/components/ai-risk/tierConfig.ts`
(if it lists actions); docs `features/ai-tools.mdx`, `features/mcp-server.mdx`.

- [ ] Red: `manage_groups review_state returns counts and a page of each state`; `it is a Tier 1 read`;
  `an update that moves a group into review carries approval text "Jobs on this group will run on 0
  devices until a person admits members"`; `an update that would leave review is refused for the tool
  with REVIEW_EXIT_REQUIRES_PERSON`; registry parity contracts updated.
- [ ] Implement; regenerate `apps/api/src/data/docsIndex.json` if docs change (`npx tsx
  scripts/build-docs-index.ts`); measure the tool-index bytes before and after and state both in the PR
  body (+128 B per wave budget).
- [ ] Whole API unit suite; commit.

**Execution split and parallelism:** one task, Opus (AI tier and approval surface).

## B1a — Trigger shape and storage (shared + API)

**Goal:** a config-policy automation item stores a trigger list with stable keys; behaviour is
unchanged (one trigger per item until B1b) (C8, C9). Starts after A1a and A2b merge.

**Files:** `packages/shared/src/validators/automationTriggers.ts` (create) and test;
`packages/shared/src/validators/` barrel; the B1a migration; `db/schema/configurationPolicies.ts`;
`services/configurationPolicy.ts` (decompose and `deleteNormalizedRows` `:1579`, legacy mapping);
`services/featureConfigResolver.ts` (read triggers for the settings view only; the schedule scan
`:2234` keeps the legacy columns until B1b);
`services/aiToolsConfigPolicy.ts` and `services/aiToolSchemas.ts:2337` (accept `triggers`);
`__tests__/integration/rls-coverage.integration.test.ts`.

### Task 1: Shared schema

- [ ] Red, `automationTriggers.test.ts`: accepts 0..5 triggers; refuses 6; refuses a fourth schedule,
  two events of one type, a webhook for `config_policy`, two webhooks for `flow`, duplicate ids, a
  six-field cron, an unknown policy event type; `maxTriggers: 1` refuses two.
- [ ] Implement C8; move the five-field cron predicate to shared and re-export from `automationRuntime.ts`.
- [ ] `pnpm --filter @breeze/shared test`; commit.

### Task 2: Table, backfill, export projection

- [ ] Red, `__tests__/integration/configPolicyAutomationTriggers.integration.test.ts`:
  - `the backfill creates one trigger row per schedule and event automation and none for manual, with keys mirrored in the link settings`
  - `re-running the migration is a no-op`
  - `an org user cannot read another org's trigger rows; a partner-wide policy's rows are readable by its partner's orgs (SELECT branch)`
  - `the partner export projection lists triggers and quietPeriodMinutes`
  - `editing a trigger invalidates the partner export`
  - `a policy saved by legacy code (rows re-inserted without trigger rows) reads as its legacy single trigger`
- [ ] Migration (C9) with the configuration-material lock pair; Drizzle; `pnpm db:check-drift`;
  `migrationPartnerExportLocks.test.ts` green; register in `PARENT_FK_JOIN_POLICY_TABLES`; RLS coverage
  contract.
- [ ] Commit.

### Task 3: Save path and reads

- [ ] Red, `services/configurationPolicy.triggers.test.ts`: `a save re-inserts trigger rows with the same
  trigger_key`; `legacy single-trigger input maps to a one-item list and writes the legacy columns`;
  `a two-trigger item is refused with TRIGGER_LIMIT until B1b` (`maxTriggers: 1`); `an empty list writes
  trigger_type manual`. Red, `aiToolsConfigPolicy.test.ts`: the tool accepts `triggers`.
- [ ] Implement; the worker still reads the legacy columns (unchanged behaviour).
- [ ] Whole API unit suite; Integration Tests; commit.

**Exit:** Integration Tests green; O3 per region after deploy.

**Execution split and parallelism:** PARALLEL GROUP 1: Task 1 ∥ Task 2. Task 3 after both. Opus: Tasks 2
and 3 (migration, partner export, RLS) and Task 1 (it moves the cron predicate out of
`automationRuntime.ts`, an execution-path file). No Sonnet tasks.

## B1b — Worker runs every trigger (API)

**Goal:** every trigger fires; a device runs at most once per quiet period across triggers; runs record
which trigger created them (C10). Cap raised to 5.

**Files:** `jobs/automationWorker.ts` (schedule registration per trigger row; event fan-out `:2306-2356`);
`services/featureConfigResolver.ts` (schedule scan `:2234` reads trigger rows);
`services/featureConfigResolver.ts` (event resolution through the reader, as A2b G1); the B1b migration;
`db/schema/automations.ts`; `services/automationQuietPeriod.ts` (create);
`routes/configurationPolicies/automationRuns.ts` (counters); `services/configurationPolicy.ts` (cap 5).

### Task 1: Schedules and events per trigger

- [ ] Red, `__tests__/integration/configPolicyMultiTrigger.integration.test.ts`: `two schedule triggers
  enqueue two slot jobs with distinct BullMQ job ids and occurrence keys`; `a slot job queued with the
  legacy occurrence prefix still runs once`; `an event trigger and a schedule trigger on one
  item both run`; `every run records trigger_kind and trigger_key`; `a removed trigger stops firing after
  the save`.
- [ ] Migration (columns); implement scheduling and occurrence keys; raise the cap.
- [ ] Commit.

### Task 2: De-duplication and limits

- [ ] Red, `services/automationQuietPeriod.test.ts` and the integration file:
  - `a device that came online at 06:10 runs from the event; the 06:15 slot counts it as covered`
  - `fifty reconnects in an hour give one run with a 60-minute period`
  - `a slot whose every device is covered writes skipped/all_devices_covered naming the covering runs`
  - `an old replica and a new replica during the deploy never both run one slot`
  - `quiet period 0 runs every occurrence`
  - `the 61st event-started device run in a minute is dropped and counted`
  - `covered and dropped counters appear in the item run list for 7 days`
  - `an event for a device and the schedule slot resolve the same device set` (parity, reviewed group
    with admissions)
- [ ] Implement C10. Commit.

**Exit:** whole API unit suite; Integration Tests green. Docs `features/automations.mdx` (triggers, quiet
period, rate limit), `features/configuration-policies.mdx`.

**Execution split and parallelism:** Task 1 → Task 2 (same worker file). All Opus (worker execution path).

## B1c — Triggers list and run history (web)

**Files:** `components/configurationPolicies/featureTabs/AutomationTab.tsx` (`:590-715` becomes a
Triggers list); `components/configurationPolicies/featureTabs/AutomationTriggerList.tsx` (create);
`AutomationRunHistory.tsx` (Trigger column, filter, counters line); locales (8).

- [ ] Task 1 — Red `AutomationTriggerList.test.tsx`: add schedule (cron + `TimezoneSelect`), add event
  (catalogue select), remove (`ConfirmDialog` only for the last automatic trigger), quiet period field
  0–1440 with default 60, validation messages from the shared schema; one page Save (settings rule 7).
  Implement; commit.
- [ ] Task 2 — Red `AutomationRunHistory.triggers.test.tsx`: Trigger column ("Schedule, daily 06:15",
  "Came online"), filter by trigger, per-trigger covered/dropped line labelled "last 7 days"; a warning
  on the item when the event rate limit dropped events in the last day; an item with only event triggers
  shows the rate-limit note in the editor. Implement; commit.

**Exit:** Test Web green; settings rule 9 statement (no setting; 1 place before and after).

**Execution split and parallelism:** Task 1 ∥ Task 2 (disjoint). Sonnet-eligible: both.

## B2a — Flow document v2 triggers (shared + API)

**Files:** `packages/shared/src/validators/flows.ts:13, :65, :122-125` (`FLOW_DOCUMENT_VERSION = 2`,
`triggers`); `services/flows/` (schedule registration, `eventTrigger.ts:168`, webhook ingest) per
trigger; `services/aiToolsFlows.ts` (`draft_flow`); flows quiet period.

- [ ] Red: `a v1 document parses as a one-item triggers list`; `published v1 versions are untouched`; `a v2
  flow with a schedule and an event trigger runs from both with one run per device per quiet period`;
  `each schedule trigger keeps its own cursor`; `event discovery finds v1 and v2 flows`; `a flow keeps one
  webhook`; `for a step that targets a group, an event-started run and a schedule-started run reach the
  same devices` (parity, §4.B.4); `a webhook payload can narrow the run to devices already in a step's target and never widen
  it`; `draft_flow accepts triggers`. Webhook-started script steps follow the flows completion spec's
  OD5 rule unchanged.
- [ ] Docs `features/flows.mdx` (triggers, quiet period).
- [ ] Implement; whole API unit suite; commit.

**Execution split and parallelism:** one task, Opus (flow execution path).

## B2b — Flow editor triggers (web)

**Files:** `components/flows/editor/` trigger section; reuse `AutomationTriggerList.tsx` (host `flow`).

- [ ] Red: the editor shows the triggers list with webhook allowed once; saving writes a v2 document.
  Implement; commit.

**Execution split and parallelism:** one task, Sonnet-eligible.

## B3 — Drop legacy trigger columns (release after B1b)

- [ ] Migration: drop `trigger_type`, `cron_expression`, `timezone`, `event_type` from
  `config_policy_automations`; redefine the export projection without them; remove the legacy mapping
  in the save path and the AI schema. Integration Tests (export suites); whole API unit suite.

**Execution split and parallelism:** one task, Opus (migration, partner export).

---

## Spec deviations

1. **A1 builds a config-policy run history** (spec §4.B.7 placed it in B1). The reported case is a
   config-policy automation and no screen lists its runs, so "skipped runs in run history" needs it.
2. **Automation items gain a stable key in A1** (spec §4.B.3 named only trigger ids). A policy save
   rewrites the rows and item names need not be unique, so history is keyed by policy and item key and
   records the name at run time. Codex's amendment; adopted.
3. **Partner-owned policy runs become readable** through a SELECT-only RLS policy and the run detail
   route (A1a), so a partner operator sees the skipped runs of a partner-wide policy (Q2).
4. **The reader ships behind a code switch** (`reviewedGroupsExecute()`) switched in A3a, so A2 is
   provably dark (upgrade snapshot) and the user-visible change lands with the admission screen.
5. **Device-scope readers return stored and execution sets separately**, so restrictive features keep
   stored membership and capability-granting features use admissions (Codex's amendment; adopted).
6. **Ordinary flow groups keep live rule evaluation** (spec §4.A.4 said every caller reads through the
   reader; it still does, and the reader keeps the flows predicate for ordinary groups). Codex's
   position, adopted on the evidence of `flowFleetFilterGroups.integration.test.ts`.
7. **Review changes need a confirmation in both directions and across the reference graph** (spec
   §4.A.2 required it for leaving one group) (Q3).
8. **Trigger ids are stable keys kept in the policy settings**, and B1b ships in the release after B1a so
   no older replica rewrites trigger rows while a second trigger exists.
9. **Covered and dropped counters live in Redis** for a labelled 7-day window, not in a table (Q4).
10. **Decommission ends admissions by a status trigger** plus the service paths (spec said cascade;
    decommission is a status change).
11. **Names.** Runs carry `trigger_key` / `triggerKey` (spec §6 said `triggerId`), and the save takes
    `confirmReviewChange` for both directions (spec §6 said `confirmReviewExit`). A `keep` action and a
    `kept_at` column implement "keeps it" (§4.A.3), which the spec named but did not model.

## Owner rulings (2026-12-11)

- **Q1. MFA gate for admission:** `requireMfa()`, the check script runs use.
- **Q2. Partner-wide policy runs:** partner operators can read runs of partner-owned policies (A1a,
  SELECT-only RLS policy and the run detail route).
- **Q3. Entering review:** a save that makes any group reviewed (itself or through a referencing group)
  answers 409 and needs a confirmation. An AI caller may confirm entering, never leaving.
- **Q4. Covered and dropped counts:** Redis counters over a labelled 7-day window.
- **Q5. Start order:** A0a, A1a and A2a start in parallel; B1a when A1a and A2b have merged; B1b after
  A3a and once B1a is released.
