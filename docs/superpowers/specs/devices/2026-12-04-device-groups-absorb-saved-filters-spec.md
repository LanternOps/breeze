---
title: Device groups absorb saved filters; a group is usable from every list and target picker
status: Approved by the owner 2026-12-04, decisions recorded in §8; advisor quorum Opus + Codex (§11)
date: 2026-12-04
issues: "#13117 (this spec)"
related: "#10498 / #10521 (partner-wide groups, delivered), #9900 (execution targets, reviewed membership), #8957 (per-assignment filters), #13124 (per-user list presentation), #6721 (dashboard click-through), #9179 (group exclusion)"
---

# Device groups absorb saved filters

Evidence labels: **verified** means read in source at `a55b3e0aea` (origin/main, 2026-12-03);
**inferred** means reasoned from code, not executed; **not checked** means not looked at. Paths are
relative to `apps/api/src/` unless they start with `apps/`, `packages/` or `docs/`.

## 1. Problem

MSPs moving from other RMMs rely on one object: a named set of devices, defined once by a rule, that
they look at, act on, and use as the target of a job, a policy or a counter ("create once, use
multiple", community live build session on 2026-12-03). Breeze has two objects that each do part of
that job:

- A **saved filter** is what the Devices list saves as a "view". Nothing can point at it. The target
  picker copies its conditions into an inline filter, so later edits change nothing.
- A **dynamic device group** is what every consumer can target, but it is made on another page and does
  not start from the filter the technician just built.

They share one rule format and one engine. The owner ruled on #13117 (2026-12-04) that they become one
object, **the device group**; a saved filter becomes a dynamic group. The reasons were ruled in #10498:
a stored membership is one indexed read per device for every resolver, it leaves an audit row per join
and leave, every consumer gets the same answer, and pinning, exclusions and join/leave hooks build on
it. This spec does not reopen that ruling.

## 2. Users and scope

- **Organization scope:** a technician saves a Devices list filter as a group owned by that
  organization, finds it in the Views menu, and picks it by reference as a target.
- **Partner scope, full org access** (`canManagePartnerWidePolicies`): the same, saved as a
  partner-wide group ("All organizations"). A selected-access partner user reads groups and sees
  partner-group members only in their orgs (unchanged from #10521).
- **API, MCP and AI callers:** `manage_groups` becomes the one tool; `/filters` CRUD retires.

In scope (owner's list on #13117): (1) save as group, groups in the Views menu, pickers by reference;
(2) migrate `saved_filters`, redirect the settings page, merge the AI tools; (3) partner-wide groups as
targets beyond partner configuration policies; (4) groups as a scope for alerts, reports and dashboard
counters; (5) freshness and evaluation cost, measured.

## 3. Current behaviour

All items verified at `a55b3e0aea` unless marked.

### 3.1 Saved filters

- `saved_filters`: `id`, `org_id` NOT NULL, `name` varchar(200), `description`, `conditions` jsonb,
  `created_by`, timestamps (`db/schema/filters.ts:5-14`). Nothing stores a saved-filter id;
  `DeviceTargetSelector.tsx:229-236` copies `filter.conditions` into a `type: 'filter'` target. Docs
  say saved filters are referenced by deployments and groups
  (`apps/docs/src/content/docs/reference/filters-and-search.mdx:15`); the code copies.
- Routes (`routes/filters.ts`, mounted at `index.ts:1155`): `GET /` :259, `POST /` :303, `GET /:id`
  :364, `PATCH /:id` :383, `DELETE /:id` :429, `POST /:id/preview` :459, ad-hoc `POST /preview` :114.
  Read needs `devices:read` (:20); write needs `devices:write` (:21) and MFA. The ad-hoc preview is how
  the Devices list resolves its filter to ids (`apps/web/src/hooks/useAdvancedFilterIds.ts:59`); it
  is not a saved filter and stays.
- Create and update check shape only (:38-40); `validateFilter` runs only in the ad-hoc preview (:139).
  The shared schema checks the field-key format and the operator enum, not the catalog
  (`packages/shared/src/validators/filters.ts:104-117`). A stored row can hold a rule a group refuses.
- Visibility is org-wide, with no `created_by` filter and no site check (:275); a partner user sees
  every accessible org (:72). Create needs an `orgId` from a partner user with several orgs (:318-326).

### 3.2 Device groups

- `device_groups` (`db/schema/devices.ts:763-788`): `org_id` XOR `partner_id`, `site_id`, `name`
  varchar(255), `type`, `filter_conditions`, `filter_fields_used`, `filter_revision`,
  `evaluated_revision`, `evaluated_at`, `evaluation_failed_orgs`, `parent_id`. **No `description`, no
  `created_by`.** Names are not unique per org (only `device_groups_id_org_id_uniq`, :786).
- `device_group_memberships` (:790-811): `org_id` is the device's org; `is_pinned`; `added_by`
  manual|dynamic_rule|policy. `group_membership_log` (:814-835) records joins and leaves with reasons.
- Routes (`routes/groups.ts`, `index.ts:1132-1133`): the same `devices:read` / `devices:write` (:36-37).
  Org-group create runs `validateFilter` (:735) and evaluates inline (:853); partner-group create
  validates (:659) and queues evaluation (:669). List `ownerScope` defaults to `organization` (:118).
- A site-restricted user lists only groups bound to one of their sites (:413, :419-422), so an org
  group with `site_id NULL` is hidden from them.
- Org groups always return `evaluation: null` (:360-363); only partner groups show "Last evaluated"
  (`apps/web/src/components/devices/PartnerGroupDetails.tsx:8-29`). No refresh endpoint exists.

### 3.3 Evaluation and freshness

- `requestDeviceGroupReevaluation` (`jobs/deviceGroupJobs.ts:249`) has 18 call sites (heartbeat,
  enrollment, provisioning, mTLS, software inventory, custom fields, site and org moves, warranty...).
  Queue `device-group-reevaluation` coalesces per device, 5 s delay, concurrency 4 (:82, :117, :232,
  :393).
- The per-device job loads every dynamic group of the device's org and partner, walks each rule in
  TypeScript, and evaluates the groups whose fields overlap the changed fields
  (`services/groupMembership.ts:620-640`). Its cost grows with the group count even when nothing
  overlaps; a site change selects every group.
- Heartbeat requests re-evaluation only for `hostname, osVersion, osBuild, deviceRole, helperVersion`
  (`routes/agents/heartbeat.ts:1957`). Status writes from the offline detector
  (`jobs/offlineDetector.ts:428, :520`) and the WebSocket open path (`routes/agentWs.ts:3357`) request
  none. Rules on `status`, on dates with `withinLast`/`notWithinLast`, or on `daysSinceLastSeen`,
  `daysSinceEnrolled` and the 30-minute `logShippingFailing` (`services/filterEngine.ts:44-45,
  :144-146, :154-155`) change membership only when another event or a save re-evaluates the device
  (inferred from the call sites).
- A 6-hourly sweep (`jobs/scheduleRegistry.ts:333`) evaluates every dynamic partner group, and the org
  groups with `software.*` fields one by one in one job (`jobs/partnerGroupEvaluationJobs.ts:172-210`).
- The #10521 benchmark (`apps/api/scripts/partner-group-eval-benchmark.ts`, not in CI; 200 orgs,
  9,960 devices, 10 partner groups) measured on PR #10672: churn of 9,960 flips × 10 groups drained in
  142 s at job p95 68 ms, sweep 11.5 s. **No scenario has many org groups per org.**

### 3.4 Consumers and pickers

- Consumers holding a group id: config-policy assignments (`db/schema/configurationPolicies.ts:80`),
  monitor Deploy-to (`routes/monitorDefinitions.ts:344`), automations, script runs
  (`services/scriptRunTargets.ts:79-125`), deployments (`services/deploymentTargetResolver.ts:65-95`),
  maintenance windows, security sweeps, backup SLA, peripheral and browser policies, endpoint messages,
  AI agent triggers, flows (`packages/shared/src/validators/fleetFilter.ts:56`), contract and quote
  lines, the org default group.
- `partnerGroupTargetRefusal` (`services/deviceGroupOwnership.ts:74`) answers "Partner-wide device
  groups can only be targeted by partner configuration policies" from 16 files (9 routes, 7 services).
- Inline filter targets are stored in `deployments.target_config`, `automations.conditions`, software
  deployment `options.targetFilter` and flow definitions, and evaluated per org at run time
  (`deploymentTargetResolver.ts:97-125`).
- `DeviceTargetSelector` modes are `all | manual | groups | filter` (:14), used by `SweepDialog.tsx:413`,
  `DeploymentWizard.tsx:1083`, `AutomationForm.tsx:705` and `flows/editor/TargetSection.tsx:60`.
  Partner-wide automations and flows offer only `all` and `filter`.
- The Alerts list also offers saved filters: `AlertsPage.tsx:721` renders `DeviceFilterBar`, whose
  `showSavedFilters` defaults to true (`DeviceFilterBar.tsx:40`).
- Alert conditions are monitors attached through policies; legacy alert-rule writes return 410
  (`routes/legacyAlertingGone.ts:3-9`). Reports have no group scope
  (`services/reportConfigSchemas.ts:44-50`). The dashboard is a fixed layout scoped by the global org
  selector (`apps/web/src/components/dashboard/DashboardPage.tsx:48-51, :82-107`).
- `organization_users.device_group_ids` (`db/schema/users.ts:154`) limits nothing; invites refuse it
  (`routes/users.ts:177-178`). Out of scope.

### 3.5 Web

- Views menu (`apps/web/src/components/devices/SavedViewsMenu.tsx`): stores conditions only (:168),
  never the search text (:11-12), and applies them across the current fleet selection (:147). The
  per-browser default view is the saved filter's **id** in localStorage `breeze.devices.defaultView`
  (:27-46). In the all-orgs view it asks which org owns the view (:321-341).
- Devices list (`DevicesPage.tsx`): the advanced filter is a `FilterConditionGroup` in the hash
  (`#filtersV2=`, :422). Status, OS, role, org, site and group chips are conditions already. Outside the
  rule: search text, the VPN facet, device class, sort, columns, page size (`deviceListFilters.ts:11-21`,
  `mergedListFilter.ts:297-348`, `deviceClassFilter.ts:14`). Network and manual assets are filtered
  client-side (`mergedListFilter.ts:342`). `groupId` is a server-resolved condition
  (`filterFields.ts:106`, `filterEngine.ts:654-678`).
- "New group" links to `/devices/groups#create` with nothing carried (`DevicesPage.tsx:2544`).
- `GroupOwnerScopeField.tsx:5-28` offers "This organization" / "All organizations" when
  `canCreatePartnerGroup` (`partnerGroups.ts:34`); partner is the default only in the explicit
  all-orgs view (`useDefaultOwnerScope.ts:28`). Partner groups refuse `groupId` and `orgId` rules
  (`partnerGroups.ts:9`).
- Settings > Saved Filters is `pages/settings/filters.astro` (catalog `settingsCatalog.ts:110`).
  Retired settings pages are one-line `Astro.redirect(..., 301)` pages
  (`pages/settings/webhooks/index.astro:4`), accepted by `settingsPageRegistry.test.ts:43-57`.

### 3.6 AI tools

- `manage_groups` (`services/aiToolsFleet.ts:1870`): nine actions; writes Tier 3 supervised
  (`aiGuardrails.ts:566, :998`). `manage_saved_filters` (`services/aiToolsUI.ts:49`): `list, get,
  create, delete`; writes **Tier 2** (`aiGuardrails.ts:298`). Its create stores the conditions after a
  schema check only (`aiToolsUI.ts:146-153`).
- Flow definitions can name `manage_saved_filters.filterId` as a reference field
  (`flows/referenceFields.contract.test.ts:394`).
- The name also appears in `TOOL_TIERS` (`aiAgentSdkTools.ts:853`), `toolInputSchemas`
  (`aiToolSchemas.ts:2571`), guardrails (`aiGuardrails.ts:502, :2490`), `aiToolMfaGate.ts:119`,
  `aiToolRateLimits.ts:180`, `MCP_COVERAGE` (`mcpCoverage.ts:572`), `WISP_NON_FOCAL_TOOLS`
  (`wisp/toolSubjects.ts:318`), `TOOL_CAPABILITY` (`aiAgents/agentToolCatalog.ts:441`), golden prompt
  g72, the web tier table (`ai-risk/tierConfig.ts:315`), 8 locale files, two docs pages and nine
  contract or integration tests. Tool-index byte budget: `aiToolIndex.test.ts:208, :256` (7,040 bytes).
  Renames use `DEPRECATED_TOOL_ALIASES` (`services/aiToolAliases.ts:34`): name only, MCP only.

## 4. Proposed design

### 4.1 One object

The device group (static or dynamic, org-owned or partner-wide) is the one saved set of devices.
"Saved filter" and "saved view" are retired terms; "view" is kept for per-user presentation (columns,
sort), which is #13124. Search finds groups by "filter", "view", "saved search" and "collection" too.

### 4.2 Save a list filter as a group

- The Views menu's "Save view" becomes **Save as group**. It opens the group create form in a dialog on
  the Devices list, prefilled with the current advanced filter; the toolbar "New group" link opens the
  same dialog. No navigation, so nothing is lost.
- **Mapping.** The advanced filter maps one to one into `filter_conditions`. Search text, VPN facet,
  device class, sort, columns and page size are not part of a rule. The dialog lists any that are
  active under "Not saved with the group" and shows the group preview count. Save is not blocked.
- **Validation** is the group route's: `validateFilter`, reference and cycle checks, field errors shown
  in the dialog.
- **Owner.** `GroupOwnerScopeField` as today, under Partner-Wide First: "All organizations" when
  `canCreatePartnerGroup`, default in the explicit all-orgs view, disabled with the reason when the
  rule uses `orgId` or `groupId`. In one org's view the owner is that org; in fleet scope without
  partner-wide rights the existing org picker stays.
- **Changing an open group's rule** offers "Save as new group" and, for a writer, "Update group" with a
  confirmation, because the group may be a target.

### 4.3 Groups in the Views menu

- The menu lists groups (`ownerScope=all` for partner users) in "Created by me" and "All" sections,
  with an "All orgs" badge for partner groups and search.
- **Choosing a group filters by stored membership**: it sets the advanced filter to `groupId equals
  <id>`, the existing server-resolved condition, so the list shows what every target sees. The menu and
  the list header show "Evaluated <time>" and a **Refresh** action (§4.8). "Edit rule" opens the rule
  as an editable advanced filter (§4.2).
- **Default view.** The localStorage key keeps working because a converted group keeps its saved
  filter's id (§4.5). It stays per-browser until #13124 gives it a per-user home.

### 4.4 Target pickers take a group by reference

- `DeviceTargetSelector` and the Alerts list's `DeviceFilterBar` drop the saved-filter copy. Groups mode
  already stores a reference.
- Filter mode stays for one-off runs, with a **Save as group** action that creates the group and
  switches the target to groups mode. Stored inline-filter targets are not touched.
- Execution gating is unchanged: a converted group is judged by the same rules as any other group, and
  an inline filter as today. Picker warnings belong to #9900.

### 4.5 Migrating `saved_filters`

Conversion needs `validateFilter`, `extractFieldsFromFilter` and an evaluation, all TypeScript, so it
is an application job. The SQL migration only adds columns.

1. **Migration (W1)**, named to sort after the newest migration at implementation time (today
   `2027-02-03-110000-device-volume-history.sql`): `device_groups` gains `description text` and
   `created_by uuid REFERENCES users(id) ON DELETE SET NULL`, with `ADD COLUMN IF NOT EXISTS`. It
   writes no rows; any later write in it elects system scope first.
2. **Conversion job (W2)** `saved-filter-conversion`: at worker start and hourly through the
   compatibility release; one org per transaction in `withSystemDbAccessContext`, outside any ambient
   context. Per row:
   - Parse the JSON, then `validateFilter`, then the group writer's reference and cycle checks
     (`routes/groups.ts:704`, `groupFilterRefs.ts:56`). A failing row is not converted.
   - Insert a dynamic org group with **the same `id`**, `org_id`, `name`, `description`, `created_by`,
     both timestamps, `filter_conditions`, `filter_fields_used` and `site_id NULL`, and **delete the
     saved-filter row in the same transaction**. Consuming the row makes retries safe, and no late
     write can resurrect a group the user has since deleted.
   - A group already holding that id while the row still exists means the row is quarantined: left in
     place and reported, never overwritten.
   - A **name collision** always yields a new group named " (2)", " (3)" in id order. No merge into an
     existing group, which may carry a site, pinned members or targets of its own.
   - Evaluation is enqueued after commit on a rate-limited queue, never inline; a group still at
     `evaluated_at NULL` is re-enqueued on the next run.
   - One audit row per converted, skipped or quarantined row.
3. **Dry run first.** A report-only mode logs counts per region (rows, invalid, collisions, quarantined,
   rows created by site-restricted users, rows created by partner-scope users and how many of those
   qualify for partner-wide) before conversion is switched on.
4. **Invalid rows** stay in `saved_filters` and are listed on the Device Groups page with the reason, a
   JSON download and "Open in editor", until the removal release.
5. **Compatibility, one release.** `GET /filters`, `GET /filters/:id`, `POST /filters` and
   `POST /filters/:id/preview` become a shim over org-owned dynamic groups, with the same permissions
   and MFA, `validateFilter` enforced, and `Deprecation` / `Sunset` headers. `PATCH` and `DELETE`
   answer 410 pointing to `/groups`, so the shim never edits or deletes a group that something targets.
   An old replica writing a row during a rolling deploy is converted on the next hourly run. No caller
   outside this repo was found (partner API, OpenAPI, mobile, extensions); the public API reference
   (`reference/api.mdx:1054-1064`) is the reason for a shim at all. `POST /filters/preview` stays.
6. **Removal (W6, a later release):** `DROP TABLE IF EXISTS saved_filters`, and in the same PR, never
   earlier, its entries in `CORE_ORG_CASCADE_DELETE_ORDER` (`services/tenantCascade.ts:999`),
   `orgMergeRegistry.ts:1317` and `CORE_TENANT_EXPORT_POLICY` (`tenantExportPolicyRegistry.ts:924`);
   delete `db/schema/filters.ts` and the shim. Audit history keeps resource type `saved_filter`.
7. **Org merge** repoints `org_id` and does not rewrite ids inside rules
   (`services/orgMergeExecutors.ts:40`). Converted groups inherit that existing group behaviour. Tests
   run a merge and an erasure during conversion, before evaluation.

**What changes for a user** (verified in source, not in a browser):

- A view applied its conditions across the fleet selection; its converted group holds only its owner
  org's devices. How partner users get the fleet-wide set back is Decision 11.
- A site-restricted user cannot list a converted group, which has no site (§3.2; Decision 10).
- Network and manual assets have no group membership, so they leave the list when a group is chosen.

### 4.6 Partner-wide groups as targets beyond partner configuration policies

History: #10498 ruled (OD2) that only partner-owned policies reference a partner group, and (OD3) that
v1 targets are config-policy assignments and monitor Deploy-to, every other surface returning an
explicit 400, with the rest "as a follow-up issue". This section is that follow-up for
**partner-owned** consumers. It does not change OD2: org-owned consumers stay refused (Decision
6).

| Consumer | Needs | Order |
|---|---|---|
| Partner-wide automations | `groups` mode for partner groups; save-time change in `automationTargetValidation.ts`; runtime change in `automationRuntime.ts` / `automationWorker.ts`, which run in system scope and so join membership org to device org and check the group's partner against the automation's partner explicitly | W4 |
| Script runs and software deployments started in fleet scope by a partner user | only for `canManagePartnerWidePolicies`; site checks; one aggregate device cap; concrete device ids frozen before any approval; per-org catalog validation and retry-safe per-org children for deployments; per-org audit correlated by request id (script audit today takes the first device's org, `scriptExecution.ts:520`) | W5 |
| Partner-wide flows | `target.groupIds` and `fleetFilter.groupId` have separate resolvers (`flows/builtins/fleetTargets.ts:90, :195`); definition owner and run org must be carried apart, and preapproval digests must cover the group. Its own short design | follow-up |
| Maintenance windows, endpoint messages, security sweeps, peripheral and browser policies, backup SLA | each needs a partner-owned shape first; refusal stays | follow-up |
| Contract and quote lines, org default group, AI agent triggers | org by nature; refusal stays | never |

- **Resolution.** Memberships carry the device's org, so a partner group resolves to device ids with
  one indexed read, then splits per org for dispatch and audit. Request-path RLS clamps a
  selected-access caller to their orgs, which is why only full-access partner users may target one.
  Worker paths do not rely on RLS and check ownership explicitly.
- **Execution gating** is the existing check, applied unchanged.
- Tests: cross-partner rejection at save and at run; a selected-access caller refused.
- `partnerGroupTargetRefusal` keeps its text for every surface outside W4 and W5.

### 4.7 Alerts, reports and dashboard counters

- **Alerts: no new scope.** Alert conditions are monitors attached through policies, and both a policy
  assignment and monitor Deploy-to already take a group. The group page gets a "Monitor this group"
  entry that opens Deploy-to with the group chosen. The legacy alert template scope is not extended.
- **Reports: follow-up issue.** Smallest change: `groupIds` in report filters, resolved through
  memberships in `reportGenerationService.ts:443-447`.
- **Dashboard counters: follow-up issue.** A member count is one indexed count, but the dashboard has no
  per-user configuration; a "pinned groups" card needs a per-user home (#13124) and click-through
  (#6721) first.

### 4.8 Freshness

- The API returns `evaluation: { state, evaluatedAt }` for org groups too. `evaluated_at` is stamped
  only by a successful whole-group run of the current `filter_revision`.
- **Refresh:** `POST /groups/:id/evaluate` (`devices:write`), queued, coalesced and limited to one per
  minute per group. The UI shows "Evaluating…", then the new time, and re-fetches the list ids.
- **Status.** Every writer of `devices.status` (heartbeat, WebSocket open, offline detector) requests
  re-evaluation with `changedFields: ['status']` after commit, on an actual transition only. Only
  groups whose rule uses `status` are evaluated.
- **Time-relative rules** (`withinLast`, `notWithinLast`, `daysSinceLastSeen`, `daysSinceEnrolled`,
  `logShippingFailing`): a stated maximum lag of **15 minutes**, met by a sweep of exactly these groups
  at that cadence. The editor hints when a rule's window is shorter than the lag.
- Whether every dynamic org group also joins the 6-hourly sweep is Decision 8.

## 5. Evaluation cost and measurement

Converted filters add dynamic groups. Cost lands in the per-device job (one filter query per
overlapping group, plus the walk of every rule), in whole-group evaluations, and in any widened sweep.
Production counts are **not known**.

**First fix, before widening anything:** per-device discovery uses the SQL overlap on
`filter_fields_used` that `events/deviceEvents.ts:128` already uses, instead of walking every rule
(`groupMembership.ts:627-636`). That removes the cost that grows with idle groups.

**Query to run** per region, read-only, in a `BEGIN READ ONLY` transaction after
`SELECT set_config('breeze.scope','system',true)`: one row per org, ranked by devices × groups.

```sql
WITH d AS (SELECT org_id, count(*) n FROM devices GROUP BY org_id),
     f AS (SELECT org_id, count(*) n FROM saved_filters GROUP BY org_id),
     g AS (SELECT org_id, count(*) n FROM device_groups WHERE type = 'dynamic' GROUP BY org_id),
     p AS (SELECT partner_id, count(*) n FROM device_groups
           WHERE type = 'dynamic' AND org_id IS NULL GROUP BY partner_id),
     ff AS (SELECT org_id, count(DISTINCT fld) n FROM (
              SELECT org_id, jsonb_path_query(conditions, 'lax $.**.field') #>> '{}' fld FROM saved_filters
              UNION ALL SELECT org_id, unnest(filter_fields_used) FROM device_groups) x GROUP BY org_id)
SELECT o.id, coalesce(d.n, 0) devices, coalesce(f.n, 0) filters, coalesce(g.n, 0) org_groups,
       coalesce(p.n, 0) partner_groups, coalesce(ff.n, 0) distinct_fields,
       coalesce(f.n, 0) + coalesce(g.n, 0) + coalesce(p.n, 0) groups_after
FROM organizations o LEFT JOIN d ON d.org_id = o.id LEFT JOIN f ON f.org_id = o.id
     LEFT JOIN g ON g.org_id = o.id LEFT JOIN ff ON ff.org_id = o.id
     LEFT JOIN p ON p.partner_id = o.partner_id
ORDER BY coalesce(d.n, 0) * (coalesce(f.n, 0) + coalesce(g.n, 0) + coalesce(p.n, 0)) DESC LIMIT 50;
```

A second query counts each field across all saved filters (same `jsonb_path_query`, grouped by value).
Event rates per changed field are not recorded today (inferred from the queue code); W1 adds a
per-field counter on `device-group-reevaluation` and reads a week of it before the benchmark.

**Benchmark extension.** An org-group scenario in `partner-group-eval-benchmark.ts`, built from the worst
observed rows: the 2,000-device org with K = 10, 50 and 200 dynamic org groups following the measured
field mix; churn of software, tag, custom-field, heartbeat and status changes; the widened sweep running
during churn. Criteria are fixed before the first run, reusing #10521's: per-device job p95 ≤ 200 ms,
10k-device churn drain ≤ 15 min, 0 failed jobs, 0 deadlocks, 0 writes on a steady-state re-run, sweep
≤ 10 min. Two measures are new: queue-to-membership lag p95, and a real Devices-list request with a
group filter at p95 ≤ 300 ms (the existing probe is a primary-key lookup).

**Options if it does not fit:** (a) evaluate every group, as today; (b) evaluate a group nothing targets
only when it is opened. (b) needs a reliable "is targeted" index over about 15 consumer tables, a
consumer missing from it would read stale members, and every membership reader would have to know a
group is stale. **Recommendation: (a)**; build (b) only if the measured numbers fail at the measured K.

## 6. Tenancy and data model impact

- **New columns** on `device_groups`, `description` and `created_by`: export policy `included` for both
  (`tenantExportPolicyRegistry.ts:435` excludes only `rules` and `filter_conditions`). No cascade or
  merge entry changes; `ON DELETE SET NULL` never blocks a user's erasure. The plan checks the
  partner-export material triggers on `device_groups` before the `ADD COLUMN`.
- **Converted rows** are org groups in the filter's own org, written in system scope one org per
  transaction. RLS is unchanged; no new table. W6 removes `saved_filters` with its three registry
  entries in one PR (RLS coverage discovers shape-1 tables itself).
- **Partner targets** (§4.6) add no column. A write path that starts accepting partner groups accepts
  only the caller's own partner's groups.
- **Settings rule 9.** No setting is added. Places a saved set of devices is configured: 3 before (Views
  menu, Settings > Saved Filters, Device Groups), 1 after (Device Groups, also reached from the Views
  menu dialog). `/settings/filters` redirects 301 to `/devices/groups` (rule 8).

## 7. Out of scope

- Reviewed or attested membership for rules on device-reported fields, any change to the
  execution-target gate, and the picker warning for a group a feature will refuse (all #9900).
- Per-assignment filters (#8957), complementary as ruled in #10498.
- Per-user presentation: columns, sort, a per-user default (#13124).
- Private groups (Decision 7), `organization_users.device_group_ids` enforcement, static partner
  groups, pinning and nesting (#10498 OD4), converting stored inline-filter targets.

## 8. Decisions

**Ruled by the owner on 2026-12-04.** The owner accepted the recommendation on every decision below,
with one exception on 5. The options are kept for the record.

| # | Ruling |
|---|---|
| 1 | (a) Application job, dry run first. |
| 2 | (a) Invalid saved filters stay unconverted and listed until the removal release. |
| 3 | (a) One release of the read-and-create shim, then removal. |
| 4 | (a) Stored membership with evaluated time and Refresh; W1 ships before W3. |
| 5 | (a) only. `manage_saved_filters` is removed with no alias and `manage_groups` `create` stays Tier 3. **(c) is not approved**: lowering the tier changes an AI guardrail and waits for a separate guardrail review and ruling. Until then an AI-saved set needs an approval. |
| 6 | (a) #10498 OD2 stands; W4 then W5. |
| 7 | (a) No private groups; `created_by` and "Created by me". |
| 8 | As recommended: (b) only if §5 measures the widened sweep under 10 minutes while churn runs, otherwise (a). |
| 9 | (a) Only "Monitor this group" here. Follow-ups filed: #13138 (report `groupIds`), #13139 (dashboard counters). |
| 10 | (a) Accept, checked against the dry-run count before conversion is switched on. |
| 11 | (a) Convert as org-owned groups; one-click **Make partner-wide** in the all-organizations view. |

The original text of each decision follows.


1. **Conversion mechanism.** (a) Application job that consumes each row, dry run first (§4.5); (b) SQL
   `INSERT … SELECT`, evaluation left to the sweep. (b) cannot run `validateFilter` and would store
   rules groups refuse. **Recommend (a).**
2. **Invalid saved filters.** (a) Leave unconverted and listed with download and "Open in editor" until
   the removal release; (b) convert to empty static groups; (c) drop at conversion. **Recommend (a).**
   Depends on the dry-run count.
3. **`/filters` compatibility.** (a) One release of a read-and-create shim, PATCH/DELETE 410, then
   removal; (b) 410 for everything at once. **Recommend (a)**: the API reference documents `/filters`.
4. **Views menu semantics.** (a) Stored membership (`groupId equals`) with evaluated time and Refresh;
   (b) re-run the rule live. (b) makes the list disagree with targets. **Recommend (a)**, with the §4.8
   status and time-relative fixes shipped first (W1 before W3).
5. **AI tool merge.** (a) Remove `manage_saved_filters` in W2 with no alias (aliases are name-only and
   the arguments differ); (b) a thin wrapper for one release. Under either, an AI-saved set (Tier 2
   today, `aiGuardrails.ts:298`) becomes a `manage_groups` create, Tier 3 supervised (`:566, :998`),
   and needs an approval it did not need before. (c) Keep (a), and lower `create` to Tier 2 only for a
   new **dynamic** group with no `deviceIds`; `update`, `delete`, `add_devices`, `remove_devices` stay
   Tier 3. Create is Tier 3 because membership feeds agent run scope, group-targeted config and
   peripheral policies, and peripheral reconciliation (`aiGuardrails.ts:563-565`, #10149), all of which
   read a group **by id**. For (c) to be safe, each checked at `a55b3e0aea`: a new id is referenced by no
   assignment, trigger, target or `groupId` rule until a later write adds one, and that write keeps its
   own tier; membership is the group's own rows, with no parent inheritance
   (`groupMembership.ts:117-142`) and no parent field in the AI schema (`aiToolSchemasFleet.ts:95-104`);
   no join or leave hook exists. The create must also keep the agent-principal refusal every Tier 2
   write needs (#6911, `aiToolsUI.ts:130-133`), the site and device-scope checks, the route's
   validation and evaluation, and the rate limit. (c) changes an AI guardrail, so it needs the owner's
   explicit ruling and a guardrail review (tier parity tests, `ai-risk/tierConfig.ts`). **Recommend (a)
   with (c)**, subject to that ruling: the code gives no reason a new, unreferenced dynamic group must
   be supervised. If (c) is declined, (a) alone with Tier 3. The plan first inventories stored flows
   that name `manage_saved_filters.filterId`.
6. **Partner groups for org-owned consumers.** #10498 OD2 ruled: partner-owned policies only. (a) Keep
   it; add partner-wide automations (W4), then fleet-scope script runs and deployments (W5); (b) also
   let org-owned policies and automations target a partner group, clamped to their org, reversing OD2.
   **Recommend (a)**; (b) needs its own decision and review.
7. **Personal groups.** (a) None; `created_by` and a "Created by me" section; (b) a private visibility
   flag. A private group could become a target nobody else can see. **Recommend (a).**
8. **Safety sweep for org groups.** (a) Status events and the 15-minute time-relative sweep only; (b)
   also every dynamic org group in the 6-hourly sweep, run per org. **Recommend (b) only if §5 measures
   the widened sweep under 10 minutes while churn runs**, otherwise (a).
9. **Alerts, reports, dashboard.** (a) Only "Monitor this group" here; report `groupIds` and dashboard
   counters as follow-up issues; (b) report `groupIds` here too. **Recommend (a).**
10. **Site-restricted users.** A converted group has no site, so a site-restricted user loses it. (a)
    Accept; they re-save views as site-bound groups; (b) let them list org groups with no site and see
    only members in their sites; (c) bind such a user's filters to their first site at conversion.
    **Recommend (a)**: (b) changes the group read model, (c) silently narrows the rule. Depends on the
    dry-run count of such rows.
11. **Views that partner users applied across every organization.** A partner user lists the saved
    filters of every accessible org (`routes/filters.ts:72, :275`), each applied across the fleet
    selection (`SavedViewsMenu.tsx:147`); after conversion the same item shows one org's devices. For
    an MSP this is the main audience. (a) Convert as org-owned groups (§4.5); in the Views menu, when
    the all-organizations view is active and the user has `canCreatePartnerGroup`, offer a one-click
    **Make partner-wide** on an org group whose rule has no `orgId` or `groupId` condition. It creates
    a partner-wide group with the same rule and leaves the org group in place. The dry run counts
    filters created by partner-scope users (§4.5 step 3). (b) At conversion, turn qualifying rows
    created by a full-access partner user into partner-wide groups automatically; users of every other
    org would then see the group's name and their own members (#10521 OD5), and it guesses intent.
    (c) A release note only. **Recommend (a).** It is the existing partner create, `POST /groups` with
    `ownerScope: 'partner'` and the same rule (`routes/groups.ts:645-669`), which already requires
    `canManagePartnerWidePolicies` (org access `all`, `services/partnerWideAccess.ts:26-29`), refuses
    site-restricted callers (`groups.ts:648-649`) and refuses `orgId` / `groupId` rules
    (`groupFilterRefs.ts:76-90`). The web side has `canCreatePartnerGroup` (`partnerGroups.ts:34`) and
    `partnerGroupFilterHasRefusedField` (`partnerGroups.ts:15-19`); the server stays authoritative.

### Gate B answers (plan approval, 2026-12-04)

The owner approved the plan and every recommendation in it: conversion marks `converted_at` instead of
deleting the row, and `/filters` edits keep working on unconverted rows (amending rulings 1 and 3);
self-hosted rollout is report in release N, on by default in N+1, drop in N+2; the Devices-list menu is
labelled **Groups**, not Views; fleet-scope software deployments to partner groups move to #13183; stored
flows that name `manage_saved_filters` are rewritten to `manage_groups` in a migration. Tracking: #13184.

## 9. Rough wave shape

- **W1** API: columns, org-group evaluation state, refresh endpoint, status and time-relative
  re-evaluation, SQL overlap in per-device discovery, benchmark extension and measured run (exit).
- **W2** Conversion job (dry run, then convert), `/filters` shim, AI tool merge, docs.
- **W3** Web: Views menu on groups, Save as group dialog, pickers (including the Alerts list), settings
  redirect, locales.
- **W4** Partner groups for partner-wide automations. **W5** for fleet-scope script runs and
  deployments.
- **W6** (next release) Drop `saved_filters`, its registries, the shim and the saved-filter dropdown in
  `DeviceFilterBar.tsx:57-118`.
- Follow-up issues: report `groupIds` (#13138), dashboard group counters (#13139), partner groups in
  flows (#13140).

## 10. Test and rollout notes

- W1 and W2 touch a tenant table and a background writer: full rigor, the Integration Tests job, and
  the export-policy suites (`tenant-export-policy.integration.test.ts`,
  `tenantExportErasureRoundtrip.integration.test.ts`) for the new columns.
- Conversion: idempotent re-run; same id and timestamps; deterministic suffixes; invalid and quarantined
  rows; an old-replica write converted on the next run; org merge and erasure during conversion and
  before evaluation; no ambient context.
- AI tool removal sweeps every registry in §3.6; run the whole API unit suite after the last commit.
  The tool-index budget should shrink.
- Web: `settingsPageRegistry.test.ts` (redirect page), `settingsCatalog.test.ts:120` and
  `SettingsCatalog.test.tsx:56` (hard-coded catalog entries), `localeParity.test.ts` (new keys in all 8
  locales: en, pt-BR, es-419, fr-FR, fr-CA, de-DE, it-IT, tr-TR), `no-silent-mutations` (dialog writes
  go through `runAction`). Dialog state lives in the hash.
- Rollout: W2 ships with conversion off and the dry-run report on, read per region before conversion is
  switched on. Docs change in W2 and W3 (`filters-and-search.mdx`, `devices.mdx`, `device-groups.mdx`,
  `api.mdx`, `ai.mdx`, `mcp-server.mdx`).

## 11. Advisor quorum

The author (Opus) drafted the spec and its recommendations first. Codex (`gpt-6.2-astra`, reasoning
`xhigh`, read-only sandbox) reviewed the draft against `a55b3e0aea`. Each Codex claim adopted below was
checked in source first.

**Agreed:** an application job with a dry run and one compatibility release; reusing the id; stored
membership for the Views menu; evaluating every group first, before any "is targeted" index;
partner-wide automations first and fleet dispatch after; keeping the org-owned refusal (OD6 (a)).

**Disagreed, resolved Codex's way:** (1) merging a filter into an existing group with the same rule:
that group may carry a site, pins or targets, and the default-view id is lost, so it is always a new
group now; (2) freshness: the WebSocket path also writes status, an hourly sweep misses short windows,
and more computed fields are time-relative, so now every status writer, a 15-minute lag and the full
field list; (3) the production query took maxima from different orgs and skipped partner groups, so it
is now one row per org; (4) flows resolve groups through separate code, so they moved to a follow-up.

**Added from Codex:** atomic consumption of the source row; quarantine on an id conflict; the
rolling-deploy window; parse before `validateFilter`; the SQL overlap before any sweep widens; queue lag
and a real list request as measures; explicit ownership checks on worker paths; caps, frozen ids and
per-org audit for fleet dispatch; the user-visible changes in §4.5 and Decision 10; the Alerts list
picker; the stored-flow inventory; two catalog tests.

**Changed differently:** Codex asked that shim edits and deletes reach only converted groups, which
needs a provenance marker; the spec makes `PATCH` and `DELETE` on `/filters` answer 410 instead.

**Not resolved:** none.

**Added after the Codex run:** Decision 11 and option 5(c) came from orchestrator review and were
not reviewed by Codex.
