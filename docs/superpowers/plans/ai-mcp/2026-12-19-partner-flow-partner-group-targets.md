---
tracking_issue: LanternOps/breeze#14681
issue: LanternOps/breeze#13140
status: draft, awaiting owner review
---

# Partner-wide flows target partner-wide device groups - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the global
> sections, then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A partner-wide flow can name a partner-wide device group in `target.groupIds` and in
`fleetFilter.groupId`. Each per-organization run acts on that organization's members only, the same
devices a partner-wide automation or a fleet script run on that group would reach.

**Architecture:** No new design surface. Both flow group paths call the shared partner-group helper
(`apps/api/src/services/partnerGroupTargets.ts`, #13481) in the run organization's existing DB
context. Save-time and run-time reference checks gain a partner branch for partner-owned flows only.
The fleet pre-approval digest reads partner groups too, binding rules only. The conversion blocker
`partner_wide_group_target` is removed, and the editor offers "Device groups" on partner-wide flows.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod in `packages/shared`,
Astro + React islands, Vitest (unit, integration, web jsdom).

**Design source:** issue #13140 body and the 2026-12-19 triage comment; spec
`docs/superpowers/specs/devices/2026-12-04-device-groups-absorb-saved-filters-spec.md` §4.6 (the row
"Partner-wide flows ... its own short design"); spec
`docs/superpowers/specs/devices/2026-12-06-reviewed-group-membership-and-multiple-triggers-spec.md`
(flows run on admitted members, :278); #10498 OD2.

**Written against:** `origin/main` at `053169fcda` (2026-12-19). Every `path:line` below was re-read at
that revision (**verified**) unless marked **inferred**. Lines drift; re-check before editing.

## Ruling (owner, 2026-12-19)

The pre-approval digest for a partner-wide group binds the group's rules only, as it does for
organization groups. Devices joining or leaving under the same rule (stored members or admissions)
do not need a new approval.

## What is true today (verified)

- Save refuses any group in a partner-wide flow: builtins `group_in_partner_flow`
  (`services/flows/validateBuiltins.ts:386-389`), core tools (`services/flowValidator.ts:396-400`,
  #9411). Run-time revalidation accepts only run-organization groups
  (`flowValidator.ts:638`, `findOwnedDeviceGroupIds(ctx.runOrgId, ...)`).
- `target.groupIds` resolves through `resolveAutomationTargetsDetailed` with `orgId: run.orgId,
  partnerId: null` (`flows/builtins/fleetTargets.ts:90-97`), so it takes the org-only branch
  (`automationRuntime.ts:1212-1225`).
- `fleetFilter.groupId` refuses partner groups: `loadGatedGroups` filters `device_groups.org_id =
  runOrg` (`flows/fleetFilterGroupGate.ts:207`), and the resolver says so
  (`fleetTargets.ts:171-192`).
- The shared helper is used by automations (`automationRuntimePartnerGroups.ts:30`) and script runs
  (`scriptRunTargets.ts:68`), not by flows. Its member read goes through the reviewed-aware reader
  `readExecutionGroupMembers` (`partnerGroupTargets.ts:112`; reader contract
  `executionGroupMembers.ts:1-27`: a reviewed group runs on admitted devices only).
  `fleetFilterGroupGate.ts:164` uses the same reader's predicate for reviewed org groups.
- A partner-wide flow runs once per organization in that organization's context:
  `flowDbAccessContext(orgId, partnerId)` = scope `organization`, `accessibleOrgIds: [orgId]`,
  `currentPartnerId: partnerId` (`flows/flowAuthContext.ts:72-81`), entered by `inRunOrg`
  (`fleetTargets.ts:86-88`). `assertFlowRunOwnership` refuses a run org of another partner
  (`flowAuthContext.ts:60-68`).
- Under that context RLS already bounds a partner group read: `device_groups_partner_wide_select`
  admits `org_id IS NULL AND partner_id = breeze_current_partner_id()`
  (`migrations/2027-01-12-200000-device-groups-partner-ownership.sql:110-113`, set by
  `db/index.ts:603`); `device_group_memberships` and `device_group_admissions` are org-only
  (`migrations/2026-04-11-bucket-c-phase-4-session-execution-rls.sql:78`,
  `migrations/2027-02-17-110000-device-group-admissions.sql:82-83`). So the run sees the group row
  and only the run organization's members and admissions. This is the sanctioned SELECT-only branch
  (`docs/agents/tenancy-rls.md`, Partner-Wide First step 3); no system scope is needed.
- Digest: `loadDynamicGroupDefinitions` filters `device_groups.org_id = orgId` and returns `{}` for a
  null org (`flows/fleetGroups.ts:17-25`). It is called with `owner.orgId` at grant
  (`flows/preApproval.ts:320`) and `run.orgId` at run (`flows/fleetStep.ts:248`). A partner group
  gets no digest at either end, so a rule edit would not drift. The digest material is
  `filterConditions` + `rules` only (`fleetGroups.ts:30`), which is the ruling's shape. Only `target`
  and `conditions` selectors are pre-approvable; `fleetFilter` is not
  (`fleetPreApproval.ts:99-118`).
- Partner-wide flow writes already require `canManagePartnerWidePolicies`
  (`flows/owner.ts:39`, `flows/service.ts:279, :338`, `flows/versions.ts:212`; gate
  `partnerWideAccess.ts:26-30`: partner scope with `orgAccess = 'all'`, or system).
- Conversion: `partner_wide_group_target` is emitted at `flows/conversion/convertAutomation.ts:468`
  and listed in `BLOCKER_CODES` (`packages/shared/src/validators/flowConversions.ts:29`). A
  conversion row is never stored unconvertible (`db/schema/flowConversions.ts:30`, `_fidelity_row_chk`),
  so no stored row carries this code.
- Editor: partner-wide flows get `['all', 'filter']` (`apps/web/src/components/flows/editor/TargetSection.tsx:51,
  :144`). `DeviceTargetSelector` already supports `groupOwnerScope="partner"` and
  `onUnavailableGroupsChange`, as `AutomationForm.tsx:742-751` uses them.
- Stored flows: a partner-wide flow version cannot hold a literal group id (refused at save since
  #9411) and published versions are immutable. **No rewrite or migration is needed.**
- Group consumer lists already find partner flows by text match on the live publication
  (`services/groupConsumers.ts:104-107`). No change.

## Global constraints

- **No table, no column, no migration, no RLS change, no cascade or export registration.** If a wave
  finds it needs one, it stops and raises it as an owner question in the partner-wide-first shape
  (`org_id` XOR `partner_id`) under `docs/agents/tenancy-rls.md`.
- **#10498 OD2 stays.** An organization-owned flow can never name a partner-wide group: refused at save
  and at run, with the existing `reference_not_owned` message (one message for foreign and missing,
  Rule 6), never a message that confirms the group exists.
- **Who may:** only a caller who may write a partner-wide flow, which is already
  `canManagePartnerWidePolicies` (`owner.ts:39`). No new permission. A caller with a site allowlist or
  an exact-device ceiling cannot name a partner group (it has no site), the same reach rule as an
  org group with no site (`flows/ownedReferences.ts:86-112`).
- **Scope of the change:** fleet builtins `run_script_on_targets` and `resolve_targets`, selectors
  `target.groupIds` and `fleetFilter.groupId`. Unchanged and still refused for partner groups: legacy
  `conditions[].type = 'group'` (as on automations, `automationRuntime.ts:1231-1233`) and the core
  `run_script.groupId` field (`flows/catalog.ts:68`, `flowValidator.ts:396-400`).
- **Execution gating** is the existing judge, unchanged. A reviewed partner group runs on admitted
  devices only; a refused group resolves no devices with the reason.
- **Same devices as automations.** For one partner group and one organization, a flow step and a
  partner-wide automation resolve the same device set: stored members, or admissions for a reviewed
  group, kept to the organization, not parked. Note the difference from org groups in
  `fleetFilter.groupId`, which compile the group's rules live (`fleetFilterGroupGate.ts:112-141`);
  partner groups read stored members, as the issue requires.
- Do not add or change waves of #13824, #13852 or #13184.
- Locales: any changed `en` key changes in all 8 locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- Public repo: no names, hosts or IPs; no em dashes in copy.
- After the last commit of an API wave run the whole API unit suite (`cd apps/api && npx vitest run`).

## Review focus

1. **Run in organization A of a group whose members sit in A and B.** Only A's devices, under the
   run-org context, even if the app-layer org filter were dropped (RLS test). (W1 Task 4)
2. **Organization flow naming a partner group, literal or templated.** Refused at save, at run
   revalidation, and by the resolver itself. (W1 Tasks 1, 2, 4)
3. **Another partner's group** in a partner-wide flow, literal at save and templated at run. Refused,
   same message as a missing group. (W1 Tasks 1, 2, 4)
4. **Reviewed partner group** with proposals not admitted. Only admitted devices of the run org run;
   admitting a device later needs no new approval. (W1 Tasks 3, 4)
5. **Rule edit after pre-approval** pauses with `binding_drift`; a device joining under the same rule
   does not. (W1 Task 3)

---

## Wave 1 (API): resolution, reference checks and digest

**Model:** Opus, full rigor (tenancy, execution gating, approval binding). **Depends on:** nothing.
**Migration:** none.

**File ownership:** `apps/api/src/services/flows/partnerFlowGroups.ts` (new) and its test;
`services/partnerGroupTargets.ts` (+ test); `services/flows/builtins/fleetTargets.ts` (+ test);
`builtins/runScriptOnTargets.ts`, `builtins/resolveTargets.ts`, `flows/conversion/shadow.ts` (call
sites only); `services/flows/ownedReferences.ts` (+ test); `services/flows/validateBuiltins.ts`
(+ test); `services/flowValidator.ts` (+ test); `services/flows/fleetGroups.ts`,
`flows/fleetStep.ts`, `flows/preApproval.ts` (+ tests);
`apps/api/src/__tests__/integration/flowPartnerGroupTargets.integration.test.ts` (new).

### Task 1: Owned partner groups for save and run checks

**Produces:** `findOwnedPartnerDeviceGroupIds(partnerId: string, ids: Iterable<string>, opts?: { reach?: ReferenceCallerReach }): Promise<Set<string>>`
in `ownedReferences.ts`. System read like `findOwnedDeviceGroupIds` (`:92-113`) with the predicate
`org_id IS NULL AND partner_id = partnerId`; with `reach`, kept only when
`reach.allowedDeviceIds === undefined && siteInReach(reach, null)`.

- [ ] Red: `ownedReferences.test.ts` "partner groups: own partner only, never an org group or another
  partner's; a site allowlist or device ceiling sees none".
- [ ] Implement; green: `cd apps/api && npx vitest run src/services/flows/ownedReferences.test.ts`.

### Task 2: Save and run-time reference checks

- [ ] Red (`validateBuiltins.test.ts`): for owner `{ orgId: null, partnerId: P }`, a literal own
  partner group in `target.groupIds` and in `fleetFilter.groupId` gives no issue; an org group still
  gives `group_in_partner_flow`; another partner's group gives `reference_not_owned`; a partner group
  in legacy `conditions` gives `group_in_partner_flow`. For an org owner, a partner group gives
  `reference_not_owned`.
- [ ] Red: a partner `fleetFilter.groupId` the judge refuses gives the existing refused issue
  (verdict from `groupExecutionKinds`, `executionGroupMembers.ts:227`: `refused` is an issue,
  `members` and `admissions` pass). `target.groupIds` stays judged at resolve, as for org groups
  (`validateBuiltins.ts:255`).
- [ ] Implement in `fleetIssues` (`validateBuiltins.ts:386-389`): when `!ctx.owner.orgId`, split
  group refs by path; `target.groupIds` and `fleetFilter.groupId` refs go to
  `findOwnedPartnerDeviceGroupIds(ctx.owner.partnerId, ids, { reach: ctx.callerReach })`; legacy
  condition refs keep `group_in_partner_flow`. Leave `flowValidator.ts:396-400` (core tools) as is.
- [ ] Red (`flowValidator.test.ts`, `revalidateRenderedStep`): a partner-owned flow accepts a rendered
  own partner group in `target.groupIds` or `fleetFilter.groupId`; an org-owned flow refuses it with
  `reference_not_owned`; another partner's group is refused for both.
- [ ] Implement at `flowValidator.ts:612-641`: for builtins, when `ctx.owner.orgId === null`, a group
  passes if it is a run-org group or in `findOwnedPartnerDeviceGroupIds(ctx.owner.partnerId, ...)`
  (only for those two paths); otherwise unchanged.
- [ ] Green: `cd apps/api && npx vitest run src/services/flows/validateBuiltins.test.ts src/services/flowValidator.test.ts`.

### Task 3: Pre-approval digest covers partner groups (rules only)

**Produces:** `loadDynamicGroupDefinitions(scope: { orgId: string | null; partnerId: string | null }, groupIds: readonly string[]): Promise<Record<string, string>>`.
Rows: `org_id = scope.orgId` OR (`org_id IS NULL AND partner_id = scope.partnerId`). Same material,
same system read with explicit predicates (`fleetGroups.ts:20-26`). Grant passes `owner`
(`preApproval.ts:320`); run passes `{ orgId: run.orgId, partnerId: run.partnerId }`
(`fleetStep.ts:248`). A partner group's digest is organization-independent, so the grant digest
equals every run org's digest.

- [ ] Red (`fleetPreApproval.test.ts` or a new `fleetGroups.test.ts`): a partner group's digest is the
  same for owner `{ null, P }` and for run `{ A, P }`; another partner's group is absent.
- [ ] Red (integration, Task 4 file): grant a pre-approval on a partner-wide flow whose step targets a
  partner group; (a) add and remove members (stored and admitted) under the same rule: the next run
  dispatches with no new approval; (b) edit the group's rule: the next run stops with `binding_drift`
  "dynamic group definition changed" and nothing is dispatched.
- [ ] Implement; green: `cd apps/api && npx vitest run src/services/flows/fleetPreApproval.test.ts src/services/flows/preApproval.test.ts src/services/flows/fleetStep.test.ts`.

### Task 4: Both group paths resolve through the shared helper

**Produces:** in `partnerGroupTargets.ts`, `readPartnerOwnerOrgIds(partnerId, opts?: { onlyOrgId?: string })`
(adds `id = onlyOrgId` to the existing predicate; callers unchanged). New
`flows/partnerFlowGroups.ts`:
`resolvePartnerFlowGroupMembers(run: FleetRunOrg, groupIds: string[]): Promise<{ deviceIds: string[]; warnings: string[]; problems: string[] }>`
running the three helper steps (owner check `readOwnPartnerGroupIds(run.partnerId)`, then
`judgePartnerGroupTargets`, then `readPartnerGroupMembers` with
`ownerOrgIds = readPartnerOwnerOrgIds(run.partnerId, { onlyOrgId: run.orgId })`), with the
problem and warning rules of `automationRuntimePartnerGroups.ts:58-93` and flow wording. Called
inside `inRunOrg`, never system scope.
`resolveTargetsOnce(run, selector, flowOwner: ToolOwnerRef)` and
`resolveFleetFilterOnce(run, filter, limit, flowOwner: ToolOwnerRef)` gain the required owner
argument, so the definition owner and the run org travel apart; the three callers pass `ctx.owner`
(shadow passes the automation's axes).

- [ ] Red (`fleetTargets.test.ts`): partner owner + `groups` target of own partner groups calls the
  partner path with the run org; org owner + a partner group id resolves nothing with the
  not-available problem; partner owner + mixed ids unions the org-group result
  (`resolveAutomationTargetsDetailed` on the remaining ids) with the partner result; owner partner
  other than `run.partnerId` resolves nothing.
- [ ] Red: `fleetFilter.groupId` naming an own partner group (partner owner) builds `groupMembers` as
  `devices.id = ANY(<members>)` from `resolvePartnerFlowGroupMembers`, inside the same REPEATABLE READ
  transaction (`fleetTargets.ts:206-215`), combined with the other filter fields; a refused group
  gives `GROUP_REFUSED_PROBLEM`; an org owner gets the existing "not available" problem.
- [ ] Red (new integration file, real Postgres, run as `breeze_app`): partner P, orgs A and B, a
  partner group with members in both. (1) a partner flow run in A resolves only A's members through
  `resolve_targets` and `run_script_on_targets`, both selectors; (2) `readPartnerGroupMembers` called with `ownerOrgIds: [A, B]` inside the run-org context of A
  still returns only A's members (RLS bound, not only the app-layer filter); (3) a reviewed partner
  group runs only on A's admitted devices; (4) parity: the automation resolver
  (`resolvePartnerAutomationGroupTargets` narrowed to A) and the flow return the same set; (5) an org
  flow of A naming the group is refused at save and at run; (6) partner Q's group is refused at save
  and at run; (7) a selected-access partner user cannot save the partner flow (`owner.ts:39`).
- [ ] Implement; green:
  `cd apps/api && npx vitest run src/services/flows/builtins/fleetTargets.test.ts src/services/partnerGroupTargets.test.ts src/services/flows/builtins/runScriptOnTargets.test.ts src/services/flows/builtins/resolveTargets.test.ts`
  then `pnpm test-stack up` and
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/flowPartnerGroupTargets.integration.test.ts`.

**Integration suites W1 must run locally before the PR** (one at a time on a fresh test stack):
`flowPartnerGroupTargets`, `flowFleetFilterGroups`, `flowFleetFilterReviewedGroup`,
`flowFleetFilterParity`, `fleetPreApproval`, `flowBuiltinsEndToEnd`, `flowRunnerEndToEnd`,
`flowsPartnerRls`, `flowRunsPartnerRls`, `automationPartnerGroupTarget`, `scriptRunPartnerGroup`,
`deviceGroupPartnerAdmissions` (all under `apps/api/src/__tests__/integration/`). CI runs the full
`integration-test` matrix on the PR. Then `pnpm test-stack down`.

**Parallel groups:** G1 = Task 1 (ownedReferences) and Task 3 (fleetGroups, preApproval, fleetStep),
file-disjoint. G2 = Task 2 (validators; consumes Task 1). G3 = Task 4 (resolvers, integration file;
consumes Task 1). G2 and G3 are file-disjoint and may run together. **Sonnet:** none; every task gates
execution or tenancy. The integration file is owned by Task 4; Task 3 adds its case there after G3.

**Not verified / needs a lab:** a live pre-approved schedule run across two real organizations;
shadow divergence counting for a partner group (inferred safe: the shadow call site only gains the
owner argument).

## Wave 2 (API + shared): conversion

**Model:** Opus (it enables unattended conversion of partner-wide Jobs). **Depends on:** W1 merged.
**Migration:** none.

**File ownership:** `packages/shared/src/validators/flowConversions.ts` (+ test);
`apps/api/src/services/flows/conversion/convertAutomation.ts`, `convertAutomation.test.ts`,
`convertAutomation.validates.test.ts`, `__fixtures__/convertAutomation.golden.json` if it changes;
`apps/api/src/__tests__/integration/automationFlowParity.integration.test.ts`.

- [ ] Red (`convertAutomation.test.ts:135`): a partner-wide Job with `conditions: { type: 'groups',
  groupIds: [G] }` converts with no `partner_wide_group_target` finding and a `target.groupIds: [G]`
  step; `partner_wide_org_set_differs` still applies by org count.
- [ ] Red (`convertAutomation.validates.test.ts`): that converted document passes `validateFlow` for
  the partner owner when G is the partner's group, and fails `reference_not_owned` when G is not.
- [ ] Red (`automationFlowParity.integration.test.ts`): partner Job on a partner group and its
  converted flow resolve the same devices in each organization.
- [ ] Implement: delete line 468; remove the code from `BLOCKER_CODES`. Previously blocked Jobs have no
  conversion row (never stored unconvertible), so their next preview shows them convertible; nothing
  converts by itself. The census output loses one key (`census.ts:111`), aggregates only.
- [ ] Green: `cd apps/api && npx vitest run src/services/flows/conversion` (check the file count) and
  `cd packages/shared && npx vitest run src/validators/flowConversions.test.ts`; integration:
  `automationFlowParity`, `flowConversionService`, `flowConversionGuards`, `flowConversionSwitch`.

**Parallel groups:** one group; **Sonnet:** none. **Not verified:** the bulk convert preview counts on
a real partner with group-target Jobs.

## Wave 3 (web + docs): editor

**Model:** Sonnet, with an Opus reviewer. **Depends on:** W1 (the server must accept the target) and
W2 (the locale key it removes). **Migration:** none.

**File ownership:** `apps/web/src/components/flows/editor/TargetSection.tsx`, a new
`TargetSection.test.tsx`, `apps/web/src/locales/*/flows.json` (8 files),
`apps/docs/src/content/docs/features/flows.mdx`.

- [ ] Red (`TargetSection.test.tsx`): partner-wide shows picks `all`, `groups`, `filter` (not
  `manual`); the selector receives `groupOwnerScope="partner"` and no `orgId`; an organization flow
  keeps four modes with `groupOwnerScope="organization"`; a stored partner target naming an
  unavailable group shows the alert (`data-testid="flow-form-target-group-unavailable"`).
- [ ] Implement: `modes` at `:51` and `:144` become `['all', 'groups', 'filter']` for partner-wide;
  pass `groupOwnerScope` and `onUnavailableGroupsChange` as `AutomationForm.tsx:742-751`; the server
  validator's issue still blocks save.
- [ ] Locales (Sonnet, mechanical): change `flowEditor.form.target.partnerWide` (en `flows.json:864`)
  to "A flow for all organizations can target all devices, a device group for all organizations, or a
  filter. It cannot target specific devices or one organization's groups." in all 8 locales; remove
  `conversion...partner_wide_group_target` (en `flows.json:554-557`) in all 8.
- [ ] Docs (Sonnet): one paragraph in `flows.mdx` near the pre-approval text (:309): partner-wide
  flows may target partner-wide groups; each organization's run uses its own members (admitted
  members for a reviewed group); the approval binds the group's rules, not its members.
- [ ] Green: `cd apps/web && npx vitest run src/components/flows/editor src/components/automations/conversion/conversionApi.test.ts`
  and `npx vitest run src/lib/i18n/localeParity.test.ts src/lib/i18n/translationCoverage.test.ts`.

**Parallel groups:** G1 = component + test; G2 = locales + docs. **Not verified / needs a browser:**
the group picker loading partner groups in the all-organizations view; the "reviewed" notice for a
partner group (`DeviceTargetSelector.tsx:471` passes `reviewable={!partnerGroups}`, shared with
automations, unchanged here).

## Final acceptance walk

On a worktree stack with one partner, two organizations and one partner group with members in both:
create a partner-wide flow targeting the group; run it in each organization; confirm each run lists
only that organization's devices; pre-approve, edit the group's rule, confirm the next run pauses with
`binding_drift`; add a device under the unchanged rule, confirm no pause; try the same group on an
organization flow and see it refused; convert a partner-wide Job that targets the group. Tear the
stack down.

## Owner questions

**Rulings at plan approval (owner, 2026-12-20).** The plan is approved. Q1: (a). A partner-wide flow's legacy `conditions` group selector stays refused for partner-wide groups, as it is for partner-wide automations.


1. **Should a partner-wide flow's legacy `conditions` selector also accept a partner group?**
   - (a) No, keep it refused, as partner-wide automations refuse it today. Pro: one rule for both.
     Con: a hand-written flow must use `target` instead.
   - (b) Yes, for flows only. Pro: more inputs accepted. Con: flows and automations disagree.
   - **Recommend (a):** conversion never produces it, and the editor writes `target`.
