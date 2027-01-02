---
tracking_issue: LanternOps/breeze#14674
issue: LanternOps/breeze#13138
---

# Scope a Report to a Device Group: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Steps use checkbox
> (`- [ ]`) syntax.

**Goal:** A report definition (one organization, or a series over many) takes `filters.groupIds`. The
report covers the stored members of those groups that its execution authority may see, and its output
names each group and when its members were last evaluated.

**Architecture:** No table, column or migration. `groupIds` is a new key inside the existing
`reports.config` jsonb. One API service resolves and checks the groups (save, on-demand run, scheduled
run, series write). Members are read with the Devices list's own condition. The web builder gets the
shared target picker in groups mode.

**Tech stack:** Hono/TypeScript API, Drizzle under forced RLS, Zod (`reportConfigSchemas.ts`), the
shared PDF renderer (`packages/shared/src/reportPdf`), Astro + React islands, Vitest.

**Spec:** this plan implements issue #13138. It is the follow-up named in
`docs/superpowers/specs/devices/2026-12-04-device-groups-absorb-saved-filters-spec.md` §4.7 ("Smallest
change: `groupIds` in report filters, resolved through memberships in `reportGenerationService.ts`"),
decision 9 (a). Owner rulings on the issue, 2026-12-19, are recorded below.

**Written against:** `origin/main` at `2241efe676` (2026-12-19). Every `path:line` was re-read by the
plan author at that revision (**verified**) unless marked **inferred** or **not checked**. Re-check
lines before editing; they drift. API paths are relative to `apps/api/src/`.

## Current behaviour (verified)

- Legacy report filters accept only `siteIds, deviceIds, osTypes, status, severity`
  (`services/reportConfigSchemas.ts:44-50`). Three generators read device selectors:
  `device_inventory` (`deviceIds`, `siteIds`, `osTypes`, `services/reportGenerationService.ts:442-457`),
  `software_inventory` (`deviceIds`, :552-555) and `compliance` (`siteIds`, :637-640).
- The builder's "Device filter" tab (`apps/web/src/components/reports/ReportBuilder.tsx:2236-2350`) only
  narrows the on-screen preview by hostname (:1197-1228). `deviceFilter` is not in the form values
  (:1513-1536) nor in the saved config (:1690-1707), so it is never saved.
- The compliance builder offers "Coverage scope: By device group" (`ReportBuilder.tsx:469-478`), stored
  under `config.dataSource.scope`. No API code reads `by_group`, `by_site` or any `dataSource` option
  (grep of `apps/api/src` and `packages/shared/src`).
- A series refuses `groupIds` and `deviceGroupIds` as organization-specific
  (`services/reportSeries/validation.ts:40-45`, :57-82), called from `routes/reports/series.ts:134, :206`,
  `services/reportSeries/combinePlan.ts:133` and `services/reportSeries/combine.ts:326`. The web mirror
  strips the same keys (`apps/web/src/components/reports/series/seriesConfig.ts:57-72`).
- `reports` already has `org_id` and `partner_id` (`db/schema/reports.ts:154-155`) and `config` is jsonb,
  classified `excludedOpen` in `CORE_TENANT_EXPORT_POLICY` (`services/tenantExportPolicyRegistry.ts:937`).
- **The Devices list's member reader** is `groupScopeCondition(groupIds)`
  (`services/deviceListQuery/groups.ts:74-81`): an `EXISTS` on `device_group_memberships`, OR across
  ids, ANDed with every other list condition (`services/deviceListQuery/run.ts:126-133`). Its read check
  is `assertReadableGroups` (`groups.ts:57-71`): `canListGroupMembers` (`services/deviceGroupReadAccess.ts:44-54`)
  plus `groupSiteAllowed` (`services/groupSiteAccess.ts:12-18`, an org-wide group fails closed for a
  site-restricted caller). The reviewed-group spec keeps lists and reports on stored members
  (`docs/superpowers/specs/devices/2026-12-06-reviewed-group-membership-and-multiple-triggers-spec.md:279`);
  the admitted-only reader `services/executionGroupMembers.ts` is for execution paths and is not used.
- Freshness: `groupEvaluationState` (`services/deviceGroupEvaluationState.ts:34-44`) answers
  `{ state, evaluatedAt, failedOrgs, failedAt }`.
- **Scheduled runs:** the worker re-resolves the stamped `report.executionScopeUserId` live with
  `export` (`jobs/reportScheduleWorker.ts:893-913`), intersects it with the stored scope (:948-962), runs
  `assertReportExecutionPreflight` and on refusal records a failed run with a reason code before any
  generation (`deny`, :786-813; `scope_config_outside_authority`, :975-992). Today a stored id is never
  checked for existence: a deleted device id matches no rows silently (`inArray`, :443-444 of the
  generation service); a site outside a restricted principal's live scope is refused
  (`assertRequestedScopeWithinAuthority`, `reportGenerationService.ts:241-259`); a site cannot be deleted
  while any device points at it (`routes/orgs.ts:3836-3890`, #7471). Group deletion is blocked only by
  contracts and quotes (`routes/groups.ts:995-1012`).

## Design decisions

1. **Rulings (owner, 2026-12-19).** (R1) A partner-wide group may be used in a series; its members are
   resolved inside each organization the series reports on; organization groups stay refused in a
   series. (R2) For a reviewed group a report covers the same members the Devices list shows
   (`groupScopeCondition`), and the output names the group and its evaluation time.
2. **Group and other filters combine as AND; several groups as OR.** The device-groups spec settles it:
   choosing a group on the Devices list adds `groupId` as one more condition beside the others (spec
   §4.3), and the list query ANDs `groupScopeCondition` with scope and filter (`run.ts:128-133`). Every
   existing report filter key already ANDs. A site filter plus a group is "this group's members at this
   site". Not an owner question.
3. **Which groups a report may name:** a group of the report's organization, or a partner-wide group
   of that organization's partner. Members are always limited to the report's organization by
   `managedDeviceConditions(orgId)` (`services/managedDeviceScope.ts:16-22`); memberships carry the
   device's organization, so a partner-wide group yields only that organization's members.
4. **Access at save and on-demand run** (request path, caller's RLS): the resolver below, plus the
   Devices list's own checks `canListGroupMembers` and `groupSiteAllowed` for the caller.
5. **Access at scheduled run** (system scope, no request auth): the stamped execution user's live
   authority, as for every scheduled report (`reportScheduleWorker.ts:893-962`). The resolver checks
   ownership explicitly (decision 3, because system scope bypasses RLS) and, for a restricted effective
   scope, that each group has a `site_id` inside it (the `groupSiteAllowed` rule). The execution user
   losing org access keeps today's `scope_*` denials. A deleted, foreign or out-of-scope group is the new
   denial `scope_group_unavailable`: a failed run row with that reason, no generation, never a report on
   other devices. Groups follow the site rule (refuse with a reason), not the device rule (silent), as
   the issue's acceptance requires. One message for "deleted" and "not readable", so a refusal discloses
   nothing.
6. **Report types:** `device_inventory`, `software_inventory`, `compliance`, the three generators that
   already read device selectors. Any other type refuses a non-empty `filters.groupIds` with 400 naming
   the key, rather than store and ignore it (the precedent of `refusedBusinessSelector`,
   `reportConfigSchemas.ts:194-216`). Extending to more types is Owner question 1. Partner-owned reports
   refuse it with the other selectors (`reportGenerationService.ts:265`).
7. **`device_inventory` drops hand-entered assets** when `groupIds` is set, as it does for `deviceIds`
   (`reportGenerationService.ts:471-473`) and as the Devices list does (`deviceListQuery/classes.ts:195`).
8. **Output:** `ReportResult.deviceGroups: ReportDeviceGroupRef[]` on the stored run. The PDF prints one
   line per group under the title ("Device group: Kiosks. Members evaluated 19 Dec 2026, 10:04"; a static
   group says "Static group"; a pending one says "Evaluation pending"); the email body and the in-app
   preview say the same. CSV rows are unchanged (Owner question 2).
9. **The dead "By device group" option is removed**, with the whole decorative "Coverage scope" select
   (`ReportBuilder.tsx:469-478`); the real control replaces it. **The preview-only "Device filter" tab is
   removed** and the group picker takes its place: a filter worth keeping is saved as a device group
   (`docs/agents/ui-coherence.md` rule 6), and the picker can create one (`DeviceTargetSelector.tsx:526-547`).
10. **Picker:** `DeviceTargetSelector` (`apps/web/src/components/filters/DeviceTargetSelector.tsx`), the
    shared target picker of sweeps, deployments, automations and flows, with `modes={['all','groups']}`,
    `executionTarget={false}` (a report runs nothing, so no execution verdict), `orgId` set to the
    report's organization, and `groupOwnerScope="partner"` in series mode.
11. **Cap:** at most 100 group ids, the script-run target cap (`packages/shared/src/validators/filters.ts:321`).

## Global constraints

- No migration, no table, no column, no RLS change, no cascade or export registration (decision list
  above; `reports.config` is already `excludedOpen`). A wave that finds it needs one stops.
- Request path stays under `withDbAccessContext`; the resolver adds one batched read and never runs
  beside a sibling `withDbTransaction` in a `Promise.all`.
- Error and denial codes: `report_group_unavailable` (HTTP 400 on save, 409 on generate) and the run
  reason `scope_group_unavailable`. User text: "A device group this report uses is no longer available
  to you. Choose another group or remove it."
- Web: mutations through `runAction`; new `en` keys in all 8 locales (`de-DE en es-419 fr-CA fr-FR it-IT
  pt-BR tr-TR`); dates through `lib/dateTimeFormat.ts`; every new control has a `data-testid`; the PR
  carries the `ui-coherence.md` §6 statement. Copy: "Device group", "Organization".
- Public repository wording: no names of customers or hosts in code, tests or PR bodies.
- After the last commit of W1, run the whole API unit suite (`cd apps/api && npx vitest run`).

## Review Focus

1. **A site-restricted user picks an org-wide group, or a group at a site they lost.** Save refuses
   (400); a scheduled run is `scope_group_unavailable`; never all members. (W1 Tasks 2, 4)
2. **A partner-wide group in a one-organization report and in a series of three organizations.** Each
   child shows only its own organization's members. (W1 Tasks 3, 5)
3. **A group deleted after the report was scheduled.** The next run is a failed run with the reason, no
   rows, no email. (W1 Task 4)
4. **A group of organization B named on a report of organization A by a multi-org partner user.** 400 at
   save; refused at run if written by other means. (W1 Task 2)
5. **`groupIds` plus `siteIds`/`deviceIds`/`osTypes`.** Intersection, not union. (W1 Task 3)

---

## Waves

| Wave | Scope | Area | Model | Depends on (merged) | Migration |
|---|---|---|---|---|---|
| W1 | Config key, resolver, generators, save/run/worker checks, series rule, output naming (PDF line, email) | API + `packages/shared` | Opus | #13117 W1 (group evaluation state, shipped) | no |
| W2 | Builder picker, series picker, removals, preview line, locales, docs | web + docs | Sonnet | W1 (may start against the W1 contract with mocked `fetchWithAuth`; merges after W1) | no |

W1 is one API wave of six tasks (under the ~8-task split threshold). W2 is file-disjoint from W1.

### W1: API

**File ownership:** `services/reportConfigSchemas.ts`, `services/reportRegistry.ts`,
`services/reportDeviceGroups.ts` (new), `services/reportErrors.ts`, `services/reportGenerationService.ts`,
`routes/reports/core.ts`, `routes/reports/runs.ts`, `routes/reports/generate.ts`,
`jobs/reportScheduleWorker.ts`, `services/reportSeries/validation.ts`,
`services/reportSeries/partnerGroups.ts` (new), `routes/reports/series.ts`,
`services/reportSeries/combinePlan.ts`, `services/reportSeries/combine.ts`, `services/reportDelivery.ts`,
`packages/shared/src/reportPdf/reportPdf.ts`, their sibling tests, and
`src/__tests__/integration/reportDeviceGroupScope.integration.test.ts` (new).

**Interfaces produced (W2 builds against these):**

```ts
// services/reportDeviceGroups.ts
export interface ReportDeviceGroupRef {
  id: string; name: string; owner: 'organization' | 'partner';
  evaluationState: 'pending' | 'partial' | 'current'; evaluatedAt: string | null; static: boolean;
}
export function reportGroupIds(config: Record<string, unknown>): string[]; // lower-cased, distinct
export async function resolveReportDeviceGroups(
  orgId: string, groupIds: readonly string[], scope: SiteScopeV1, // unrestricted | restricted
): Promise<ReportDeviceGroupRef[]>; // throws ReportDeviceGroupUnavailableError
export async function assertReportGroupsReadableByCaller(
  orgId: string, groupIds: readonly string[], auth: GroupReadAuth, permissions: UserPermissions | undefined,
): Promise<void>;
// ReportResult gains: deviceGroups?: ReportDeviceGroupRef[]
// BuildOpts (shared PDF) gains: deviceGroups?: Array<Pick<ReportDeviceGroupRef,'name'|'evaluationState'|'evaluatedAt'|'static'>>
```

**Tasks**

1. **Config key and type gate.** Red first: `reportConfigSchemas.test.ts` "accepts filters.groupIds
   (<=100 guids) on legacy types and refuses 101"; `reportRegistry.test.ts` "only device_inventory,
   software_inventory, compliance declare deviceGroupScope"; `routes/reports/schemas.config.test.ts`
   "a non-empty filters.groupIds on alert_summary is 400 naming filters.groupIds". Add `groupIds` to
   `legacyReportConfigSchema.filters`, a `deviceGroupScope?: true` field on `ReportTypeDef`, and the
   refusal in `configSchemaFor` validation (`routes/reports/schemas.ts:107-132`). Add `'groupIds'` to
   `PARTNER_SCOPE_REFUSED_FILTER_SELECTORS` (`reportGenerationService.ts:265`). **Sonnet.**
2. **Resolver.** Red first: `reportDeviceGroups.test.ts` cases: org group of `orgId` passes; partner
   group of the org's partner passes; group of another org, of another partner, or missing throws;
   restricted scope with an org-wide group throws; restricted scope with a group at an allowed site
   passes; `evaluationState` and `evaluatedAt` come from `groupEvaluationState`. One read of
   `device_groups` by id plus the org's `partner_id`. `assertReportGroupsReadableByCaller` additionally
   applies `canListGroupMembers` and `groupSiteAllowed` per row, the same pair as `assertReadableGroups`.
   Add `ReportDeviceGroupUnavailableError` to `reportErrors.ts`. **Opus.**
3. **Generators and dispatch.** Red first, in `reportGenerationService.deviceIds.test.ts`: "groupIds adds
   groupScopeCondition for device_inventory, software_inventory, compliance"; "groupIds with siteIds
   ANDs both"; "groupIds drops the manual-asset branch"; "result.deviceGroups lists each group". In
   `dispatchReportGeneration` (`reportGenerationService.ts:1020-1067`), after the preflight and before
   `def.generate`, call `resolveReportDeviceGroups(orgId, ids, authority.scope)` when ids are present,
   then pass the checked ids to the generator and set `deviceGroups` on its result. Import
   `groupScopeCondition` from `deviceListQuery/groups.ts`; do not copy it. **Opus.**
4. **Save, on-demand and scheduled checks.** Red first (new files): `routes/reports/core.deviceGroups.test.ts` "create and PUT
   with an unreadable group are 400 report_group_unavailable"; `routes/reports/runs.deviceGroups.test.ts`
   "generate with a deleted group is 409 and writes no run"; `routes/reports/generate.deviceGroups.test.ts`
   "ad-hoc generate with a foreign group is 409"; `jobs/reportScheduleWorker.test.ts` "a deleted group denies
   scope_group_unavailable before generation" and "a restricted principal whose group site left the
   scope is denied". Call `assertReportGroupsReadableByCaller` in `core.ts` create (org arm, after the
   authority at :697-713) and PUT; `resolveReportDeviceGroups` before the run insert in `runs.ts`
   (after :200) and in the worker after the preflight (:975-992), using `deny('scope_group_unavailable')`.
   **Opus.**
5. **Series: partner-wide groups only (R1).** Red first: `reportSeries/validation.test.ts` "filters.groupIds
   passes when every id is in partnerGroupIds, else series_config_org_specific"; `routes/reports/series.test.ts`
   "create with an org group is 400; with a partner group of the caller's partner is 201";
   `combinePlan.test.ts` "rows sharing a partner group combine; an org group stays config_org_specific".
   Change the signature to `assertSeriesConfigOrgAgnostic(config, opts?: { partnerGroupIds?: ReadonlySet<string> })`;
   `filters.groupIds` (and `legacyFilters.groupIds`) pass only when every id is in the set; `deviceGroupIds`
   and top-level `groupIds` stay refused. New `readSeriesPartnerGroupIds(ids, partnerId, tx): Promise<Set<string>>`
   in `reportSeries/partnerGroups.ts`; series create/PATCH and both combine paths pass its result. Each
   child is an org-owned report, so Tasks 3 and 4 resolve the group inside each child's organization.
   **Opus.**
6. **Output naming.** Red first: `packages/shared/src/reportPdf/reportPdf.consistency.test.ts` "prints one
   'Device group:' line per group with its evaluation time in the report's locale"; 
   `services/reportDelivery.deviceGroups.test.ts` (new) "email body names the groups". Add `BuildOpts.deviceGroups`
   and pass `result.deviceGroups` from `reportDelivery.ts` (:152-166). **Sonnet** (PDF line and email
   copy), Opus reviewer.

**Parallel groups:** G1 = Tasks 1, 2 (disjoint files). G2 = Tasks 3, 5, 6 (3 owns the generation
service, 5 the series files, 6 the shared PDF and delivery). G3 = Task 4 (touches routes and worker
that need 2 and 3). Concurrent subagents never commit; one commit per group.

**Test commands:**

```bash
cd apps/api && npx vitest run src/services/reportConfigSchemas.test.ts src/services/reportRegistry.test.ts \
  src/routes/reports/schemas.config.test.ts src/services/reportDeviceGroups.test.ts \
  src/services/reportGenerationService.deviceIds.test.ts src/routes/reports/core.deviceGroups.test.ts \
  src/routes/reports/runs.deviceGroups.test.ts src/routes/reports/generate.deviceGroups.test.ts \
  src/services/reportDelivery.deviceGroups.test.ts src/jobs/reportScheduleWorker.test.ts \
  src/services/reportSeries/validation.test.ts src/services/reportSeries/combinePlan.test.ts \
  src/routes/reports/series.test.ts
cd packages/shared && npx vitest run src/reportPdf/reportPdf.consistency.test.ts
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/reportDeviceGroupScope.integration.test.ts
pnpm test-stack down
cd apps/api && npx vitest run   # whole unit suite, last
```

The integration file covers the issue's acceptance on real Postgres under `breeze_app`: an org group;
a partner-wide group read from one organization (only that organization's members); a site-restricted
caller (group at an allowed site, members clamped to allowed sites; org-wide group refused); a
deleted group denying the scheduled run; a series of two organizations over one partner group. List the
file names explicitly (vitest path filters are substring matches, `docs/agents/testing.md`).

**Not verified / needs a lab or stack:** a real scheduled delivery with the PDF line rendered (stack with
email capture); the integration file runs only under Integration Tests in CI, never Test API.

### W2: Web

**File ownership:** `apps/web/src/components/reports/ReportBuilder.tsx`,
`apps/web/src/components/reports/ReportDeviceScopeField.tsx` (new),
`apps/web/src/components/reports/series/seriesConfig.ts`, `apps/web/src/components/reports/ReportPreview.tsx`,
their tests, `apps/web/src/locales/*/reports.json` (8), `apps/docs/src/content/docs/features/reports.mdx`.

**Tasks**

1. **`ReportDeviceScopeField`.** Red first: `ReportDeviceScopeField.test.tsx` "renders DeviceTargetSelector
   with modes all and groups, no execution notice, orgId passed"; "series mode lists partner groups
   only"; "choosing groups emits groupIds; All devices emits []". Props
   `{ orgId: string | null; series: boolean; value: string[]; onChange(ids: string[]): void; reportType: string }`;
   renders nothing for a type without group scope (the three types of W1 decision 6, mirrored as a
   constant with a parity comment). **Sonnet.**
2. **Builder wiring and removals.** Red first, in `ReportBuilder.test.tsx`: "saved config carries
   filters.groupIds merged with existing filters"; "live preview request carries filters.groupIds"
   (`ReportBuilder.tsx:1089-1148`); "no Coverage scope select"; "no Device filter tab"; editing a report
   restores the picked groups (`ReportEditPage.tsx:376` already passes `config.filters`; confirm,
   **not checked**). Replace the tab (:2224-2350) with the field, delete the `scope` option
   (:469-478), the `deviceFilter` state and the hostname narrowing (:931-938, :1197-1228). The old
   `seriesMode` disable on the tab goes with it. **Sonnet**, Opus reviewer.
3. **Series config.** Red first: `seriesConfig.test.ts` "stripSeriesConfig keeps filters.groupIds that are
   listed partner groups and drops the rest". Signature
   `stripSeriesConfig(config, opts?: { partnerGroupIds?: ReadonlySet<string> })`; `configNamesOrgEntities`
   follows the same rule. **Sonnet.**
4. **Preview line, locales, docs.** Red first: `ReportPreview.deviceGroups.test.tsx` (new) "shows 'Device group: <name>'
   and the evaluated time from data.deviceGroups through formatDateTime". Keys under
   `reports.reportBuilder.deviceScope.*` and `reports.preview.deviceGroup*` in all 8 locales; delete the
   removed tab's keys in all 8. Docs: one section in `features/reports.mdx` (what a group scope covers,
   AND with other filters, partner-wide groups in a series, what a deleted group does). **Sonnet.**

**Parallel groups:** G1 = Tasks 1, 3, 4 (disjoint). G2 = Task 2 (uses Task 1's field).

**Test commands:**

```bash
cd apps/web && npx vitest run src/components/reports/ReportDeviceScopeField.test.tsx \
  src/components/reports/ReportBuilder.test.tsx src/components/reports/ReportBuilder.series.test.tsx \
  src/components/reports/series/seriesConfig.test.ts src/components/reports/ReportPreview.deviceGroups.test.tsx \
  src/components/reports/ReportEditPage.builderState.test.tsx src/lib/__tests__/no-silent-mutations.test.ts
```

No guard baseline shrinks: the removed tab has no hand-written overlay, tab strip or formatter in a
baseline (`ReportBuilder.tsx` appears only in `no-silent-mutations.test.ts:475`, which this wave does
not affect; verified).

**Not verified / needs a browser:** the picker inside the builder at narrow widths; group creation from
the picker returning to the builder with the group chosen; the series picker listing partner groups.

## Final acceptance walk (stack, browser)

1. Org user: build a Device inventory report scoped to a dynamic group; the preview and the saved run
   show only its members; the PDF names the group and its evaluated time.
2. Same with a site filter added: intersection.
3. Partner user, full access: a series over two organizations with a partner-wide group; each child
   shows its own organization's members; an organization group cannot be picked in series mode.
4. Site-restricted user: org-wide groups are not offered; a site-bound group works.
5. Delete the group; trigger the schedule; the run history shows a failed run with the reason, and no
   email is sent.
6. Compliance builder has no "Coverage scope" select; the builder has no "Device filter" tab.

## Owner questions

**Rulings at plan approval (owner, 2026-12-20).** The plan is approved with its defaults: (1) the first release covers Device inventory, Software inventory and Compliance reports; (2) a CSV export does not name the group, the email, the PDF and the preview do; (3) deleting a group gives no warning and the next run fails with the reason, and a delete warning that counts the reports using the group is a follow-up issue.


1. **Which report types take a device group in the first release?**
   - (a) The three that already read device selectors: Device inventory, Software inventory, Compliance.
     Smallest change, matches the spec's "smallest change".
   - (b) (a) plus Alert summary (alerts on member devices). One more generator; topology alerts with no
     device need a rule.
   - (c) (b) plus the per-type reports that select by `sites` (hardware lifecycle, backup status, the
     security reviews). Each has its own scope code; several waves.
   - **Recommend (a)**, then add types as asked: each other type has its own site logic to extend.
2. **How does a CSV export name the group?**
   - (a) It does not; the email body, the PDF and the in-app preview name it. CSV stays machine-readable.
   - (b) A "Device group" column on each row. Readable in a spreadsheet, but a device in two chosen groups
     needs a joined value.
   - (c) Comment lines before the header. Breaks some importers.
   - **Recommend (a)**: no importer breaks, and the scheduled email that carries the CSV names the group.
3. **Should deleting a group warn when reports use it?**
   - (a) No warning; the next run fails with the reason (the issue's acceptance).
   - (b) The delete confirmation counts the reports using it, then deletes.
   - (c) Block the delete, as contracts and quotes do (`routes/groups.ts:995-1012`).
   - **Recommend (a) now and (b) as a follow-up issue**: (c) makes a report a reason a technician cannot
     clean up groups, and (b) needs a jsonb search across `reports.config` per delete.
