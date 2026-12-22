---
tracking_issue: LanternOps/breeze#14666
spec: docs/superpowers/specs/devices/2026-12-19-policy-assignment-by-dynamic-group-spec.md
issue: LanternOps/breeze#8957
---

# Assign Configuration Policies by Dynamic Device Group: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** In a configuration policy's **Applies to** editor, a user can build a dynamic device group in
place and assign it, sees why a group assignment outranks site and organization assignments, and sees
on every row how many devices it reaches as a link to exactly that set in the Devices list; device
group rules gain "site is not" operators.

**Architecture:** No table, column, migration or API route. The API gains `siteId` `notEquals` /
`notIn` in the filter catalog and refuses an empty site exclusion. The web reuses
`DeviceGroupFormDialog` from the picker, and counts each assignment row through the Devices list's own
compiled query (`POST /devices/query/counts`), so a count and the list its link opens cannot disagree.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod in `packages/shared`,
Astro + React islands, Vitest (API unit and integration, web jsdom).

**Spec:** `docs/superpowers/specs/devices/2026-12-19-policy-assignment-by-dynamic-group-spec.md`
(approved; owner rulings in §8, 2026-12-19). § numbers below refer to it.

**Written against:** `origin/main` at `0f2244aa67` (2026-12-19). Re-check every `path:line` before
editing; lines drift.

**Evidence labels.** **verified**: the plan author read the code at that revision. **not checked**: an
assumption the wave confirms in its first task before relying on it.

**Read before any wave:** `CLAUDE.md`, `docs/agents/testing.md`, `docs/agents/tenancy-rls.md` (the
`withDbTransaction` traps), `.claude/skills/configuration-policy/SKILL.md` (user skill), and for web
waves `docs/agents/ui-coherence.md` (rules 5, 6, 9, 14; section 6) and `apps/web/DESIGN.md`.

## Global Constraints

- **No tenancy change** (spec §6). No new table or column, no migration, no RLS policy, no cascade,
  merge or export registration. `config_assignments_unique` stays
  (`apps/api/src/db/schema/configurationPolicies.ts:226`, verified). If a wave finds it needs a table or
  column, it STOPS that part and raises an owner question stating the partner-wide-first shape
  (`org_id` XOR `partner_id`, `docs/agents/tenancy-rls.md:94-106`).
- **No new API route** (Decision 5). Counts use the existing `POST /devices/query/counts`
  (`apps/api/src/routes/devices/queryCounts.ts`, verified).
- **Ranking unchanged:** `LEVEL_PRIORITY` device 5, device_group 4, site 3, organization 2, partner 1
  (`apps/api/src/services/configurationPolicy.ts:260-266`, verified). No wave edits it.
- **Stored assignments resolve as before.** Role and OS on group rows stay in the schema, the API, the
  resolvers and the AI tool arguments (spec §7). Only the editor changes.
- **Web:** reads use `fetchWithAuth`; mutations (only the group create, inside the existing dialog) go
  through `runAction`; overlays are the shared `Dialog`; transient state in the hash; counts through
  `lib/i18n/format.ts` plurals; every new interactive element carries a `data-testid`.
- **A `.tsx` that calls `/devices/query` and draws rows in a `.map()` of `<table>`, `<tbody>` or
  `<DataCard>` trips `no-new-device-tables.test.ts` (`apps/web/src/lib/__tests__/no-new-device-tables.test.ts:21-23`,
  verified).** Put every `/devices/query/counts` call in a `.ts` hook. The panel's rows are `<li>`.
