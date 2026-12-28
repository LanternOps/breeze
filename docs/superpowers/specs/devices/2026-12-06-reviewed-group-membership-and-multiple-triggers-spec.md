---
title: Reviewed group membership for execution targets; one job, several triggers
status: Approved by the owner on #9900 (2026-12-11), all nine decisions as recommended (rulings in §8). Part A direction approved 2026-12-04; advisor quorum Opus + Codex (§10). Code claims re-checked on 2026-12-11 (§0)
date: 2026-12-06
updated: 2026-12-11
plan: docs/superpowers/plans/devices/2026-12-11-reviewed-group-membership-and-multiple-triggers.md
issues: "#9900 (this spec)"
related: "#13117 / #13184 (device groups absorb saved filters), #13370 (one save path for device groups), #13371 (one judge for execution targets), #13373 (static group keeps a dynamic group's field list), #12433 (flows completion, OD9), #10336 (config-policy automations on flows), #8837, #8957, #13119"
---

# Reviewed group membership and multiple triggers

Evidence labels: **verified** means read in source; **inferred** means reasoned from code, not run;
**not checked** means not looked at. Code was read at `origin/main` `ea8be24e96`, with #13370 at
`a052e489a0` (`origin/fix/group-save-path`) and #13371 at `68378eba4a`
(`origin/fix/group-target-judging`), both open on 2026-12-06. This spec treats their behaviour as the
baseline. Paths are relative to `apps/api/src/` unless they start with `apps/`, `packages/` or `docs/`.

## 0. Re-check on 2026-12-11

Every claim about existing code was read again at `origin/main` `49f8db3f43`, after #13370
(`1ad2218788`), #13371 (`c23db927dd`), the waves of #13184, #13425, #13449, #13481, #13534, #13622
and #13674 (the fix for #13373) merged. Line numbers below are from that revision. What moved:

