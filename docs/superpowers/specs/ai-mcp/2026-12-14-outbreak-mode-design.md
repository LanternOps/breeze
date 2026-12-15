---
title: Outbreak Mode for active incidents
date: 2026-12-14
status: proposed
issue: 14108
review: 2026-12-14, revised after spec approval (decisions settled)
baseline_commit: acd3b77e15
scope: incident response, AI Operator, action intents, integrations, agent, web
---

# Outbreak Mode

**When an attack is spreading faster than a technician can approve individual actions, let the incident commander authorize an adaptive AI response once.** The AI investigates and contains newly affected systems in parallel while the operator sees every decision and can stop it immediately.

[Open the offline walkthrough](../vuln-patch/assets/2026-12-14-outbreak-mode.html#incident) and choose **Declare outbreak**. All activity is simulated. The walkthrough shows the later automated-isolation increment with the 72-hour isolation default. The first release ships an investigate-only mission with batch approval of isolation requests, and isolations under a mission use the shorter lifetime set in policy.

| | [Critical patch alerts](../vuln-patch/2026-12-14-critical-patch-alerts-design.md) | Outbreak Mode |
| --- | --- | --- |
| Trigger | Important exposure or patch state | A person declares an emergency in a customer incident |
| Decision | Approve an exact rollout under normal policy, if needed | Delegate a set of defensive actions over a frozen device set for a short time |
| AI discretion | Explain and track the reviewed plan | Investigate, and choose among devices that already qualify under a server-side rule |
| Speed | Expedite through normal update rings and health checks | First release: one approval step for a batch of isolation requests. Later: isolation without per-action prompts |
| Exit | Verify remediation and assign exceptions | Revoke emergency authority, preserve containment and hand off recovery |

Ship these independently. Neither feature depends on the other. The same case can link to both records. A public warning, a CVSS score, a failed rollout, a model recommendation or an email link can never declare an outbreak. Nothing activates a mission automatically.

## Roadmap · Contain → Remediate → Recover

The long-term goal is an autonomous incident responder that can preserve a full evidence trail, remove the cause of an incident and safely return systems to service. Start with containment. Each phase has its own permissions, proof of success and stopping conditions. Advancing an incident never expands the original grant.

| Phase | Work | Evidence needed to move forward |
| --- | --- | --- |
| **1. Contain** · first | Correlate detections, preserve incident evidence, request isolation of qualifying devices and surface exceptions. A person approves isolation in batches until the automated increment clears its gate. | Per-device verification, unresolved requests, protected devices and named follow-up owners. An isolation request alone leaves containment unconfirmed. |
| **2. Remediate** · future | Gather deeper forensic evidence under explicit collection limits. Eliminate confirmed threats, repair affected settings and apply relevant fixes. | Preserve original observations before changes. Record exact actions and independent checks for persistence, patch state and integrity. Unknown results and recurrence return to investigation. |
| **3. Recover** · future | Restore services and data from verified sources, validate application health and reconnect in stages under recovery authority. | Confirm clean state and healthy dependencies before each release. Observe for recurrence and halt expansion on regression. Retain a final incident report with outstanding risks. |

**Evidence follows the incident.** Carry device identity, source, time, collection scope, integrity references, action history and open questions between phases. Preserve source artifacts in incident evidence, separately from AI summaries, under the customer's retention and access rules. Show gaps explicitly. A protected device, a missing check-in or an expired authorization must never read as a clean bill of health.

**Earn additional autonomy.** Demonstrate each new action in replay, then in supervised pilots with a tested failure and recovery path. Review missed detections, unnecessary disruption, time to verified containment, audit completeness and operator interventions before offering a broader opt-in. A customer can keep later phases manual indefinitely.

**First-release boundary.** When the mission ends, provide a read-only handoff. An investigator should be able to answer which devices need attention, what Breeze verified, which evidence is missing, who owns each exception and when containment could lapse. Opening or exporting the handoff grants no authority to remediate or reconnect.

## A button for a bad day

**Declare outbreak** sits on the incident record and in the incidents list, separate from vulnerability and patch actions. While a mission runs, every user who may observe it sees an indicator in the web app header for that organization; partner users see a count across their organizations. The incidents list with all organizations selected shows a Response column with a stop control per mission.

1. **Prepare before an incident.** A partner administrator sets the emergency response section of the `containment` configuration policy as a partner default; an organization can override it. It names the eligible device group, protected device groups, approved detection providers, the evidence rule, caps, the mission duration ceiling, the isolation lifetime under a mission and the recovery contacts. Having such a policy in force for an organization is that customer's opt-in. The declare dialog shows verified capabilities and missing prerequisites. Offer a no-write drill mission. Widening the policy (a larger group, higher caps, a longer ceiling) takes a fresh step-up.
2. **Declare once.** A focused dialog shows the organization, the incident or a brief reason for a new one, the objective, the eligible count, protected devices, maximum simultaneous impact, permitted and unavailable actions and the exact expiry. Example objective: "Contain spread and preserve evidence." The responder confirms with one fresh step-up bound to exactly what the dialog showed. A properly delegated declaration does not wait for a second responder. If the policy requires dual control, the mission stays queued until a second responder with declare permission confirms with their own step-up.
3. **Act immediately.** The incident record opens on its Response tab and on-call staff are notified through the organization's configured channels. Show the commander, remaining time, impact versus caps, the current hypothesis with evidence links, actions in flight, confirmed containment, isolation requests waiting for approval, outstanding decisions and coverage gaps. Isolated devices count as operational impact even when isolation succeeded.
4. **Take over or stop.** Responders can exclude a device, pause new effects, stop the mission or renew it within policy. Stopping returns new work to normal approvals. The authorized scope stays readable during and after the response. Recovery decisions stay visible until resolved.

Proposed pilot preset: one organization, one eligible device group, 30 minutes, five concurrent isolations and ten devices in total. It fits inside the `execute_containment` tool limit of five requests per 600 seconds. A larger customer can preconfigure a higher ceiling. Caps count across retries, reasoning runs and approval paths for the mission. A cap blocks only the next expansion and asks a person for a decision. The AI cannot raise a cap, extend the deadline or change the policy.

## What the responder authorizes

The dialog is built from the exact policy revision and capability snapshot the declaration will record. It shows the organization, the eligible device group and its frozen member count, protected groups, data collected and where it is stored, the evidence rule, the approved providers, concurrency, total impact, the mission duration, the isolation lifetime and forbidden actions. The most disruptive effects are visible without expanding anything. The step-up grant is bound to a digest of this snapshot. If the snapshot changes before confirmation, the grant no longer matches, and the dialog shows the difference. The declaration stores a receipt so the operator can compare real actions against what they approved.

The demonstration grants two capabilities for 30 minutes. Breeze AI can read endpoint alerts, recent process activity and relevant event logs on the 48 eligible workstations and attach evidence to the incident. It can request Breeze Network Isolation for up to ten qualifying devices, five at a time. In the first release each request waits for a person, who can approve all waiting requests for the mission in one step. After the automated increment clears its gate, a request for a qualifying device is decided by the mission without a prompt. Scripts, patches, restarts, file deletion, account changes, release from isolation and extension are never delegated.

**Two clocks.** The mission clock stops new actions at its deadline. Each isolation has its own clock: under a mission it uses the policy's isolation lifetime, a setting with a proposed default of 24 hours, so that a responder has a working day to review each device before it lapses. The default is not measured. A person renews an isolation through the existing extend action; the AI cannot. The 72-hour default stays for isolation outside a mission. Isolation can interrupt application, file share and update access while keeping management and allowed policy traffic. Stopping the mission, or reaching its deadline, blocks new actions and cancels every isolation command the mission requested that has not reached the device. A command already delivered may finish. Track each episode's expiry, agent-confirmed enforcement, recovery state and owner. Alert before expiry and on unexpected early release. Recovery stays available independently of emergency authority. Never assume a device remains isolated after its own deadline.

## How the AI responds

An incident commander authorizes a **mission** without predicting every action. The eligible device set is frozen at declaration. The AI can pursue new evidence anywhere in that set. New enrollments and devices added to the group later are outside it. A device that moves out of the organization or is deleted leaves the mission at once. Each action still has an exact target, typed parameters, evidence, reason, risk check, operation key and expected result.

| Response | During the declared mission | Evidence and limits |
| --- | --- | --- |
| Investigate | Correlate alerts, inspect approved telemetry, collect bounded evidence, update the incident | Respect data access and retention. Record collection source, timestamp and integrity. No secret export. |
| Interrupt spread | Request network isolation for a device that qualifies under the evidence rule | First release: the request waits for batch approval. Later: the mission decides it. The provider must be approved and able to verify. Protected devices are never targets. |
| Verify | Recheck containment and preserve evidence | Missing enforcement evidence pauses expansion and alerts the commander. Reconcile outstanding requests before any retry. |
| Escalate | Ask for an exception with the proposed effect, evidence, risk of waiting and fallback | Keep working on other eligible targets. Scope expansion, irreversible operations, secret-bearing tools, protection removal and four-eyes actions stay outside the grant. |
| Recover | Prepare a per-device handoff with persistent changes, owners and verification steps | Release, data restore, secret rotation and rebuild run under ordinary recovery authority. Mission expiry releases nothing. |

The mission replaces per-action approval only for the delegated effect on qualifying devices. There is no global bypass flag. Access checks, hard denials, protected resources, the platform and tenant AI stops, customer exclusions and required assurance still apply. The AI can recommend regular patching through the ordinary workflow.

### The evidence rule

A device qualifies only by a deterministic rule the API evaluates. The model's reading of telemetry never qualifies a device, because a compromised host controls its own command lines and event logs and could steer isolation onto healthy devices or argue the AI out of acting.

- **Input.** Rows in `edr_detections` (`apps/api/src/db/schema/edrProviders.ts`) for the mission's organization whose `breeze_device_id` is a frozen, unexcluded target; whose `provider` is approved in the policy; whose `severity` is at or above the policy minimum; whose `status` is `open` or `in_progress` (`unknown` does not qualify); whose `detected_at` is inside the policy's evidence freshness window; and that are neither tombstoned (`detached_at`) nor unlinked from the device (`device_detached_at`).
- **Where.** A pure function in the API, evaluated at declaration (for the count shown), when a detection arrives, inside the mission decision and again at the dispatch claim. When a device first qualifies, the server appends it to `incidents.affected_devices` and records the qualifying detection IDs as a mission event.
- **The model may** order its work, choose which qualifying device to request next, collect evidence and propose exceptions. **It may not** qualify a device, add a device to the incident, pick the provider, the isolation lifetime or allowlist entries, or change caps, deadline or policy. A request for a device that does not qualify is never decided by the mission. In the first release it is listed apart from the batch and marked as model judgment only.
- **Lost visibility** pauses new isolations for the whole mission: an approved provider's connection is not `connected`, its last detection sync failed, or `last_detection_sync_at` is older than the freshness window. With no fresh feed, no device can qualify.
- **Contradictory telemetry** pauses new isolations for the whole mission: the provider moves a qualifying detection to `resolved`, `mitigated`, `false_positive` or `dismissed` after a request, or an isolation is not verified within the policy's verification window. A person acknowledges the pause before expansion resumes, the same derived-suspension shape `services/wisp/operationSuspension.ts` uses.

Default values for the minimum severity, freshness window and verification window are an open question below.

### Example with no known vulnerability

This is the automated increment; the first release runs the same story with one batch approval where the AI decides. At 14:02 a technician sees concurrent high-severity detections at a customer. They declare an outbreak for 48 eligible workstations. Two protected servers are excluded. Three endpoints qualify; the AI requests containment for all three and checks provider state. A new detection qualifies a fourth endpoint and the mission decides it without a prompt. A protected server shows suspicious activity. The AI notifies the server's recovery contact and keeps investigating. The operator stops the mission. Four verified isolations remain, the server exception stays open and every undelivered command is cancelled. The stop is complete. The investigation stays open.

### Rehearse the handoff

The walkthrough runs locally with fictional devices and no dispatch capability. Its report is a JSON snapshot with synthetic UTC times, the authorization limits, per-device observations and a chronological event list. It contains no production evidence. These drills are the acceptance script for the automated increment. The first release runs them with batch approval in place of the mission decision.

| Drill | Expected outcome |
| --- | --- |
| Declare, wait 15 seconds, then stop | Four verified workstations and one excluded server. The server has an owner and no isolation request. |
| Select **Simulate a missing isolation confirmation** before declaring | Two verified workstations. Workstation 18 remains unknown. Expansion pauses and the incident commander owns reconciliation. |
| Stop immediately | The original three detections remain unassessed. No isolation was requested. |
| Stop while the first three requests are pending | The handoff updates when their results arrive. No fourth request can start. In production, a request not yet delivered to its device is cancelled. |
| Pause and wait for expiry | Pausing does not extend the 30-minute deadline. The mission timer releases no isolation. |

Use **Download report** to compare the evidence and event order with the screen. A second export after late results shows the new observations and keeps the original stop event.

## Implementation contract

### Mechanism

A declaration creates three things in one transaction: an AI Operator task, a mission authorization row and the frozen target set. Nothing else carries emergency authority.

- **The task.** A new Operator recipe, `incident_containment`, admitted through `admitTask` (`services/aiOperator/taskService.ts`) with its own entry in `RECIPE_FLAGS`. The requester is the commander. Its `deadline_at` is the mission deadline, resolved by `resolveTaskDeadlineMs` (`services/aiOperator/taskDeadline.ts`): the narrowest of the requested duration, the policy's ceiling and the agent policy's `taskDeadlineHours` wins. The mission lifecycle is the task lifecycle: running or waiting while active, `paused`, `stopping`, then `cancelled` on stop, `expired` at the deadline or `handed_off` at a clean end. Stop and expiry are terminal; a later declaration is a new task. Resume needs current authority and re-evaluates the policy.
- **The frozen set.** One `ai_operator_task_targets` row of kind `device` per member of the eligible group at declaration (`services/aiOperator/targetService.ts`). A responder's exclusion marks the target `skipped`. A device move or delete detaches the target through the existing hooks, which removes its authority.
- **The authorization.** An `incident_missions` row (below) records the incident, the commander, the step-up, the policy revision, the snapshot digest, the caps and whether the mission may decide isolation itself. The agent policy's `taskMaxActiveTargets` must be at least the mission's concurrency cap; otherwise the dialog lists it as a missing prerequisite.
- **Effects.** Every isolation request is an action intent linked to the task through `task_id` and `operation_key`, so it passes the existing dispatch claim, `claimTaskLinkedIntentForDispatch` in `services/aiOperator/dispatchClaim.ts`. That claim locks the task row and refuses a task that is not running or waiting, whose plan revision moved, or whose deadline is missing or past. A stop or expiry is therefore a fence at the linearization point, not a flag the model reads. The effect lifecycle is the intent's, plus the episode's verification.
- **Reused, not copied.** Task lifecycle and fence, dispatch claim, intent outbox, the `ai_unattended_exposure` ledger, kill-epoch pinning, derived suspension and the approval batch. New: the recipe, the mission row, the evidence rule, the mission branch in `policyDecide`, the delivery deadline and stop cancellation, the tenant AI stop and the emergency response policy section.

### Declaration

Only the dedicated declaration endpoint can create a mission. Chats, MCP callers, scheduled agents and ordinary automation keep their existing approvals. The endpoint requires `requireInteractiveSession()` (`middleware/auth.ts`), CSRF protection and a client idempotency key (the task's `client_idempotency_key`). It requires `incident_response:declare` and `devices:execute` for the organization, a policy in force for that organization that permits this user to declare, and a step-up grant for a new `StepUpOperation`, `incident_mission_declare` (`services/mfaStepUpGrant.ts`). The grant's resource digest covers the organization, incident, snapshot digest, policy revision, duration, caps and decision mode. Grants are single-use, so a replay fails. One live mission per organization: declarations for the same organization serialize on a per-organization lock, and a second one is refused while the first is live. An incident from another organization, or a device outside the incident's organization, is refused even for a partner administrator.

**Several organizations at once.** The incidents list, with all organizations selected, lets a partner user select one incident per organization and declare for all of them in one dialog with one section per organization. One step-up grant is bound to the sorted set, as `parkedBulkAssignResourceDigest` does for bulk device assignment. Each organization's declaration commits or refuses on its own, and the dialog shows each result. Each mission is single-organization, with its own task, authorization and RLS boundary. There is no partner-wide mission.

### Isolation in the first release: investigate and batch approval

The mission runs investigation and evidence collection unattended (reads only). Each isolation request it files is an ordinary supervised intent that waits for a person. The Response tab lists the mission's waiting requests for qualifying devices, preselected, and a person with approval rights approves them in one step through `decideApprovalBatch` (`services/approvals/batchDecide.ts`). That function already decides many cards with one assertion when they are homogeneous: same organization, tool and action, supervised and agent-originated. The plan must prove the mission's task-linked cards meet that rule. Requests made by model judgment alone are listed apart and never preselected.

**The measurement.** For every mission, record from timestamps already on intents, episodes and task events: time from a device qualifying to its request, from request to approval, from approval to verified enforcement, and from declaration to first verified containment; batch sizes; requests refused by caps or the tool limit; and stop latency. The question is whether waiting for approval is the largest share of the time from qualifying to verified. No new table is needed.

### Mission decision for isolation (gated increment)

When the gate below passes, `attemptPolicyDecision` in `services/actionIntents/policyDecide.ts` gains a mission branch beside the agent-policy branch. It applies only to an intent linked to an `incident_containment` task whose mission row allows decisions. `resolvePolicyDecisionState` in `services/actionIntents/intentService.ts` must stamp such intents `unattempted`. The branch:

- accepts only the mission-only key `execute_containment:network_isolation`. That key is not added to `POLICY_DECIDABLE_TIER3`, so no ordinary agent policy can opt into it;
- re-checks the task fence, the commander's live `incident_response:declare` and `devices:execute` rights, the policy revision, the frozen target, the evidence rule, the provider's capability and the tenant and platform AI stops, then re-runs the guardrails for protected resources;
- under the existing per-organization advisory lock, counts the mission's non-terminal isolations against the concurrency cap and all its isolations against the total cap, then writes an `ai_unattended_exposure` row with a new source, `incident_mission`, so ordinary agents see the mission's exposure in the shared ledger;
- marks the intent `decided_via = 'incident_mission'` with the mission ID and kill epochs as provenance. `decided_by_user_id` stays empty because no person decided this intent; the mission row names the accountable commander. Any failed gate degrades the intent to an ordinary supervised card.

Release revalidates the same facts in `services/actionIntents/agentReleaseAuthority.ts`. Release from isolation stays four-eyes and outside every mission. `MCP_UNATTENDED_TIER3_PRINCIPALS` stays denied isolation, as #10088 decided. A vendor EDR isolation path needs its own explicit delegation and is never substituted silently.

### Stop, pause and expiry

Stop is a server endpoint independent of the model, the queue and the streaming view. It needs `incident_response:stop`. It moves the task to `stopping`, which refuses every later dispatch claim. In the same transaction it finds the mission's isolation commands that no device has received and cancels them with `cancelDeviceCommands` (`services/commandCancelPropagation.ts`). Their episodes then take the existing server-side `not_delivered` event (`services/networkIsolation/stateMachine.ts`), which fails the episode and sets the heartbeat's desired state to released, so a device cannot act on it later through heartbeat reconciliation either. Expiry runs the same cancellation from the Operator reconciler (`runReconcilerPass` in `services/aiOperator/taskReconciler.ts`). Every mission isolation command is also queued with a delivery deadline at the mission's deadline, through the `deliverWithinMs` field of the command's `OfflinePolicy` (`services/commandOfflinePolicy.ts`), which `queue()` in `services/networkIsolation/service.ts` passes to the command dispatcher. Expiry therefore holds even if the reconciler is late. An org merge fences live tasks through `fenceAiOperatorTasks` (`services/orgMergeCustomExecutors.ts`); for a mission it must run the same cancellation. Pause fences new effects and leaves the deadline unchanged. A command already delivered may finish; its result is reconciled and shown. No new writes on unknown state, unavailable authorization or missing durable audit.

### Observation

Mission events are `ai_operator_task_events` rows with new event types (declared, qualified, requested, decided, verified, paused, stopped, cancelled-before-delivery), carrying actor, time, decision basis, affected device, policy revision, operation and provider IDs and result. That table is append-only and already in the cascade, merge and export registries. Evidence the AI collects goes to `incident_evidence` under its access rules. Present a short rationale with source evidence, never hidden reasoning. The Response tab streams updates, replays after a disconnect and marks a stale view. Monitor heartbeats, evidence age, action rate, isolations versus caps and unresolved outcomes. A second responder session, the tenant AI stop and the platform kill switch all stop a mission. Keep an exportable report and a time-stamped recovery checklist.

### Policy

- **Home.** A new emergency response section of the existing `containment` feature in Configuration Policies, validated by an extended `containmentInlineSettingsSchema` (`packages/shared/src/validators/containmentPolicy.ts`). No second place configures containment.
- **Level.** Configuration policies are already partner-owned or organization-owned. A partner-owned policy assigned at partner level is the default; an organization-level assignment overrides it. Writes to partner-owned policies stay gated on `canManagePartnerWidePolicies` (`services/partnerWideAccess.ts`). Only an organization-owned override can name organization users who may also declare; a partner default cannot name customer users.
- **Resolver.** A new `resolveEmergencyResponsePolicy(orgId)` in `services/featureConfigResolver.ts`. It reads only partner- and organization-level containment assignments, because a mission is organization-wide. The per-device `resolveContainmentPolicy` ignores the section, and the containment revision agents receive hashes only the network fields, so editing the section never changes a device's allow snapshot. The Containment tab says the section applies only through partner and organization assignments.
- **Fields.** Eligible device group; protected device groups; approved providers; minimum severity; evidence freshness window; verification window; concurrency and total caps; mission duration ceiling; isolation lifetime under a mission (1 to 72 hours, proposed default 24, not measured); dual control on or off; recovery contacts; and, for an organization override, named declaring users. Activation is off until an organization has a policy in force.
- **Count (settings rule 9).** Containment is configured in one place before and one after. Emergency response goes from zero places to one. The tenant AI stop is a control, not a setting (below).

### Tenant AI stop

Breeze has one AI kill switch today, `ai_kill_state`, which is platform-wide and not a customer control. It stays. Add a partner stop and an organization stop. Either one engaged stops AI effects for that organization: new reasoning runs, policy and mission decisions, release of AI-originated intents and live Operator tasks (missions included, with the stop path above). It is read at the same points as `readAiKillState` (`services/aiKillState.ts`), including `checkAgentGuardrails`, `policyDecide`, `agentReleaseAuthority` and the intent release worker, and its epoch is pinned the same way. Unlike a setting, an organization cannot override a partner stop; the control says so where it appears. Engaging needs `incident_response:stop` at that level. Clearing needs `ai_agents:write` and a fresh step-up. The control sits on the AI settings page (`apps/web/src/pages/settings/ai.astro`) at each level and on the active-mission indicator.

### Permissions

Add `INCIDENT_RESPONSE_DECLARE`, `INCIDENT_RESPONSE_OBSERVE` and `INCIDENT_RESPONSE_STOP` (`incident_response:declare|observe|stop`) to `PERMISSION_GRANTS` in `packages/shared/src/constants/permissions.ts`, to `DEFAULT_PERMISSIONS` in `apps/api/src/db/seed.ts`, and to a migration that inserts the rows and grants built-in roles: Partner Technician declare, observe and stop; Partner Viewer observe; Org Admin declare, observe and stop; Org Technician observe. Partner Admin already matches through `*:*`. An Org Admin's declare works only where the organization's override names them, so MSP responders declare by default and customers opt in. Observing also needs `alerts:read`, as incidents do today. The role editor (`apps/web/src/components/settings/RoleManager.tsx`) shows the three under an "Incident response" group.

### Data model: two new tables

Reusing Operator tasks, targets, events and intents leaves two tables.

| | `incident_missions` | `ai_tenant_stops` |
| --- | --- | --- |
| Why it exists | The durable authorization `policyDecide` and the claim check: commander, step-up, policy revision, snapshot digest, caps, decision mode and the receipt. Immutable after declaration except stop fields. One row per `incident_containment` task. | A tenant-visible stop with an epoch. `ai_kill_state` is a single system-only row and cannot carry tenants. |
| Tenancy | Shape 1, `org_id NOT NULL`: authority is per organization by decision 5. Composite `(task_id, org_id)` FK to `ai_operator_tasks`, `DEFERRABLE INITIALLY IMMEDIATE`. A plain FK to `incidents`, same-organization checked at declaration, because incidents repoint on merge while tasks stay with the source organization (the precedent is `ai_operator_tasks.agent_id`). | `org_id` XOR `partner_id`, dual-axis policy plus the SELECT-only partner branch so organization users can see a partner stop. |
| RLS | Enabled, forced and with policies in the creating migration. | Same, registered in `DUAL_AXIS_TENANT_TABLES`. |
| Cascade delete | `CORE_ORG_CASCADE_DELETE_ORDER`, ordered after its task children by FK direction. | Same, for the organization rows. |
| Org merge | `leave-for-erasure` with its task; the merge fence stops a live mission first, including command cancellation. | `leave-for-erasure`; the survivor's own stop applies. |
| Export policy | Scalar columns `included`; any JSON snapshot `excludedOpen`. Receipt fields are bounded scalar columns so they export. | All scalar, `included`. |
| Device lists, org move | No `device_id`. Frozen targets live in `ai_operator_task_targets`, which already detaches on device move and delete. | No `device_id`. |
| Retention | Low volume; kept with its incident, not a #11586 high-volume table. | One row per tenant; history goes to the audit log. |

Existing tables change: `ai_unattended_exposure` gains the `incident_mission` source, `ai_operator_task_events` gains event types, `action_intents` gains the `incident_mission` value of `decided_via` and one column, `policy_tenant_stop_epoch`, which pins the tenant stop epoch beside `policy_kill_epoch` (export class `included`).

### Constraints the design works within

- Incidents are organization-scoped with no site column. Eligibility is a device group, never a site field on the incident.
- `startNetworkIsolation` refuses a device that is not in `incidents.affected_devices`. The evidence rule appends a qualifying device before any request.
- `execute_containment` is limited to five calls per 600 seconds per user (`TOOL_RATE_LIMITS` in `services/aiToolRateLimits.ts`), raised only by the organization's multiplier. Missions keep that limit. A concurrency cap above the effective limit is refused when the policy is saved.
- Breeze Network Isolation activation is not enabled yet: `NETWORK_ISOLATION_MIN_AGENT_VERSION` in `packages/shared/src/utils/networkIsolation.ts` is a fail-closed sentinel until #10088 W07 activates it. Until then a mission's isolation requests for Breeze isolation are refused with the feature's own codes and show as unavailable.

### Web

The Response tab on the incident record (`apps/web/src/components/incidents/IncidentDetailPage.tsx`) is the live view. Its device rows mount `DeviceListView`. The selected tab and row live in the URL hash (`lib/useHashState.ts`). Declare, approve batch, exclude, pause, renew and stop go through `runAction`. The declare and stop dialogs use the shared `Dialog` and `ConfirmDialog`. The eligible scope is a device-group reference shown as a link to that group, and protected groups likewise. Every string ships in all locales.

## Build and prove in order

Hosted first: a feature flag, off by default, enabled for a canary partner on hosted; self-hosted availability is a later decision. Increments 1 to 3 ship before the #10088 gate. Increment 4 is gated.

1. **Policy and tenant AI stop.** The emergency response section, its resolver, the unchanged containment revision, `ai_tenant_stops` and its reads at every kill-state point. Prove partner default and organization override, cross-partner forgery (42501) and the XOR check (23514), and that an engaged stop refuses runs, decisions and releases.
2. **Permissions and declaration.** The three permissions with their migration and role editor group; the step-up operation; the declaration endpoint, `incident_missions`, the recipe and the frozen targets; the multi-organization dialog; the Response tab; the no-write drill. Test unauthorized, wrong-role and cross-organization users, an empty group, an invalid duration, a replayed grant, revoked roles, concurrent declarations, a changed snapshot and RLS as `breeze_app`.
3. **Investigate-only mission, batch approval and the stop fence.** The evidence rule, unattended reads, waiting isolation requests, `decideApprovalBatch` over them, the delivery deadline, stop and expiry cancellation (also on org merge) and the measurement. Prove zero deliveries after the stop commits, including a request filed at the last minute for an offline device, and that stale feeds and contradictory telemetry pause expansion.
4. **Mission decision for isolation. Gated** on #10088 W07, its canary and an agreed field period, and on the measurement from increment 3 showing per-action approval is the bottleneck. The `policyDecide` mission branch, the exposure source and release revalidation. Test pause, stop, expiry, policy change, device move, duplicate workers and in-flight ambiguity at every boundary, and that a non-qualifying device is never decided.
5. **Pilot.** The four-device example on an authorized test tenant, including a stopped in-flight command, a failed provider, missing evidence and a protected server. Measure declaration-to-first-action, declaration-to-verified-containment, notification lag, denied effects, impact and stop latency. Require complete event reconstruction and an independent recovery rehearsal before expanding actions or customer scope.

The wave plan is [`2026-12-14-outbreak-mode.md`](../../plans/ai-mcp/2026-12-14-outbreak-mode.md). Planning found ten places where shipped code differs from the wording above, listed in the plan under "Spec deviations found in the code". Where the two differ, the plan governs.

## Decisions · settled 2026-12-14

1. **Mechanism: an Operator task plus an `incident_mission` authorization evaluated in `policyDecide`.** Lifecycle, fence, budget, kill epoch and suspension are reused; there is no separate mission lifecycle.
2. **Automated isolation: after #10088 clears canary and an agreed field period, measured first.** The first release is investigate-and-hand-off with batch approval; the automated increment waits on #10088 W07, canary, field period and the measurement.
3. **Policy level: partner default with an organization override.** It lives in the `containment` configuration policy feature, the one home for containment.
4. **Who may declare: MSP responders by default.** A policy in force is the customer's opt-in; an organization override can also name customer users.
5. **Several customers: single-organization missions launched together.** One MSP dialog, one step-up, one mission and authorization per organization; no partner-wide mission.
6. **Isolation lifetime under a mission: shorter than 72 hours and renewable by a person.** A policy setting with a proposed 24-hour default that is not measured.
7. **Evidence gate: a deterministic server rule over approved provider detections.** The model chooses only among devices that already qualify.
8. **Availability: hosted first.** Self-hosted follows later.
9. **Tenant AI stop: add partner and organization stops.** The platform kill switch stays an operator control.

## Review record

Reviewed 2026-12-14 against main `9211196460`. The safety model held up (frozen scope, stop fence, separate clocks, release outside the grant), but five things had to change: reuse the shipped autonomy machinery instead of a third copy; reverse #10088's "no automated isolation" only on purpose; say what ships before isolation activates; make stop reach queued commands; and make the evidence gate deterministic. It also listed contract gaps: policy level and home, permissions, tenancy registration for the new tables, existing constraints, limits, web patterns and undefined terms. This revision resolves all of them in the body. Terms the code has no model for ("device classes", "service", "per-service minimum healthy capacity", "customer console") were replaced by device groups, protected groups, caps and the web app. Code references were re-checked at `acd3b77e15`.

## Open questions for planning

1. **Evidence rule defaults.** Minimum severity, freshness window and verification window. (a) Fixed defaults now. (b) Required fields with no default, set when the policy is created. (c) Defaults taken from pilot data. **Recommend (b) for the pilot, then (c):** none of these numbers has been measured.
2. **Legacy provider feeds.** SentinelOne and Huntress also write their own tables (`s1_threats`, `huntress_incidents`) outside `edr_detections`. (a) Only `edr_detections` qualifies a device. (b) Adapt the legacy tables into the rule. **Recommend (a):** one normalized input; a provider qualifies once it is on the EDR framework.
3. **Vendor EDR isolation in the automated increment.** `edr_endpoint_action` isolate is supervised and available now, outside #10088's ruling. (a) Increment 4 covers Breeze Network Isolation only; vendor isolation stays batch-approved. (b) Cover both. **Recommend (a):** add vendor paths later with explicit per-provider delegation, once the first path has field data.
4. **Agent mode under a mission.** `policyDecide` requires the agent in `act` today. (a) Require `act` for mission decisions too. (b) Require the agent enabled and not `off`; the declaration is the authority and the tenant stop is the brake. **Recommend (b):** an emergency should not depend on standing autonomy settings, and the stops remain.
5. **What unlocks increment 4.** The length of the #10088 field period and the measurement result that counts as "approval is the bottleneck". **Recommend:** the owner sets the field period at #10088 canary exit from its failure and dead-man rates, and increment 4 proceeds when approval wait is the largest segment of qualify-to-verified time across pilot missions.