- **Locales:** every new `en` key goes in all 8 locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR
  tr-TR`), checked by `apps/web/src/lib/i18n/localeParity.test.ts` and `translationCoverage.test.ts`.
  Plurals use `_one` / `_other`, as `configurationPolicies.reachCount.devices_*` does
  (`apps/web/src/locales/en/policies.json:1623-1628`, verified). W2 inserts only inside
  `configurationPolicies.targetPicker`; W3 only inside `configurationPolicies.appliesToPanel`; W4 only
  inside `filters.value` in `common.json`. Distinct objects keep the parallel PRs' hunks apart.
- **Copy:** "Device group", "Configuration policy", "Organization", "Admitted", "Proposal"
  (`ui-coherence.md` §2). Counts say "devices you can see".
- **Guard baselines:** no file this feature touches is in a guard baseline (verified by grep of
  `apps/web/src/lib/__tests__/baselines/` for `appliesTo`, `DeviceGroupFormDialog`,
  `GroupExecutionNotice`, `useDeviceListReview`). Nothing shrinks; nothing may be added.
- **Public repository:** no hosts, customer names or security-finding language in code, commits or PR
  bodies. No em dashes in copy.
- **PR statement:** every web PR carries the `ui-coherence.md` §6 statement (page type: editor panel;
  shared parts used; count of hand-written tables, overlays, tab strips, search boxes and formatters
  added, which is zero).
- **Before push:** `pnpm pre-pr` (never wrapped in `scripts/dev/heavy`), then
  `/pr-review-toolkit:review-pr` on the local diff. After the last commit of W1, run the whole API unit
  suite (`cd apps/api && npx vitest run`).

## Review Focus

1. **A site-restricted user opening a policy.** They see only rows they may name (their sites, groups
   bound to one of their sites, devices); organization and partner rows are hidden and counted in the
   "hidden rows" note (`configPolicyLegibleAssignments.ts:44-54`, `configurationPolicy.ts:4008-4068`,
   `AppliesToPanel.tsx:359-364`, verified). Their counts are narrowed to their sites by the list scope
   (`apps/api/src/services/deviceListQuery/scope.ts:74-86`, verified); a refused count (403/404) reads
   "Count unavailable", never 0. (W1 Task 2 on real Postgres; W3 Task 3)
2. **`siteId notIn []`.** Compiles to TRUE (`filterEngine.ts:1003-1009`, verified): a group that
   would match every device of its owner, and every execution feature with it. Refused with 400 on every
   save path and in the device list. (W1 Task 1)
3. **A count batch containing one unreadable target.** `/devices/query/counts` answers 404 for the whole
   request when any named group is unreadable (`deviceListQuery/groups.ts:56-72`, verified). Only that
   row reads "Count unavailable"; the others still count. (W3 Task 3)
4. **A partner-wide policy viewed with the org switcher on one organization.** A partner row and a
   partner-wide group row count in the switcher's context, and say which organization; the link opens
   the same context. An org, site or org-group row pins its own organization in both. (W3 Tasks 2-3)
5. **A reviewed group whose admitted devices left the rule.** `removal_proposed` devices still run
   (`packages/shared/src/types/deviceGroupExecution.ts:76-86`, verified); they get their own linked
   count, and an org-scope caller who cannot read a partner-wide group's review list
   (`groupAdmissionAccess.ts:31-39`, verified) gets no admitted number. (W3 Task 3)

---

## Waves

Every wave is one PR based on `main` and targeting `main` (never stacked). "Merges after" is a merge
order gate, not a base branch.

| Wave | Scope | Area | Model | Depends on (merged) | Migration |
|---|---|---|---|---|---|
| W1 | `siteId` `notEquals` / `notIn`; empty site exclusion refused (§5.5) | API | Opus | none | no |
| W2 | Picker: create a group in place; ranking line (§5.1, §5.3) | web | Opus | none | no |
| W3 | Per-row count and link, admitted counts; role and OS on group rows (§5.2, §5.4) | web | Opus | none | no |
| W4 | `siteId` operators in the web catalog; site names in the org group dialog (§5.5) | web | Sonnet | merges after W1 | no |
| W5 | Docs: configuration policies and device groups | docs | Sonnet | W2, W3, W4 | no |

Branches: `feature/8957-policy-group-assignment/wave-<sub-issue#>` (or `fix/8957-<slug>` if the
orchestrator tracks this as one issue). PR body ends `Closes #<sub-issue#>` for a wave sub-issue, and
never `Closes #8957`.

## Sequencing and gates

1. W1, W2, W3 and W4 start at once: their files are disjoint (file ownership per wave below).
2. **W4 merges only after W1.** Offering `notIn` on the web before the API accepts it answers 400.
   `filterFields.apiParity.test.ts` compares keys and types only, not operators
   (`apps/web/src/components/filters/filterFields.apiParity.test.ts:25-32`, verified), so neither PR
   goes red because of the other.
3. W2 and W3 both edit `apps/web/src/locales/*/policies.json`, in different objects (Global
   Constraints). Whichever merges second rebases; a conflict there is a JSON neighbour, not a semantic
   one.
4. W5 starts after W2, W3 and W4 merge.
5. **#8957 closes when W2 and W3 ship in a release** (Decision 6). It is community-filed: no wave and no
   PR closes it. The orchestrator closes it after the release, with the comment.

## Migration slots

None. No wave writes a migration. If one turns out to be needed, the wave stops (Global Constraints).
For reference, the newest committed migration at `0f2244aa67` is
`2027-02-23-100300-patch-version-holds.sql` (`ls apps/api/migrations | tail`); a later slot would have to
sort after the newest on `main` at that time.

## CI map

| Job | Catches in this feature |
|---|---|
| Test API | `filterEngine.test.ts`, `deviceListQuery/filter.test.ts`, `classes.test.ts`, `groups_get_create.test.ts`; full-suite registry contracts |
| Integration Tests | W1's `siteExclusionFilter.integration.test.ts`. `.github/scripts/integration-suites.txt` names no suite for `filterEngine.ts` (verified), so the whole matrix runs. Never fails in Test API. |
| Test Web | component and hook tests; `localeParity.test.ts`; `translationCoverage.test.ts`; `no-new-device-tables.test.ts`; `no-silent-mutations.test.ts`; `filterFields.apiParity.test.ts` |
| Docs build | W5 |

Every PR here targets `main`, so CI runs on it. A sibling-based PR would get no CI; do not stack.

---

## W1: `siteId` exclusion (API)