- **Zero-device config-policy runs now write a row** (#13622): status `completed`, zero devices, the
  reason in the run log, occurrence key `<item>:schedule:<slot>:not-run` (`jobs/automationWorker.ts:1588-1611`,
  `services/automationRuntime.ts:5355`; verified). Slice A1 therefore adds the `skipped` status, the
  reason column and the counts, and a place to read these runs: config-policy runs have no list view
  today; the only read is one run by id (`routes/automations.ts:1149-1155`; verified).
- **#13373 is fixed** (#13674): the judge ignores a static group's leftover rule and field list
  (`services/deviceGroupTargetJudge.ts:194-203`; verified). A2 no longer waits on it.
- **Refused fields** are `EXECUTION_REFUSED_AGENT_FIELDS` at `services/filterEngine.ts:130-151` and
  `custom.*` at `:173`; the list also holds helper version and log-shipping state (verified).
- **Decommission is a status change**, not a delete (`services/deviceDecommission.ts:24-34`; verified),
  so it ends admissions by an explicit delete in the same transaction (§4.A.3).
- **Device org move** removes memberships through the database trigger `breeze_cascade_device_org_id()`,
  not through an application delete list (last defined in
  `apps/api/migrations/2027-01-12-200100-device-group-membership-owner-integrity.sql`; verified).
  Admissions follow the same mechanism (§5).
- **Site move** deletes no memberships synchronously; it queues re-evaluation of dynamic groups
  (`services/deviceSiteMove.ts:277-284`; verified). Admissions for a site-bound group the device leaves
  are deleted in the move's transaction (§4.A.3).
- **An organization changing partner** is refused by the API (`routes/orgs.ts:388`) and handled in the
  database by `organizations_detach_partner_group_memberships` (verified). Admissions follow it.
- **Config-policy automation rows are rewritten on every policy save** (delete and re-insert,
  `services/configurationPolicy.ts:1579`; verified), so a trigger's stable id lives in the policy's
  settings, not in a row id (§4.B.3).
- **`config_policy_automations` carries the normalized policy-child partner-export triggers** and its
  trigger columns are serialized by the canonical export projection (`apps/api/migrations/2027-01-28-100000-maintenance-window-day.sql:72-77`;
  verified). The new trigger table needs both (§4.B.3, §5).
- **Adding a run status** is an enum value, which needs a migration file of its own before anything
  uses it (precedent `apps/api/migrations/2027-02-10-100500-invoice-status-refunded.sql`; verified).
- **Run history** (`apps/web/src/components/automations/AutomationRunHistory.tsx`) is a modal fed by
  `GET /automations/:id/runs`, not a list page (verified).
- **Pickers** judge a group on the client from its field list (`apps/web/src/lib/executionRefusedFields.ts`);
  the policy assignment warning text is `warningsForSelfReportedGroupAssignment`
  (`services/configPolicyGroupGating.ts:51`; verified). A0 moves both onto the server's verdict.
- Moved line numbers: `requireInteractiveSession` `middleware/auth.ts:121`; `requireMfa` `:1154`;
  memberships `db/schema/devices.ts:825-846`, log `:858-871`; pinned rows kept `services/groupMembership.ts:441-445`;
  pin rewrites `added_by` `:753`; cron check `services/automationRuntime.ts:559-564`; `device.online`
  `routes/agentWs.ts:3571`; occurrence indexes `db/schema/automations.ts:202-205`; newest migration
  `2027-02-16-210000-webhook-deliveries-generation-backfill.sql` (all verified).

## 1. Problem

An MSP wants to install and keep software on the PCs in a device group, on a schedule and as soon as a
PC comes online. Two things stop it.

**A group whose rule uses a value the device reports cannot be a target for anything that runs.** Host
name, display name, tags, device role, last user, agent version, installed software, workload fields
and custom fields are reported by the device's own agent (`services/filterEngine.ts:130-151`, `custom.*`
always at `:173`; verified 2026-12-11). A device could report its way into such a group, or out of it, so the shared judge
skips the group for scripts, automations, software deployments and the execution-gated policy features
(#13371, `services/deviceGroupTargetJudge.ts`). The same group still works for patching, monitors and
lists. In the reported case the group is "hostname contains `PC-`, OS is Windows 11", 133 PCs, the
assignment target of the default policy, and the daily install automation on that policy runs on
nobody.

The owner approved the direction on #9900 (2026-12-04): such a group becomes a valid execution target
through **reviewed membership**. The rule proposes members, a person admits them, and jobs, scripts,
automations and deployments run on the admitted members. Not a per-group override, and not copying
devices into a static group. This spec does not reopen that.

Two smaller faults sit on the same path:

- Nothing on the target pickers says, before saving, that a feature will skip the group.
- A scheduled config-policy automation that resolves to no devices writes a `completed` run of zero
  devices with the reason in its log (#13622, `jobs/automationWorker.ts:1588-1611, :1667-1672`; verified
  2026-12-11), and no screen lists config-policy runs. The person still sees nothing.

**One job has one trigger.** A config-policy automation has one `trigger_type` with one cron or one
event (`db/schema/configurationPolicies.ts:267-290`, verified). A standalone automation ("Job") has one
`trigger` jsonb (`db/schema/automations.ts:85`, verified). A flow document has one `trigger`
(`packages/shared/src/validators/flows.ts:125`, verified). A schedule alone waits a day for a PC that
was off; an online event alone never rechecks a PC that was online and failed.

## 2. Users and scope

- **Organization scope.** A technician with rights on the organization reviews the proposals of the
  organization's groups and admits devices. Site-restricted technicians admit only devices at their
  sites.
- **Partner scope, full organization access** (`canManagePartnerWidePolicies`,
  `services/partnerWideAccess.ts`). Partner-wide groups are always dynamic and read-only to organization
  users (`apps/docs/src/content/docs/features/device-groups.mdx`, "Partner-wide groups", verified on the
  #13371 branch). A partner operator reviews and admits each organization's devices, from one screen.
- **API, MCP and AI callers** read proposals and admissions. They do not admit (§4.A.7, Decision 5).

In scope: Part A, reviewed membership for every caller of the execution-target judge, the picker
message, and run history that never hides a zero-device run. Part B, several triggers on one job for
config-policy automations and flows, with de-duplication. Part A and Part B ship independently.

## 3. Baseline this spec builds on

All verified on the branches named above unless marked; all merged since and re-verified on `main`
on 2026-12-11 (§0 lists what moved).

- **One save path** (#13370): every group create and update goes through `services/deviceGroupSave.ts`,
  which evaluates the group and the groups that reference it in the same request. Clearing a rule or
  changing dynamic to static removes rule-added members; pinned and hand-added members stay.
- **One judge** (#13371): `judgeGroupGraph` decides per requested group, on the stored and current rule
  fields, every group the rules reference (any operator, any depth, at most 50), readable rules, and for
  static or rule-less groups whether members are explained by hand-adds or pins. Reasons:
  `refused_fields`, `unavailable`, `cycle`, `limit`, `unexplained_members`, `unreadable_rules`.
  `resolveExecutionSafeGroupIds` (`services/executionTargetGating.ts`) wraps it with a member scope
  (`device`, `group`, and a per-scan memo). The flows `fleetFilter.groupId` gate calls the judge
  directly (`services/flows/fleetFilterGroupGate.ts`).
- **The gate returns group ids only** (`resolveExecutionSafeGroupIds`, `services/executionTargetGating.ts:205`;
  verified 2026-12-11); each caller then reads the members itself. The shared member reader (§4.A.4)
  replaces those reads.
- **Membership.** `device_group_memberships` (`db/schema/devices.ts:825-846`): `org_id` is the device's
  org, `is_pinned`, `added_by` `manual | dynamic_rule | policy`. Evaluation keeps pinned rows when the
  rule stops matching (`services/groupMembership.ts:441-445`). Pinning rewrites `added_by` to `manual`
  (`:753`). `group_membership_log` records `added | removed` with reasons `manual, filter_match,
  filter_unmatch, pinned, unpinned` and carries no actor (`db/schema/devices.ts:850-871`). Partner groups
  cannot be pinned or hand-added (`routes/groups.ts:1080, :1408`). All verified 2026-12-11.
- **#13373** (fixed by #13674, 2026-12-09): the judge ignores a static group's leftover rule
  (`services/deviceGroupTargetJudge.ts:194-203`; verified), so a static group is never "reviewed".
- **#13117** (feature #13184, waves merged): the device group is the one saved set; the Devices list
  Groups menu (`apps/web/src/components/devices/DeviceGroupMenu.tsx`, mounted in `DeviceFilterToolbar.tsx`)
  chooses one as `groupId equals <id>`; the shared group dialog is `DeviceGroupFormDialog.tsx` (verified).
- **Flows completion** (`docs/superpowers/specs/ai-mcp/2026-11-21-flows-completion-spec.md`, OD9,
  approved 2026-11-21): #9900 is split. Group targeting proceeds engine-independently. Multiple triggers
  go to flows, not to Jobs, which R2 freezes. Config-policy automations (class C) move to flows later,
  under #10336.

## 4. Proposed design

### Part A. Reviewed membership

#### 4.A.1 Which groups are reviewed

A group is **reviewed** when the judge would refuse it only because a rule decides membership on a
device-reported field, in its own rule or in a group its rule references (today's `refused_fields`).
It is derived, not a switch: there is no per-group mode and nothing to opt into.

- Every other group is unchanged: a static group, or a dynamic group on server-controlled fields, runs
  on its stored members.
- Broken definitions still refuse: `unavailable`, `cycle`, `limit`, `unreadable_rules` and
  `unexplained_members` win over review, at any depth. The judge must record "needs review" and keep
  walking the reference graph, instead of stopping at the first `refused_fields` row as it does now
  (`deviceGroupTargetJudge.ts`, `judgeRow` `:190-205` and `stepWalk` `:230-244`; verified 2026-12-11).
- A group whose rule references a reviewed group, with any operator, is itself reviewed and has its
  **own** admissions. Admitting a device to one group grants nothing to another.

#### 4.A.2 Data model: admissions beside memberships

A new table, `device_group_admissions`, holds the person's decisions. Memberships stay the rule's result.

| Column | Type | Notes |
|---|---|---|
| `group_id` | uuid NOT NULL | FK `device_groups(id)` ON DELETE CASCADE |
| `device_id` | uuid NOT NULL | composite FK with `org_id` to `devices(id, org_id)` |
| `org_id` | uuid NOT NULL | the **device's** org, as on memberships |
| `state` | enum `admitted \| dismissed` | |
| `decided_by` | uuid NULL | FK `users(id)` ON DELETE SET NULL |
| `decided_at` | timestamptz NOT NULL | |
| `group_revision` | integer NOT NULL | the group's `filter_revision` the person saw |

Primary key `(group_id, device_id)`; index on `(device_id)` for per-device lookups.

What a person sees for a reviewed group, all derived:

- **Admitted**: an `admitted` row. Jobs run on these devices.
- **Proposed**: a device the group's current rule matches, with no row. Nothing runs.
- **Proposed for removal**: an `admitted` row for a device the rule no longer matches. Jobs still run.
- **Dismissed**: a `dismissed` row. Not offered again while the row exists.

A pinned member that the rule does not match is shown as "pinned, not matched by the rule", not as a
proposal. The plan decides whether evaluation stores the match on the membership row or the review read
evaluates pinned rows; stored membership alone cannot tell the two apart.

Why a separate table, not the pin or new membership columns (Decision 1 records the options):

- Pins exist today with no execution meaning. Reading them as admissions would change who jobs run on
  at upgrade. Pins carry no actor, and partner-wide groups cannot be pinned.
- Keeping an admitted row in memberships after the rule stops matching would also keep the device in
  the group for patching, monitors and lists. Those features read the rule's result today and should
  keep doing so.
- A separate table needs no change to evaluation (`groupMembership.ts`) or to any non-execution reader.

**Entering and leaving review.**

- When a group becomes reviewed (a rule edit adds a device-reported field), it starts with no
  admissions, also when it was reviewed before. The save's confirmation says jobs on the group will run
  on 0 devices until members are admitted, and offers to open the review list.
- When a group stops being reviewed (a rule edit removes every device-reported field), jobs start running
  on every current and future member. The save service refuses this until a person confirms it in an
  interactive session, bound to the group's revision; the confirmation shows the member count before and
  after and the targets that use the group. Its admissions are then deleted, with an audit row. An AI or
  MCP caller cannot give this confirmation. For a partner-wide group, admissions stay in force until the
  confirmed revision has been evaluated in every organization.
- While a group stays reviewed, rule edits keep every decision. An admitted device that the new rule
  does not match becomes "proposed for removal". The save's confirmation offers "Also remove the N
  admitted devices the new rule does not match".

#### 4.A.3 Trust model

In plain words:

- **A device cannot add itself.** A device that reports a value matching the rule becomes a proposal.
  Nothing runs on it until a person admits it.
- **A device cannot remove itself.** An admitted device that reports a different value stays admitted
  and keeps receiving the group's jobs, including remediation. It is shown as "proposed for removal"
  until a person removes it or keeps it.
- **What a device can still do** is create review work: appear as a proposal, or move an admitted row
  to "proposed for removal". The review list shows the server-controlled facts next to each device
  (device id, organization, site, enrolled at, last seen) and marks every reported value as reported by
  the device, so a reviewer does not decide on a host name alone.
- **Admission is keyed to the device record**, not to any reported value. Whether enrolling a machine
  again keeps its device id is not checked; if it does not, the new record is a new proposal.
- **Server-controlled events end an admission without review**, because the device no longer is what
  was admitted:
  - the device is deleted (cascade) or decommissioned (the decommission transaction deletes its rows;
    decommission is a status change, `services/deviceDecommission.ts:24-34`, verified 2026-12-11);
  - the device moves to another organization, also within the same partner (the device-org trigger
    deletes the rows, as it does memberships; verified 2026-12-11);
  - the device leaves the site of a site-bound group (the site move deletes the rows in its transaction;
    the member reader also never returns a device outside the group's site);
  - the organization leaves the partner of a partner-wide group (the API refuses this, `routes/orgs.ts:388`;
    the database trigger that detaches partner-group memberships deletes the rows too; verified
    2026-12-11).
  An organization **merge** is not a move: admissions are repointed with the merged organization, as
  memberships are.
  Coming back is a new proposal.
- Patching, monitors and other features that read stored members today keep reading them. Admission
  changes only what the execution-target judge's callers receive.

#### 4.A.4 How the judge and its callers use admissions

- The verdict per group gains a member source: `members` (stored members, as today), `admissions`
  (reviewed), or a refusal with its reason.
- **One shared member reader** for execution, beside `resolveExecutionSafeGroupIds`, returns device ids
  per group for the group scope and a yes or no per device for the device scope. For a reviewed group it
  reads admitted rows only, limited to the group's current site and owner. Every caller of the gate, and
  the flows group gate, moves to it; none reads `device_group_memberships` for a judged group itself.
  A contract test (in the style of `__tests__/groupTargetJudging.contract.test.ts`) fails on a new
  direct read.
- **Device-scope callers** that start from "which groups is this device in" must find candidate groups
  in memberships and in admissions, because an admitted device the rule no longer matches has no
  membership row.
- The verdict and the member read happen in one transaction or one scan, and the reader re-judges a
  group whose `filter_revision` changed in between.
- The per-scan memo (`ExecutionTargetScan`) caches admitted rows the same way it caches group rows.
- **Inline filters and automation target conditions** (filters stored on a job, not a saved group) stay
  refused when they use a device-reported field or reference a reviewed group, with any operator. There
  is no place to keep admissions for them. The warning offers **Save as group** (#13117 §4.4) so the
  set can be reviewed. Reading "is not in reviewed group G" against G's admissions would turn a job that
  runs on nobody today into one that runs on almost everyone at upgrade, so it is refused.

#### 4.A.5 What each consumer does with a reviewed group

| Consumer | With some admitted | With none admitted |
|---|---|---|
| On-demand script run, software deployment to a group | runs on the admitted members; the dialog says "Runs on 120 admitted devices. 13 proposals are not admitted." | refused at submit with the reason and a link to review; nothing is queued |
| Config-policy automation (schedule, event) | runs on admitted devices that the policy wins for, as today for any device | a run row with status `skipped`, reason `no_admitted_members`, and the proposal count |
| Config-policy execution-gated features (software policy, maintenance, remote access, PAM, Assist, OneDrive, and the rest the gate covers) | apply to admitted devices; for other devices the next broader assignment decides, as it does today for a skipped group | the broader assignment decides for every device, as today |
| Update rings, patch scheduling, security agents, containment, compliance evaluation (every other gate caller) | admitted members only | as today for a skipped group, with the reason "no admitted members" in their warning |
| Flows (`fleetFilter.groupId`, `target.groupIds`) | admitted members | the step runs on no devices and the run shows why |
| Patching, monitors, lists, reports | stored members, unchanged | unchanged |

Run history rule for every consumer that keeps a history: **a run that reaches no device is recorded
as skipped, with the reason and the counts, never as a completed run of zero devices and never as no
row at all.** A run that reaches some devices records how many proposals it did not run on.

#### 4.A.6 Admission, removal and bulk work

- **Who may admit**: a person in an interactive session (`requireInteractiveSession()`,
  `middleware/auth.ts:121`, verified 2026-12-11), with MFA (`requireMfa()`, `:1154`), `devices:write` and `devices:execute`, access to the device's
  organization and site. For a partner-wide group, `canManagePartnerWidePolicies` as well. Decision 2
  covers a dedicated permission; Decision 3 covers organization users and partner-wide groups.
- **What may be admitted**: a current member of the group (a proposal, or a pinned member the person
  chooses). Admission never adds a device the group does not hold.
- **One request, exact devices**: `POST /groups/:id/admissions` with `action` (`admit`, `dismiss`,
  `remove`, `undismiss`), the device ids the person saw, and `groupRevision`. A revision that is no longer
  current answers `409 GROUP_REVISION_CHANGED` and nothing is written. Ids that are not eligible are
  answered per id. A cap per request (proposed 1,000) keeps one write bounded; the screen pages through
  larger sets. "Admit all 133" sends the 133 ids on screen, never "whatever is proposed now".
- **Removal** deletes the `admitted` row; the device becomes a proposal again if the rule matches it.
- Every request writes its audit rows in the same transaction as the decisions (§6).

#### 4.A.7 Assistant, MCP and API keys

- `manage_groups` gains a read action for a group's review state: counts, and a page of proposed,
  admitted, proposed-for-removal and dismissed devices.
- No AI or MCP tool admits, dismisses, removes, or confirms that a group leaves review. The admission
  route accepts only an interactive user session, so an API key, an MCP OAuth client, an AI agent or a
  flow principal gets 403 with no state change, whatever the MFA setting.
- When a `manage_groups` update would move a group into or out of review, its approval text says so and
  gives the effect on execution in numbers. A move out of review is refused for the tool (§4.A.2).
- Decision 5 records whether the assistant may prepare an exact batch for a person to confirm.

#### 4.A.8 Where proposals show up, so this is not daily toil

- **Device Groups list**: a "To review" count on each reviewed group, a "Needs review" filter, and the
  member count split into admitted and proposed. Each count opens its set (ui-coherence rule 5).
- **Target pickers**: the count and a link (§4.A.9).
- **Run history**: "13 proposals not admitted" on a run, linking to the review list.
- **The review list** is the Devices list, not a new page (ui-coherence rule 7): choosing a reviewed
  group from the Groups menu adds an **Admission** column and an admission filter (admitted, proposed,
  proposed for removal, dismissed, pinned not matched). The bulk bar gains Admit, Dismiss and Remove for
  a user who may admit. Selecting all on a filtered page is how 133 PCs are admitted in one action.
- No email or chat notification in the first release (Decision 7).

**Automatic admission: recommended against** (Decision 4). The only facts a device cannot set are
server-side ones: organization, site, enrollment time, the enrollment key used, who enrolled it. A rule
on those alone is already a valid target with no review. Using them to admit a device that a reported
value proposed would let the reported value choose among the devices the server-side facts allow,
which is the problem being solved. Server-side facts may **narrow** proposals (for example "only
devices at site X are proposed") through the rule itself.

#### 4.A.9 Picker message (first slice)

Every target picker that takes a group (`DeviceTargetSelector` groups mode, used by automations,
deployments, sweeps and the flows `TargetSection`; the policy **Applies to** `TargetPicker`; the scripts
`GroupTargetPicker`; verified 2026-12-11) shows the server judge's verdict for the chosen group before
saving, in place of today's client-side field-list check:

- Before review exists (slice A0): "Scripts, automations and software deployments will skip this group:
  its rule uses host name, which the device reports itself." For a policy assignment it names which of
  the policy's features will skip it and which still apply.
- After review exists: "Runs on 120 admitted devices. 13 proposals are not admitted. Review." or "Runs on
  0 devices until members are admitted."
- Broken definitions: the existing reason and fix text from `warningsForRefusedExecutionGroups`.

Save rules: a job whose only purpose is to run (a standalone run, a deployment) and whose group is
refused for a broken definition is refused at save. A policy assignment is saved, because its other
features still apply, and the response carries the warning. A reviewed group is accepted with the
count shown.

The verdict comes from `POST /groups/execution-verdicts` (`devices:read`), one judge call per chosen
group, not per listed group: a group-scope judgement costs about 265 ms at 20,000 members (#13371 cost
table).

### Part B. One job, several triggers

#### 4.B.1 Where it lives (Decision 8)

The flows completion spec (OD9) ruled that multiple triggers go to flows and not to Jobs, which R2
freezes. The reported case is a config-policy automation, which moves to flows only under #10336.
Recommended:

- **Config-policy automations** gain a trigger list now. They are not Jobs, R2 does not freeze them,
  they target through policy assignment, and the reported case needs it before #10336 lands.
- **Flows** gain a trigger list in the next flow document version, after flows wave 1 (the editor).
- **Jobs** (standalone automations) get nothing, as OD9 ruled.
- Both hosts use **one shared trigger shape**, so moving a config-policy automation to a flow later is a
  copy.

#### 4.B.2 Trigger shape

In `packages/shared/src/validators/` (one schema for both hosts):

- `triggers`: 0 to 5 items, each with a stable `id`. An empty list means on demand only (today's
  `manual`); **Run now** is always available.
- `schedule`: `cron` (five fields, as `automationRuntime.ts:559-564` checks today; verified 2026-12-11) and `timezone`. At
  most 3.
- `event`: `eventType` from the existing catalogue (`packages/shared/src/constants/policyAutomationEventTypes.ts`
  for policies) and an optional filter where the host supports one. At most one per event type.
- `webhook`: at most one, flows only in this spec (Decision 9).

#### 4.B.3 Data model

- **Config-policy automations**: a child table `config_policy_automation_triggers` (`id`,
  `automation_id` FK ON DELETE CASCADE, `trigger_key` uuid, `kind`, `cron_expression`, `timezone`,
  `event_type`, `sort_order`, timestamps). No `org_id`: ownership comes from the parent policy, which
  is org XOR partner, so partner-wide policies work with no extra shape. RLS is the parent-FK join shape
  that the other `config_policy_*` children use (`PARENT_FK_JOIN_POLICY_TABLES`,
  `__tests__/integration/rls-coverage.integration.test.ts:1284`; verified 2026-12-11), in the creating
  migration.
- **Stable trigger id.** A policy save deletes and re-inserts its automation rows
  (`services/configurationPolicy.ts:1579`; verified 2026-12-11), so row ids change on every save. The
  trigger's stable id (`trigger_key`) is kept in the automation item of the policy's feature settings
  and copied onto each re-inserted row; occurrence keys and run records use it.
- **Partner export.** `config_policy_automations` carries the normalized policy-child partner-export
  triggers, and the canonical export projection serializes its trigger columns (verified 2026-12-11).
  The new table gets the same triggers in its creating migration, and the projection serializes the
  trigger list.
- **Migration of existing rows**: one trigger row per automation with `trigger_type` `schedule` or
  `event`; none for `manual`. It writes rows, so it elects system scope first and takes the
  configuration-material partner-export locks (partners exclusive, then their organizations;
  `apps/api/migrations/README.md`, "Set-based writes on partner-export material tables"). The old
  columns stay for one release and are written from the first trigger by the save path, so an old
  replica during a rolling deploy reads a correct single trigger; a later release drops them.
- **Flows**: the next document version holds `triggers`; a version-1 document reads as a one-item list.
  Published flow versions are immutable, so nothing is rewritten.
- **Run records**: `automation_runs` gains `trigger_kind` and `trigger_key` (today the trigger is parsed
  from the `triggered_by` string, `db/schema/automations.ts:144-218`), a `skipped` status with
  `skip_reason`, and `devices_not_admitted`. The status is a Postgres enum
  (`running | completed | failed | partial | cancelled`), so `skipped` is added in a migration file of
  its own and used only by later files. `automation_runs` has no `org_id` and is not in the org cascade
  list (verified 2026-12-11), so no export-policy entry changes; the retention job
  (`jobs/historyRetention/runHistory.ts:42-48`) and the terminal-status index
  (`db/schema/automations.ts:210-212`) must include `skipped`. A config-policy run is identified by
  `config_policy_id` and `config_item_name` (verified); the item's run history filters on those.

#### 4.B.4 One target, every trigger

Requirement: **the event path and the webhook path resolve the device against the job's target through
the same shared judge and the same admitted membership as the schedule path**, with the same other
filters (maintenance windows, the winning-policy rule for config-policy automations, the owner's site
ceiling). For any job and device, "would an event for this device run the job" equals "is this device
in the set the schedule path resolves". A parity test enforces it for every host. For config-policy
automations both paths choose the winning automation per device through the shared device-scope
reader (§4.A.4). A flow has no job-level device target; its steps target devices
(`fleetFilter.groupId`, `target.groupIds`), so for flows the rule applies to each step's target
(`services/flows/eventTrigger.ts:168`; verified 2026-12-11).

#### 4.B.5 De-duplication and limits

- **Per-device quiet period**, a field on the job: default 60 minutes, 0 to 24 hours. A device with a
  run of this job started within the period, or still running, by any trigger, is not run again. The
  skipped trigger records "covered by run R".
- **Schedule and event close together**: a PC that comes online at 06:10 runs from the event; the 06:15
  slot skips it inside the quiet period and counts it as covered.
- **A device that flaps** (agent reconnects publish `device.online` each time; `routes/agentWs.ts:3571`,
  verified 2026-12-11) runs at most once per quiet period.
- **Event rate limit per job** (configuration-policy items: only with a quiet period above 0, #13824):
  at most 60 event-started device runs per minute (proposed). Beyond it,
  events are counted and dropped; the next schedule slot covers them. The job shows a warning when the
  limit was hit in the last day, and an event-only job gets the warning in its editor.
- **Occurrence keys** extend the existing ones (`occurrence_key` and its unique indexes,
  `db/schema/automations.ts:168, :202-205`; verified 2026-12-11) with the trigger id: `<item>:<triggerId>:schedule:<slot>`,
  `<item>:<triggerId>:event:<deviceId>:<eventId>`, `<item>:<triggerId>:webhook:<deliveryId>`.
- **Which trigger a run records**: the trigger that created it (`trigger_kind`, `trigger_id`). Covered
  and dropped occurrences are counters per trigger and day, not run rows, so a fleet of reconnects does
  not flood history.

#### 4.B.6 Webhooks

Flows already have per-flow webhooks with HMAC or a token header (`routes/flowWebhooks.ts:26-31`,
verification and the per-flow limiter in `services/flows/webhook/ingest.ts`; verified 2026-12-11) and
their own rate-limit bucket. A flow with several triggers keeps one webhook, unchanged. The caller cannot
choose targets: a payload may narrow the run to devices that are already in the job's execution set
and can never widen or change it. The flows completion spec's OD5 rule on webhook-started script steps
applies unchanged. Webhooks on config-policy automations are Decision 9.

#### 4.B.7 Screens

- **Policy Automation tab** (`apps/web/src/components/configurationPolicies/featureTabs/AutomationTab.tsx`):
  the single trigger radio becomes a **Triggers** list in each automation item: add schedule, add event,
  remove, each row inline, the quiet period below. Page type Editor, one Save (settings rule 7), inside
  the existing `FeatureTabShell`; `TimezoneSelect` reused; `ConfirmDialog` only to remove the last
  automatic trigger. Each item links to its run history.
- **Flow editor**: the trigger section takes the same list, in the editor flows wave 1 built (shipped
  in v0.131.0; verified 2026-12-11).
- **Run history** (`apps/web/src/components/automations/AutomationRunHistory.tsx`, extended, not
  copied; today a modal opened from the Automations page, verified 2026-12-11): a history with "load
  more" (ui-coherence D2). A Trigger column with the kind and which
  trigger ("Schedule, daily 06:15", "Came online", "Webhook"); a filter by trigger; skipped runs with
  their reason; a per-trigger line for covered and dropped counts; "13 proposals not admitted" links to
  the review list. Config-policy items reach the same component filtered to the item. Shared parts:
  `FilterSelect` or the shared filter bar, `EntityLink` for devices and policies, `EmptyState`, the
  shared date formatters, hash state.

## 5. Tenancy and data model impact

**`device_group_admissions`** (Part A):

- Shape 1, direct `org_id`: `breeze_has_org_access(org_id)`, RLS enabled and forced, policies in the
  creating migration. `org_id` NOT NULL is justified: each row is about one device, which belongs to one
  organization, exactly like `device_group_memberships`. It is per-device state, not a config table, so
  Partner-Wide First does not apply; partner-wide groups work because the group FK is by id and the
  device's org is on the row.
- Owner integrity as on memberships: an org group's admissions carry that org; a partner group's carry
  an org of that partner. Same deferred owner trigger pattern
  (`2027-01-12-200100-device-group-membership-owner-integrity.sql`).
- Composite FK `(device_id, org_id)` to `devices(id, org_id)`: `DEFERRABLE INITIALLY DEFERRED`, under
  the documented exception (`docs/agents/tenancy-rls.md`, step 1): the device-org trigger
  `breeze_cascade_device_org_id()` deletes these rows on a device org move, exactly as it deletes
  memberships, whose FK `device_group_memberships_device_org_fk` is deferred for the same reason
  (`apps/api/migrations/2026-10-09-000200-device-group-memberships-composite-tenant-fks.sql:151-156`; verified 2026-12-11). It is the table's only
  composite org FK; the group FK is by id (partner groups have no `org_id`).
- Registration, each enforced by its suite: `CORE_ORG_CASCADE_DELETE_ORDER`
  (`services/tenantCascade.ts`, before `device_groups`); `orgMergeRegistry.ts` (`repoint`, as memberships
  at `:1047`); `CORE_TENANT_EXPORT_POLICY` (every column `included`; no json or bytea);
  `CORE_DEVICE_CASCADE_DELETE_TABLES` (`services/deviceCascadeTables.ts`);
  `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (`routes/devices/core.ts:255`, as memberships at `:296`), with the
  delete done by the device-org trigger. Not in the device detach list, as memberships are not. All
  verified 2026-12-11.
- `decided_by` ON DELETE SET NULL, so a user's erasure never blocks; the audit log keeps who decided.

**Other changes**:

- `config_policy_automation_triggers` (Part B): parent-FK join shape, registered in
  `PARENT_FK_JOIN_POLICY_TABLES`; no `org_id`, so no org cascade or export entry (it goes with its
  parent). It carries the normalized policy-child partner-export triggers, as its parent does (§4.B.3).
- `automation_runs` columns (both parts): no org cascade or export entry (not in the list, verified).
- `device_groups` gains nothing. `group_membership_log` is unchanged.
- **Settings rule 9.** No setting is added. The quiet period is a field of the job. Places a group's
  execution set is configured: 1 before (Device Groups), 1 after (Device Groups and the Devices list
  Groups menu, which #13117 makes one place).
- **Migrations** are named to sort after the newest committed file at implementation time (on
  2026-12-11 `2027-02-16-210000-webhook-deliveries-generation-backfill.sql`), idempotent, with no inner
  `BEGIN`/`COMMIT`. Then `pnpm db:check-drift`.

## 6. Permissions, audit, API and MCP surface

**Permissions**: §4.A.6. Reading review state: `devices:read`, with site and org access as for group
reads. Editing triggers: the existing policy and flow write permissions.

**Audit events** (one per request and organization, actor and request id, written in the decision's
transaction):

| Action | When | Details |
|---|---|---|
| `device_group.admission.admitted` | a person admits | group, revision, device ids (capped), count |
| `device_group.admission.dismissed` / `.undismissed` | a person dismisses or undoes it | same |
| `device_group.admission.removed` | a person removes | same |
| `device_group.admission.cleared` | a group leaves review after confirmation | group, revisions, count |
| `device_group.admission.ended` | a server-controlled event ends admissions (system actor) | group, device, cause |
| `device_group.review.entered` / `.left` | a save moves a group into or out of review | group, revisions, member counts |

The existing `*.execution_target_refused_agent_reported_fields` audit actions stay for refusals; a
reviewed group is not a refusal and writes none.

**API**:

- `GET /groups/:id/admissions?state=&cursor=`: devices with the Devices list summary shape plus
  `admission` (`state`, `decidedBy`, `decidedAt`, `ruleMatches`).
- `POST /groups/:id/admissions`: §4.A.6.
- `POST /groups/execution-verdicts`: §4.A.9.
- Group list and read: `execution: { source: 'members' | 'admissions' | 'refused', reason?,
  causeGroupId?, admitted?, proposed?, removalProposed? }`.
- Group save: `409 GROUP_REVIEW_EXIT_CONFIRMATION_REQUIRED` with the effect, then the same save with
  `confirmReviewExit: { revision }`, interactive session only.
- Policy automation items and flow documents: `triggers` and `quietPeriodMinutes`; for one release the
  item still accepts the old single-trigger fields and maps them.
- Run reads: `triggerKind`, `triggerId`, `skipReason`, `devicesNotAdmitted`, and the per-trigger counters.

**MCP and AI**: `manage_groups` read action for review state, classified in every tool registry the
repo keeps (tiers, MCP coverage, Wisp subject classification); no write action. The config-policy
automation tool (`aiToolsConfigPolicy.ts`) and `draft_flow` accept `triggers`. Tool-index byte budget:
the plan measures it.

**Docs to update**: `features/device-groups.mdx` (reviewed groups, the review list, trust model, the
execution-target section rewritten), `features/automations.mdx` and `features/flows.mdx` (triggers, quiet
period, run history), `features/configuration-policies.mdx` (assignments to reviewed groups),
`deploy/upgrades.mdx` (upgrade behaviour, §9), `features/ai-tools.mdx` and `features/mcp-server.mdx`,
`reference/api.mdx`. Release notes in `docs/release-notes/next-release-draft.md`.

## 7. Out of scope

- Inline filter targets and automation target conditions that use device-reported fields or reference
  a reviewed group: they stay refused (§4.A.4).
- Automatic admission of any kind (Decision 4).
- AI or MCP admission (Decision 5).
- Notifications for new proposals (Decision 7).
- Multiple triggers on standalone Jobs (OD9 of the flows completion spec).
- Moving config-policy automations to flows (#10336).
- Partner-wide groups for organization-owned consumers (#10498 OD2, #13117 Decision 6).
- Per-assignment filters (#8957) and the tag registry (#8837).
- Changing which fields count as device-reported.
- A group record page; the review list is the Devices list.

## 8. Rulings

Plan-stage questions (Q1–Q5) are answered in the plan's "Owner rulings".

The owner approved all nine decisions as recommended on #9900 (2026-12-11). The options and reasons
that were weighed are in the history of this file (commit `27e257fc8e`).

1. **Where admission lives** (2026-12-11): a new `device_group_admissions` table beside memberships (§4.A.2); pins are not admissions.
2. **Permission to admit** (2026-12-11): `devices:write` plus `devices:execute`, MFA and an interactive session; no new permission until an MSP asks.
3. **Partner-wide groups** (2026-12-11): only a full-access partner operator admits devices into a partner-wide group.
4. **Automatic admission** (2026-12-11): none; server-side facts may only narrow proposals through the rule.
5. **Assistant** (2026-12-11): read-only for admissions; preparing an exact batch for a person to confirm is a possible follow-up, not part of this feature.
6. **Narrowing a rule** (2026-12-11): admitted devices the new rule does not match stay admitted as "proposed for removal", and the save offers to remove them.
7. **Notifications** (2026-12-11): in-product only (list counts, pickers, run history); a digest is revisited with usage.
8. **Where multiple triggers live** (2026-12-11): config-policy automations now, flows next, standalone Jobs never (OD9).
9. **Webhooks on config-policy automations** (2026-12-11): not in this feature; a config-policy automation gains one when it moves to flows.

## 9. Test and rollout notes

**Rigor**: Part A touches a new tenant table, the execution-target judge and every caller of it, and
an auth surface: full rigor, red tests first, one independent review. Part B touches migrations and a
background worker: full rigor for the migration and the worker; web work is red test first, typecheck,
targeted tests.

**Upgrade behaviour (no silent change in who a job runs on)**:

- A group refused today for device-reported fields becomes reviewed with no admissions. Its jobs still
  run on no device. What changes is that the picker, the group list and run history now say so.
- Pins and hand-adds in such groups are not admissions. The review list's "pinned" filter lets a person
  admit them in one action.
- Inline filters and target conditions keep today's refusal.
- Existing config-policy automations keep their one trigger, as a one-item list.
- `deploy/upgrades.mdx` lists the audit actions to search for groups that were skipped, now reviewable.

**Tests**:

- Integration on real Postgres as `breeze_app` (`.github/scripts/integration-suites.txt` assigns files to
  suites by glob; `__tests__/integration/device*` goes to `device`; verified 2026-12-11):
  admissions RLS (cross-org forge 42501, partner group with another partner's org refused), owner
  integrity, org erasure, device delete, org merge, device org move and site move ending admissions,
  export classification. Suites: `rls-coverage`, `tenantCascade`, `orgMergeRegistry`,
  `tenant-export-policy`, `tenantExportErasureRoundtrip`, plus `moveOrg.coverage` and `cascadeDelete`
  in Test API. They fail only under **Integration Tests**; a stacked PR runs no CI without
  `gh workflow run CI --ref <branch>`.
- Judge: review recorded and traversal continued; every hard refusal wins over review at any depth;
  a group referencing a reviewed group is reviewed with its own admissions.
- Behaviour matrix, group and device scope, for every gate caller: a proposed-only device is excluded;
  an admitted device the rule no longer matches is included; a dismissed device is excluded; a device
  outside the group's site is excluded.
- Contract: no execution path reads memberships for a judged group outside the shared reader.
- Upgrade snapshot: for seeded groups of every kind, each consumer's resolved device set is the same
  before and after the migration.
- Admission route: API key, MCP, AI agent and flow principals 403 with no write, also with 2FA off;
  MFA; permission; site-restricted caller; revision mismatch 409; per-request cap; non-members refused;
  audit rows in the same transaction.
- Part B: trigger migration idempotent and correct for schedule, event and manual rows; schedule plus
  event inside the quiet period gives one run; a flapping device gives one run per period; the event
  rate limit; the event and schedule parity test with admitted membership; `trigger_kind` and
  `trigger_key` on every run; `skipped` runs written and kept by retention.
- Web: picker messages, the Admission column and bulk actions, the triggers list, run history;
  `localeParity` (all 8 locales), `no-silent-mutations`.
- Run the whole API unit suite after the last commit of each slice that touches AI tool registries.

**Rollout, each slice shippable alone**:

- **A0** Picker message and save-time warnings from the current judge. No schema change.
- **A1** Skipped runs recorded with reason and counts (`automation_runs` columns and `skipped` status),
  and a run history for each config-policy automation item. #13622 already writes the zero-device row.
- **A2** Admissions table, judge "reviewed" verdict, shared member reader, every caller moved, contract
  test. Ships dark: no admissions exist until A3, so nothing changes.
- **A3** Admission API, review list on the Devices list, group list counts, picker counts, audit,
  confirmation for leaving review, docs.
- **A4** Partner-wide groups: cross-organization review list and per-organization audit.
- **A5** `manage_groups` read action and approval text for review moves.
- **B1** Shared trigger shape, `config_policy_automation_triggers` and its migration, worker
  de-duplication, run trigger columns, policy Automation tab, run history.
- **B2** Flow document `triggers` (flows wave 1 has shipped).
- Part A and Part B have no dependency on each other. #13373 is fixed, so nothing waits on it.
- The plan splits these slices further on the API / web seam; its wave table is the reference.

## 10. Advisor quorum

The author (Opus) wrote a position on the Part A data model and trust model first. Codex
(`gpt-6.2-astra`, reasoning `xhigh`, read-only sandbox) answered the same questions independently,
reading the schema, the judge and gate on the #13371 branch, the save service on the #13370 branch, the
tenancy reference and the #13117 spec.

**Agreed**: a separate admissions table; reviewed derived from the judge, not a mode; an admitted device
stays until a person removes it; server-controlled events end admissions; one shared member reader with
a contract test; groups referencing a reviewed group need their own admissions; partner-wide admission
by full-access partner operators only, per device in its organization; no automatic admission; no
model admits without a person.

**Added from Codex** (each checked in source): the judge must keep walking after a device-reported field
so hard refusals still win; pinned members must not show as proposals without a rule match; a fresh
admission set on every entry into review; partner-wide admissions stay in force until a confirmed exit
has been evaluated everywhere; device-scope callers must find candidate groups in admissions too; an org
move within the same partner ends admissions; inline `is not in` a reviewed group must stay refused, or
an upgrade could widen a job; leaving review needs a confirmation bound to the revision.

**Disagreed**: whether the assistant may prepare an exact admission batch for a person to confirm.
Recorded as Decision 5 with both positions.

**Not resolved**: none beyond Decision 5 (ruled 2026-12-11: read-only).

**Plan quorum (2026-12-11).** The wave split and data model of the plan, including Part B, went to Codex
with the same settings. Its amendments are recorded in the plan's "Spec deviations"; its one remaining
disagreement (which MFA gate admission uses) is the plan's Q1.

## 11. What was not checked

- Nothing was run in a browser or against a database; every claim is from reading code.
- Production counts: how many groups are skipped today for device-reported fields, how many carry pins,
  and how many config-policy automations exist per trigger type (plan operator step).
- Whether enrolling a machine again keeps its device id.
- Read cost of admissions in device-scope callers at scale; the plan measures it like #13371 did.

Resolved on 2026-12-11: an organization cannot change partner through the API (`routes/orgs.ts:388`), and
the database detaches partner-group memberships if it happens; `config_policy_automations` RLS is the
parent join to the policy (`apps/api/migrations/2026-07-26-a-normalized-policy-tenant-integrity.sql:296-330`)
and it carries partner-export triggers; flow event triggers target per step; a software deployment that
resolves no devices is refused at submit (`routes/software.ts:1325`), so it has no zero-device history
row; no API lists a group's consumers today (the plan adds one for the leaving-review confirmation); the
group pickers are `DeviceTargetSelector`, the policy `TargetPicker` and the scripts `GroupTargetPicker`,
plus small group choices in peripheral policies, SLA, monitor deployment and AI agent forms, which the
plan lists.