**Goal:** a dynamic group rule, and a Devices list filter, can say "site is not X" or "site is not one of
X, Y"; an empty exclusion is refused.

**Files (owned):** modify `apps/api/src/services/filterFieldCatalog.ts:124`,
`apps/api/src/services/filterEngine.ts` (`validateFilter`, `:1602-1618`),
`apps/api/src/services/filterEngine.test.ts`, `apps/api/src/services/deviceListQuery/filter.test.ts`,
`apps/api/src/services/deviceListQuery/classes.test.ts`, `apps/api/src/routes/groups_get_create.test.ts`;
create `apps/api/src/__tests__/integration/siteExclusionFilter.integration.test.ts`.

Facts (verified): `site_id` is NOT NULL on `devices` (`db/schema/devices.ts:19`), `manual_assets`
(`manualAssets.ts:31`) and `discovered_assets` (`discovery.ts:105`); `siteId` is in
`SERVER_CONTROLLED_FILTER_FIELDS` (`filterEngine.ts:115-119`), so the execution tier does not change and
no task edits that set or `EXECUTION_REFUSED_AGENT_FIELDS`. The generic `applyOperator` handles both
operators (`filterEngine.ts:965-1012`). The device list runs `checkRequestCondition`, which runs
`validateFilter` (`deviceListQuery/filter.ts:54-58`, `requestRule.ts:143-172`), so one check covers
every save path and the list. A partner-wide group rule may use `siteId` (only `groupId` and `orgId`
are refused: `groupFilterRefs.ts:148-164`); unchanged.

### Task 1: Catalog and the empty-exclusion refusal

**Interfaces:** Produces `FILTER_FIELDS` entry `siteId` with operators
`['equals', 'notEquals', 'in', 'notIn']`, and the `validateFilter` error string
`Choose at least one site to exclude` (W4 shows it as the server's message).

- [ ] Red, `filterEngine.test.ts`: replace the assertion at `:575`
  (`siteId notEquals ... toBe(false)`) and rename the test at `:572` to
  `validateFilter accepts notEquals/notIn on groupId and siteId among hierarchy fields`, asserting
  `validateFilter({ field: 'siteId', operator: 'notEquals', value: G1 }).valid === true` and the same for
  `notIn` with `[G1]`; keep `orgId notEquals` invalid.
- [ ] Red, same file: `validateFilter refuses siteId notIn with an empty list` (`valid` false, errors
  contain `Choose at least one site to exclude`); `siteId notIn [] nested in an OR group is refused too`;
  `siteId in [] is still accepted` (it matches nothing, which is not dangerous).
- [ ] Red, same file: `siteId notEquals compiles to site_id <> the id` and `siteId notIn compiles to
  NOT IN with one bound parameter per id` (render the SQL as the existing `render` helper does).
- [ ] Red, `deviceListQuery/filter.test.ts`: `accepts siteId notIn`; `answers INVALID_LIST_QUERY at the
  condition path for siteId notIn []`.
- [ ] Red, `classes.test.ts`: `network and manual asset branches compile siteId notEquals and notIn`.
- [ ] Red, `routes/groups_get_create.test.ts`: `creates a dynamic group whose rule is siteId notIn [A]`
  (201); `answers 400 naming the empty site exclusion` for `siteId notIn []`.
- [ ] Run: `cd apps/api && npx vitest run src/services/filterEngine.test.ts src/services/deviceListQuery/filter.test.ts src/services/deviceListQuery/classes.test.ts src/routes/groups_get_create.test.ts`.
  Expected: the new cases FAIL.
- [ ] Implement: operators on the `siteId` catalog entry; in `validateFilter`'s extra check, return
  `Choose at least one site to exclude` for `field === 'siteId' && operator === 'notIn'` with an array
  value of length 0.
- [ ] Run the same command. Expected: PASS. Commit
  `feat(api): device group rules can exclude sites (#8957)`.

### Task 2: Real Postgres

- [ ] Red, `siteExclusionFilter.integration.test.ts`, modelled on
  `apps/api/src/__tests__/integration/tagsContainsFilter.integration.test.ts`. One organization, sites
  A, B, C, two devices each; under `breeze_app`:
  `the device list with siteId notIn [A] returns the four B and C devices and total 4`;
  `a dynamic org group with siteId notEquals A evaluates to the B and C devices`;
  `a caller restricted to sites A and B counts only the two B devices for siteId notIn [A]` (through
  `POST /devices/query/counts`, the route W3 uses);
  `a save with siteId notIn [] is 400 and writes no group row`.
- [ ] Run: `pnpm test-stack up`, then
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/siteExclusionFilter.integration.test.ts`,
  then `pnpm test-stack down`. Expected: PASS after Task 1.
- [ ] Run the whole API unit suite: `cd apps/api && npx vitest run`. Commit.

### Execution split and parallelism (W1)

- Two tasks, in order (Task 2 needs Task 1). No parallel group.
- **Opus:** both. The empty-exclusion refusal is what keeps a group from matching every device and
  arming execution features on it. **Sonnet:** none.

### Not verified / needs a browser or lab (W1)

- A partner-wide group with a `siteId` exclusion: allowed by the code, not exercised.

---

## W2: Create a group from the picker; ranking line (web)

**Goal:** on the Device group level, the picker offers **New partner-wide group** or **New group in
<organization>**, opens `DeviceGroupFormDialog` in dynamic mode, and picks the saved group as if chosen
from the list; the level carries the ranking line.

**Files (owned):** create `apps/web/src/components/configurationPolicies/appliesTo/CreateGroupTarget.tsx`
and `CreateGroupTarget.test.tsx`; modify `appliesTo/TargetPicker.tsx`, `TargetPicker.test.tsx`,
`TargetPicker.verdict.test.tsx`; `apps/web/src/locales/*/policies.json` (inside
`configurationPolicies.targetPicker` only). **Does not edit** `DeviceGroupFormDialog.tsx` (W4 owns it)
or `GroupExecutionNotice.tsx` (W3 owns it).

Facts (verified): the dialog takes `partnerOnly: true`, or `organizationOnly` with `ownerOrgId`
(`DeviceGroupFormDialog.tsx:110-131`), and opens dynamic when `initialFilter` is given or the owner is
the partner (`:197-203`). The Device Groups page gate is `devices:write` (route
`apps/api/src/routes/groups.ts:51, 669-685`, with MFA) and, for a partner-wide group,
`canManagePartnerWidePolicies` (`:678-683`), whose web side is `usePartnerGroupCapabilities().canCreatePartnerGroup`
(`apps/web/src/components/devices/partnerGroups.ts:29-36`). The pattern to copy is
`DeviceTargetSelector.tsx:313-345, 525-560`. The picker's chosen organization is `mspOrg`
(`TargetPicker.tsx:107`), never the switcher's. A site-restricted user gets the same 403 the Device
Groups page gives (spec §5.1); the web cannot tell them apart (verified: no `allowedSiteIds` in web code
outside site settings).

### Task 1: `CreateGroupTarget`

**Interfaces:**
- Produces
  `export default function CreateGroupTarget(props: { owner: PickerOwner; chosenOrg: { id: string; name: string } | null; onCreated(group: { id: string; name: string }): void; disabled?: boolean }): JSX.Element | null`
  and `export const NEW_GROUP_RULE: FilterConditionGroup` =
  `{ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] }` (the
  dialog's own empty rule, `DeviceGroupFormDialog.tsx:146-149`, copied so the dialog opens dynamic).
- Consumes `PickerOwner` from `TargetPicker.tsx:22`; `usePermissions().can('devices', 'write')`;
  `usePartnerGroupCapabilities()`.

- [ ] Red, `CreateGroupTarget.test.tsx` (mock `DeviceGroupFormDialog` to capture props):
  `renders nothing without devices:write`;
  `MSP policy with no organization chosen shows New partner-wide group and opens the dialog with partnerOnly`;
  `MSP policy with no organization chosen renders nothing without canCreatePartnerGroup`;
  `MSP policy with an organization chosen opens organizationOnly with ownerOrgId of that organization, not the switcher's`;
  `org policy opens organizationOnly with ownerOrgId of the policy's organization`;
  `passes NEW_GROUP_RULE as initialFilter`;
  `onSaved calls onCreated with the group's id and name and closes the dialog`;
  `onClose closes without calling onCreated`;
  `the button is disabled while disabled` (`data-testid="target-picker-create-group"`);
  `shows the saved-under-Devices-Groups note beside the button`.
- [ ] Run: `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo/CreateGroupTarget.test.tsx`. Expected: FAIL.
- [ ] Implement. Mode: partner-wide when `owner.kind === 'msp' && !chosenOrg`; otherwise org mode with
  `owner.kind === 'org' ? owner.orgId : chosenOrg.id`. Labels from Task 3 keys.
- [ ] Run again. Expected: PASS. Commit.

### Task 2: Wire into `TargetPicker`

- [ ] Red, `TargetPicker.test.tsx`: `the device group level shows the ranking line`
  (`data-testid="target-picker-group-precedence"`) `and the site, organization and device levels do not`;
  `the create button shows on the device group level while choosing an organization and inside one, and on no other level`;
  `a created group is picked: onPick receives level device_group, its id and name`.
- [ ] Red, `TargetPicker.verdict.test.tsx`: `a created group's execution notice shows, read with the policy id`.
- [ ] Run: `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo/TargetPicker.test.tsx src/components/configurationPolicies/appliesTo/TargetPicker.verdict.test.tsx`. Expected: FAIL.
- [ ] Implement: render `CreateGroupTarget` and the ranking line when `level === 'device_group'`;
  `chosenOrg` is `mspOrg` for an MSP owner and null for an org owner (the component reads the org owner's
  organization itself); `onCreated` calls the existing `pick('device_group', { id, name })`
  (`TargetPicker.tsx:197-202`), which adds it to `pickedGroups` so its notice shows.
- [ ] Run again. Expected: PASS. Commit.

### Task 3: Locale keys (Sonnet)

- [ ] Add under `configurationPolicies.targetPicker`, all 8 locales:
  `createPartnerGroup`: "New partner-wide group";
  `createGroupInOrganization`: "New group in {{organization}}";
  `createGroupSavedNote`: "The group is saved under Devices > Groups, even if you do not apply it here.";
  `groupPrecedence`: "A device group assignment outranks site and organization assignments, including
  other policies' assignments, for the features this policy sets. Between two groups, the lower priority
  number wins."
- [ ] Run: `cd apps/web && npx vitest run src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts src/lib/__tests__/no-silent-mutations.test.ts`. Expected: PASS. Commit.

### Execution split and parallelism (W2)

- PARALLEL GROUP A: Task 1 (`CreateGroupTarget.*`) and Task 3 (locales). File-disjoint.
- Then Task 2 (needs Task 1's component).
- **Opus:** Tasks 1, 2 (owner choice and the permission gate). **Sonnet:** Task 3.

### Not verified / needs a browser or lab (W2)

- MFA step-up on the group save from inside the policy drawer (the dialog's `runAction` path; not
  checked inside a drawer).
- The dialog opened over the policy drawer: focus return and Escape closing only the dialog.
- A site-restricted user: the 403 toast appears and the draft is unchanged.

---

## W3: Per-row count and link; role and OS on group rows (web)

**Goal:** every organization, site, device group and partner row in **Applies to** shows "N devices you
can see" as a link to the same set in the Devices list; a reviewed group adds its admitted count (and
proposed-for-removal count) as links to its review list; a new device group row offers no role or OS
editor.

**Files (owned):** create `apps/web/src/components/devices/list/reviewStateQuery.ts` (+ test),
`apps/web/src/components/configurationPolicies/appliesTo/assignmentRowSet.ts` (+ test),
`appliesTo/useAssignmentPreview.ts` (+ test), `appliesTo/AssignmentPreview.tsx`; modify
`apps/web/src/components/devices/list/useDeviceListReview.tsx:221-240`,
`apps/web/src/components/filters/GroupExecutionNotice.tsx:43-46` (+ its test),
`appliesTo/TargetRow.tsx`, `TargetRow.test.tsx`, `appliesTo/AppliesToPanel.tsx`,
`AppliesToPanel.test.tsx`; `apps/web/src/locales/*/policies.json` (inside
`configurationPolicies.appliesToPanel` only). **Does not edit** `TargetPicker.tsx` (W2),
`DeviceListView.tsx` or `ObjectList.tsx`.

Facts (verified): `/devices/query/counts` takes `{ query: DeviceListQuery, counts: [{ key, filter? }] }`,
up to 8 counts, each the list's total for the query with the count's filter ANDed in
(`packages/shared/src/types/deviceList.ts:334-350`; `deviceListQuery/counts.ts:1-29`); a count filter
may use fields of a projection the query includes (`counts.ts:182-198`). The Devices page's context is
`{ scope: 'org', orgId }` when the switcher holds one organization, else `{ scope: 'all' }`
(`DevicesPage.tsx:2115-2121`), from `useOrgScope()` (`hooks/useOrgScope.ts:18-23, 49`). Links are built
with `devicesListHref({ orgId, cls, filter, extra })` (`devices/list/devicesHref.ts:9-31`); the review
list link is `reviewListHref(groupId, state)` (`devices/admissions/admissionHash.ts:60-66`); the review
list is active only when the list filter is exactly `groupReference(id)`
(`useDeviceListReview.tsx:50-53`, `deviceGroupMenuData.ts:101-114`). The API stores `[]` role or OS as
null, meaning every device (`configurationPolicy.ts:3618, 3688-3690`), and a device with a null role
fails a set role filter (`featureConfigResolver.ts:220-235`), as `deviceRole in [...]` does in SQL.
Not checked (Task 2 confirms first): the field names of the organization in
`GET /orgs/sites/:id` and `GET /device-groups/:id`, and the `evaluation` object on the latter
(`GroupEvaluationStatus.tsx:21-30` mirrors it).

### Task 1: Shared review query and the admission test (Opus)

**Interfaces:** Produces
`export function reviewStateListQuery(query: DeviceListQuery, groupId: string, state: GroupAdmissionState | null, shownOrg: string | null): DeviceListQuery`
in `devices/list/reviewStateQuery.ts` (the body of `applyTo` after its guard,
`useDeviceListReview.tsx:225-238`), and
`export function admissionChangesPolicy(verdict: GroupExecutionVerdict): boolean` in
`GroupExecutionNotice.tsx` (true when `source === 'admissions'` and `policyEffect.applies` has an
execution-gated or restrict-only feature, the test at `:43-46`).

- [ ] Red, `reviewStateQuery.test.ts`: `with a state it drops scope.groupIds and the group condition and adds admission.state equals the state`;
  `it keeps the other filter conditions`; `without a state it only adds the admission include`;
  `shownOrg pins scope.orgIds`.
- [ ] Red, `GroupExecutionNotice.test.tsx`: `admissionChangesPolicy is false for a protective-only policy and true when a feature runs on the device`.
- [ ] Implement; `applyTo` calls `reviewStateListQuery`; `GroupExecutionNotice` calls
  `admissionChangesPolicy`. No behaviour change.
- [ ] Run: `cd apps/web && npx vitest run src/components/devices/list/reviewStateQuery.test.ts src/components/devices/list/useDeviceListReview src/components/filters/GroupExecutionNotice.test.tsx`
  (substring match covers the hook's dotted test files; check the reported file count). Expected: PASS.
  Commit.

### Task 2: The row's set (Opus)

**Interfaces:** Produces in `assignmentRowSet.ts`:
```ts
export type RowSetContext = { scope: 'all' } | { scope: 'org'; orgId: string };
export interface AssignmentRowSet {
  context: RowSetContext;            // what the count reads and the link opens in
  pinOrgId: string | null;           // written into the link as orgId=, or null to keep the switcher
  filter: FilterConditionGroup | null;
  groupId: string | null;            // set for a device_group row
}
export function assignmentRowSet(
  row: { level: ConfigPolicyTargetLevel; targetId: string; roleFilter: string[] | null; osFilter: string[] | null },
  targetOrgId: string | null,        // the target's organization; null for partner rows and partner-wide groups
  switcher: RowSetContext,
): AssignmentRowSet | null;          // null for a device row
export function rowSetHref(set: AssignmentRowSet): string; // devicesListHref({ orgId: pinOrgId, cls: 'agent', filter })
```

- [ ] Confirm the not-checked response fields above against the routes; record them in the PR.
- [ ] Red, `assignmentRowSet.test.ts`:
  `an organization row reads in that organization, pins it, and adds no id condition`;
  `a site row pins the site's organization and filters siteId equals the site`;
  `an org group row pins the group's organization and filters by groupReference`;
  `a partner-wide group row uses the switcher context, pins nothing, and filters by groupReference`;
  `a partner row uses the switcher context with no condition`;
  `role and OS add deviceRole in and osType in; null adds none`;
  `a device row has no set`;
  `rowSetHref equals devicesListHref with class agent, the same filter and the pinned organization`.
- [ ] Implement. Run: `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo/assignmentRowSet.test.ts`. Commit.

### Task 3: `useAssignmentPreview` (Opus)

**Interfaces:**
```ts
export type RowPreview =
  | { state: 'counting' }
  | { state: 'unavailable' }
  | { state: 'ready'; count: number; href: string; inOrganization: string | null; evaluating: boolean;
      admitted?: { admitted: number; removalProposed: number; admittedHref: string; removalHref: string; groupWide: boolean } | null };
export function useAssignmentPreview(rows: readonly DraftRow[], owner: PickerOwner, policyId: string | null): Record<string, RowPreview>; // by DraftRow.key
```
Consumes Tasks 1 and 2; `useGroupExecutionVerdicts(ids, { enabled: !!policyId, policyId })`
(`lib/groupExecutionVerdicts.ts:102-105`); `useOrgScope()`.

Rules the tests pin:
- Target organization: an org-owned policy's rows use `owner.orgId`; an organization row its own id; a
  site row and a group row on an MSP policy one by-id read each (`skipOrgIdInjection`), cached per
  target; a group with no organization is partner-wide. Every group row reads `/device-groups/:id` once
  for `evaluation.state`; `evaluating` is true while it is `pending` and the count is 0.
- Counts: live rows only (not removed), recounted after `DRY_RUN_DEBOUNCE_MS` when a row's set changes;
  one `/devices/query/counts` request per distinct context, up to 8 counts each, `query` =
  `{ scope (from the context), class: 'agent', page: 1, pageSize: <smallest DEVICE_LIST_PAGE_SIZES> }`.
  A 403 or 404 answer re-asks that request's rows one per request; a row still refused, a 503, or a
  network failure is `unavailable`.
- `inOrganization`: the switcher's organization name when a row uses a `{ scope: 'org' }` switcher
  context; null otherwise.
- Admitted: for a group row whose verdict passes `admissionChangesPolicy`, one counts request with
  `include: [{ name: 'admission', args: { groupId } }]` and counts `admitted` and `removalProposed`
  filtered on `admission.state`. `groupWide` is true when the row has role or OS. Not read for a
  partner-wide group in an organization-scope session (the review list answers 403 there); `admitted`
  is then null and the row keeps the notice wording without a number.

- [ ] Red, `useAssignmentPreview.test.ts` (mock `fetchWithAuth`, `useOrgScope`, the verdicts hook):
  `sends one counts request per context with at most 8 counts`;
  `a 404 batch is re-asked row by row and only the unreadable row is unavailable`;
  `a 503 answer is unavailable, never 0`;
  `a removed row is not counted`;
  `changing a row's role filter recounts after the debounce; an unchanged draft is not read again`;
  `an MSP site row is read by id once for its organization`;
  `a new partner-wide group with 0 members and a pending evaluation is evaluating`;
  `a reviewed group with a feature that runs on the device reads admitted and removalProposed with the admission projection`;
  `the admitted counts equal reviewStateListQuery for the same group and state` (the count's filter
  ANDed with the base query equals the list query Task 1 builds, include included);
  `no admitted read when the verdict is not admissions or admissionChangesPolicy is false`;
  `no admitted read for a partner-wide group in an organization-scope session`;
  `with no policy id it counts rows and reads no verdict`;
  `a switcher on one organization names it on partner rows`.
- [ ] Implement. Run: `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo/useAssignmentPreview.test.ts`. Commit.

### Task 4: Rows, role and OS, panel (Sonnet for the role and OS rule; Opus review)

**Interfaces:** `AssignmentPreview.tsx`:
`export default function AssignmentPreview(props: { preview: RowPreview | undefined; rowKey: string }): JSX.Element | null`.
`TargetRow` gains `preview?: RowPreview`. `AppliesToPanel` calls `useAssignmentPreview(rows, owner, policyId)`
and passes `preview={previews[row.key]}`.

- [ ] Red, `TargetRow.test.tsx`:
  `a new device group row offers no role or OS editor`;
  `a stored device group row without role or OS offers none`;
  `a stored device group row with a role keeps the editor and the add-to-the-rule hint`;
  `clearing the last value of a stored group row keeps the editor until Apply`;
  `site, organization, partner and device rows keep the editor`;
  `a ready preview renders the count as a link to its href` (`data-testid="applies-to-row-count-<key>"`);
  `an unavailable preview reads Count unavailable`;
  `the admitted line links to the review list, and the removal line shows only when above 0`;
  `a group-wide admitted line says in this group`;
  `the count's tooltip names the differences from policy reach`.
- [ ] Red, `AppliesToPanel.test.tsx`: `each live row receives its preview`; `a removed row shows no count`.
- [ ] Implement. The editor shows when `level !== 'device_group'`, or the row is `existing` and its
  stored `assignment.roleFilter` or `osFilter` has values (read from the stored row, not the draft).
- [ ] Run: `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo src/lib/__tests__/no-new-device-tables.test.ts`. Commit.

### Task 5: Locale keys (Sonnet)

- [ ] Add under `configurationPolicies.appliesToPanel.preview`, all 8 locales:
  `devices_one` / `devices_other`: "{{count}} device you can see" / "{{count}} devices you can see";
  `inOrganization`: "in {{organization}}"; `unavailable`: "Count unavailable"; `counting`: "Counting
  devices…" (the wording `appliesToPanel.counting` already uses); `evaluating`: "Evaluating";
  `admitted_one` / `admitted_other`: "Features that run on the device apply to the {{count}} admitted
  device" / "... to the {{count}} admitted devices";
  `admittedInGroup_one` / `_other`: the same, ending "in this group";
  `removalProposed_one` / `_other`: "{{count}} device proposed for removal still applies" / "{{count}}
  devices proposed for removal still apply";
  `differsFromReach`: "Counts the devices the Devices list shows. Policy reach also counts decommissioned
  devices and admitted devices the rule no longer matches, and detect-only monitors use stored members.";
  and `appliesToPanel.roleOsOnGroupHint`: "Add role or OS to the group's rule instead."
- [ ] Run: `cd apps/web && npx vitest run src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts`. Commit.

### Execution split and parallelism (W3)

- PARALLEL GROUP A: Task 1 (`reviewStateQuery.*`, `useDeviceListReview.tsx`, `GroupExecutionNotice.*`),
  Task 2 (`assignmentRowSet.*`), Task 5 (locales). File-disjoint.
- Then Task 3 (needs 1 and 2), then Task 4 (needs 3).
- **Opus:** Tasks 1, 2, 3 (what a caller may count, the review query). **Sonnet:** Task 4's role and OS
  rule and markup, Task 5; Opus reviews Task 4.

### Not verified / needs a browser or lab (W3)

- The count and the Devices list it opens agree, for each row kind, with the switcher on All
  organizations and on one organization.
- How the Devices page applies `orgId=` from a link (`devicesHref.ts:10` says it pins the switcher;
  the page's handling is not read).
- A site-restricted user: hidden-row note, counts on their site and site-group rows.
- Request volume on a policy with 30 rows (expected 4 to 6 counts requests plus one per reviewed group).

---

## W4: Site exclusion in the web catalog; site names in the org group dialog (web)

**Goal:** the rule editor offers "is not" and "is not one of" for Site; in the org group dialog a site
is chosen by name.

**Files (owned):** modify `apps/web/src/components/filters/filterFields.ts:108`,
`apps/web/src/components/filters/ValueInput.tsx:414-421`, `apps/web/src/components/devices/DeviceGroupFormDialog.tsx:263-274`,
their tests (`ValueInput.test.tsx`, `DeviceGroupFormDialog` tests), and
`apps/web/src/locales/*/common.json` (inside `filters.value` only).

Facts (verified): only Device Group carries names in the rule editor today, and an unnamed value reads
"Unknown group" (`ValueInput.tsx:414-421`); the dialog maps `groupId` to an enum of the owner
organization's groups (`DeviceGroupFormDialog.tsx:263-274`). Not checked (Task 1 confirms): which site
list read the dialog can use for the owner organization (`/orgs/sites?orgId=`, as the picker uses at
`TargetPicker.tsx:148`).

### Task 1: Operators and site names

- [ ] Red, a FilterBuilder or `ValueInput.test.tsx` case: `Site offers equals, does not equal, is one of and is not one of`.
- [ ] Red, `ValueInput.test.tsx`: `an unnamed site value reads Unknown site, not Unknown group`.
- [ ] Red, dialog test: `an org group form lists the owner organization's sites by name for a Site condition`;
  `a partner-wide form keeps Site as typed ids`;
  `the server's empty-exclusion message is shown when the save is refused` (mock a 400 with
  `Choose at least one site to exclude`).
- [ ] Implement: operators `['equals', 'notEquals', 'in', 'notIn']`; the dialog maps `siteId` like
  `groupId` for an org form with a known owner organization; `enumLabel` uses a new
  `filters.value.unknownSite` key for `siteId`.
- [ ] Add `filters.value.unknownSite`: "Unknown site" to all 8 `common.json` (Sonnet).
- [ ] Run: `cd apps/web && npx vitest run src/components/filters src/components/devices/DeviceGroupFormDialog src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts`. Commit.

### Execution split and parallelism (W4)

- One task; the locale line runs as a Sonnet subagent beside it. **Sonnet** wave; Opus reviewer.
- Merges after W1 (Sequencing 2).

### Not verified / needs a browser or lab (W4)

- The Devices list filter bar keeps typed site ids (follow-up, spec §5.5).

---

## W5: Docs (Sonnet)

**Files (owned):** `apps/docs/src/content/docs/features/configuration-policies.mdx`,
`apps/docs/src/content/docs/features/device-groups.mdx`.

- [ ] Configuration policies: assigning a policy to a dynamic device group (the steps in spec §3), New
  group from the picker and who sees it, the ranking line, the per-row count and what it counts (the
  tooltip's three differences), role and OS on group rows (existing values only).
- [ ] Device groups: Site "is not" operators and the refusal of an empty exclusion; a group used as a
  slice of an organization; a partner-wide tags group as the way to target by tag across organizations.
- [ ] Run the docs build (`pnpm --filter <docs package> build`; read the package name from
  `apps/docs/package.json`). Commit.

---

## Final acceptance walk (browser, local stack per `worktree-stack`)

1. Org policy: Applies to, Device group, **New group in <organization>**, rule `osType in [windows]` and
   `siteId notIn [<one site>]`, save. The group is picked, its notice shows, Apply. The row's count opens
   the Devices list with the same number.
2. Partner-wide policy, no organization chosen: **New partner-wide group**, tags rule, save. The row
   shows Evaluating, then a count; with the switcher on All organizations and on one organization, the
   count and the opened list agree each time.
3. A reviewed group (a rule on a device-reported field) on a policy with a script feature: the row shows
   the admitted count and, after a device leaves the rule, the proposed-for-removal count; both links
   open the review list on that state with the same numbers.
4. A stored group row with role or OS keeps the editor; a new group row has none; a site row has it.
5. A site-restricted user opens the policy: hidden-row note; counts on their rows only.
6. Rule with `siteId notIn []` (forced through the API): 400 with the message.

## Owner questions

None. The rulings of 2026-12-19 settle every decision this plan needed. Design points taken as plan
defaults, each reversible: partner rows count in the switcher's context and say which organization
(W3 Task 3); the admitted line adds a proposed-for-removal count; site names appear only in the org
group dialog for now.

## Closing notes

- **#8957** is community-filed. The orchestrator posts the drafted comment now (Decision 6) and closes the
  issue after a release carries W2 and W3. No wave PR closes it.
- **#7414** counts as delivered through a partner-wide group with a tags rule (Decision 1). This feature
  does not close it or comment on it.
- Follow-ups to file when this lands (the orchestrator files them, not a wave): a site field in
  `DeviceGroupFormDialog` for site-restricted users (spec §5.1); site names in the Devices list filter
  bar and the partner-wide group form (spec §5.5).
- Features #13824, #13852 and #13184 are used as shipped; no wave here edits their waves.
- Open PRs touching the same files at planning time (`gh pr list --state open`, 99 PRs scanned for
  `appliesTo/`, `DeviceGroupFormDialog`, `filterFields`, `filterFieldCatalog`, `deviceListQuery/`,
  `DeviceListView`, `en/policies.json`): only #11295 (multiple software policies per device) edits
  `apps/web/src/locales/en/policies.json`. W2 and W3 rebase over it if it merges first. None touches
  `TargetPicker.tsx`, `TargetRow.tsx` or `DeviceGroupFormDialog.tsx`.
