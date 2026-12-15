---
title: Outbreak Mode for active incidents
date: 2026-12-14
status: proposed
issue: 14108
review: 2026-12-14, revise before planning (see Review findings and Open Decisions)
baseline_commit: 8329045244
scope: incident response, AI Operator, action intents, integrations, agent, web
---

# Outbreak Mode

**When an attack is spreading faster than a technician can approve individual actions, let the incident commander authorize an adaptive AI response once.** The AI can investigate and contain newly affected systems in parallel while the operator sees every decision and can stop it immediately.

[Open the offline walkthrough](../vuln-patch/assets/2026-12-14-outbreak-mode.html#incident) and choose **Declare outbreak**. All activity is simulated. No patch or public advisory is needed.

| | [Critical patch alerts](../vuln-patch/2026-12-14-critical-patch-alerts-design.md) | Outbreak Mode |
| --- | --- | --- |
| Trigger | Important exposure or patch state | A human declares an emergency in a customer incident |
| Decision | Approve an exact rollout under normal policy, if needed | Delegate a set of defensive actions over a bounded population for a short time |
| AI discretion | Explain and track the reviewed plan | Choose the next defensive action and target as evidence changes |
| Speed | Expedite through normal update rings and health checks | Contain confirmed threats concurrently, without waiting for patch waves or per-action prompts |
| Exit | Verify remediation and assign exceptions | Revoke emergency authority, preserve containment and hand off recovery |

Ship these independently. Neither feature depends on the other. The same case can link to both records. A public warning, a CVSS score, failed rollout, model recommendation or email link can never declare an outbreak. No automatic activation in the initial release.

## Roadmap · Contain → Remediate → Recover

The long-term goal is an autonomous incident responder that can preserve a full evidence trail, remove the cause of an incident and safely return systems to service. Start with containment. Each phase has its own permissions, proof of success and stopping conditions. Advancing an incident never expands the original grant.

| Phase | Work | Evidence needed to move forward |
| --- | --- | --- |
| **1. Contain** · first release | Correlate detections, preserve incident evidence, isolate confirmed endpoints and surface exceptions. | Per-device verification, unresolved requests, protected assets and named follow-up owners. An isolation request alone leaves containment unconfirmed. |
| **2. Remediate** · future | Gather deeper forensic evidence under explicit collection limits. Eliminate confirmed threats, repair affected settings and apply relevant fixes. | Preserve original observations before changes. Record exact actions and independent checks for persistence, patch state and integrity. Unknown results and recurrence return to investigation. |
| **3. Recover** · future | Restore services and data from verified sources, validate application health and reconnect in stages under recovery authority. | Confirm clean state and healthy dependencies before each release. Observe for recurrence and halt expansion on regression. Retain a final incident report with outstanding risks. |

**Evidence follows the incident.** Carry device identity, source, time, collection scope, integrity references, action history and open questions between phases. Preserve source artifacts separately from AI summaries under customer retention and access policy. Show gaps explicitly. A protected machine, missing check-in or expired authorization must never become a clean bill of health.

**Earn additional autonomy.** Demonstrate each new action in replay, then supervised pilots with a tested failure and recovery path. Review missed detections, unnecessary disruption, time to verified containment, audit completeness and operator interventions before offering a broader opt-in. The customer can keep later phases manual indefinitely.

**First-release boundary.** Once the emergency ends, provide a read-only handoff. An investigator should be able to answer which devices need attention, what Breeze verified, which evidence is missing, who owns each exception and when containment could lapse. Opening or exporting the handoff grants no authority to remediate or reconnect.

## A button for a bad day

Place **Declare outbreak** in the customer Security and Incidents views, accessible from an existing incident or a new emergency declaration. Keep it separate from vulnerability and patch actions. Show an always-visible active indicator throughout the customer console and an MSP list of active responses with individual stop controls.

1. **Prepare before an incident.** An authorized customer administrator or explicitly delegated MSP administrator enables emergency response, specifies responders and observers, eligible sites and device classes, critical exclusions, allowed integrations and actions, exposure limits, duration ceiling and recovery contacts. Show verified capabilities and missing prerequisites. Offer a no-write drill and an expiry reminder. Require independent review for widening this standing policy. Keep activation off by default.
2. **Declare once.** Open a focused confirmation with the customer, incident or brief reason, affected sites, objective, eligible count, critical exclusions, maximum simultaneous impact, permitted actions, unavailable actions and exact expiry. Offer a sensible preset based on the current incident. Example objective: “Contain spread and preserve evidence.” Confirm with one fresh, challenge-bound step-up. No waiting for a second responder during a properly delegated declaration. If policy requires dual control at activation, honor it.
3. **Act immediately.** Open the live response view and notify on-call staff through independent configured channels. Show the commander, remaining time, impact versus cap, current hypothesis with evidence links, actions in flight, confirmed containment, outstanding decisions and coverage gaps. Brand the entire active session clearly. Isolated endpoints and unavailable services count as operational impact even when isolation succeeded.
4. **Take over or stop.** Let responders exclude a device, pause all new effects, revoke the session or explicitly renew within policy. Affected staff can see who is responding. Ending the emergency returns new work to normal approvals. Keep a read-only copy of the authorized scope available during and after the response. Recovery decisions remain visible until resolved.

Proposed pilot preset: one customer, selected sites, 30 minutes, five concurrent isolations and ten total devices affected. A larger customer can preconfigure a higher ceiling. Show what fraction of each service can go offline. Count limits across runs, retries, integrations and overlapping incidents. Keep a per-service minimum healthy capacity. A limit blocks only the relevant expansion and immediately requests a decision. The AI cannot raise it.

## What the responder authorizes

Build the confirmation from the exact policy and capability snapshot used to issue the grant. Show the customer, included population, exclusions, data collected and destination, evidence threshold, provider, concurrency, impact, time limits and forbidden actions. Keep the most disruptive effects visible without expanding a disclosure. If the snapshot changes before confirmation, invalidate the challenge and show the difference. Record a redacted receipt so the operator can compare real actions against what they approved.

The demonstration grants only two capabilities for 30 minutes. Breeze AI can read endpoint alerts, recent process activity and relevant event logs on the 48 eligible workstations and attach evidence to the incident. It can request Breeze Network Isolation on up to ten of those devices, five at a time, with fresh high-confidence evidence per device. No scripts, patches, restarts, file deletion, account changes, release or extension are delegated. Additional defensive actions belong to later phases.

**Two clocks.** Each simulated native isolation uses Breeze's 72-hour default. It can interrupt application, file share and update access while retaining management and allowed policy traffic. Stopping the mission, or reaching its 30-minute deadline, blocks new actions. Already submitted requests may finish. Track each episode's actual expiry, agent-confirmed enforcement, recovery state and owner. Alert before expiry and on unexpected early release. Keep recovery available independently of emergency authority. Do not assume a device remains isolated after its own deadline.

## How the AI responds

An incident commander authorizes a **mission**, without predicting every action in advance. Freeze the outer set of eligible device identities at activation. The AI can pursue new evidence anywhere in that set and add a newly implicated device to the response immediately. New enrollments and newly acquired sites are outside it. A move out of scope removes authority at once. Each action still has an exact target, typed parameters, evidence, reason, risk check, unique operation ID and expected result.

| Response | During the declared mission | Evidence and limits |
| --- | --- | --- |
| Investigate | Correlate alerts, inspect approved telemetry, collect bounded forensic evidence, update the incident | Respect data access and retention. Record collection source, timestamp and integrity. No secret export. |
| Interrupt spread | Request network isolation for an eligible device through the approved provider | Require fresh device-specific evidence, current provider mapping and a supported verification path. Protect the agent, responders, security controls and essential services. |
| Verify | Recheck containment and preserve evidence | Missing enforcement evidence pauses expansion and alerts the responder. Reconcile outstanding requests before any retry. |
| Escalate | Ask for an exception with the proposed effect, evidence, risk of waiting and fallback | Keep working on other eligible targets. Scope expansion, irreversible operations, secret-bearing tools, protection removal and existing four-eyes actions stay outside the grant. |
| Recover | Prepare a per-device handoff with persistent changes, owners and verification steps | Release isolation, restore quarantined data, rotate secrets and rebuild under ordinary recovery authority. Mission expiry does not release devices. Each native isolation has its own expiry. |

The emergency path replaces routine supervised approvals for eligible defensive effects. No global bypass flag. Access checks, hard denials, protected resources, kill switches, explicit customer exclusions and required assurance continue to apply. The AI can recommend regular patching through the ordinary workflow. Patch installation is unnecessary for containment.

### Example with no known vulnerability

At 14:02 a technician sees concurrent high-confidence detections at a customer. They declare an outbreak for 48 eligible workstations. Two protected servers are excluded. The AI requests containment of three confirmed endpoints concurrently and checks provider state. It observes another endpoint with matching evidence and acts without a fourth prompt. A protected server shows suspicious activity. The AI pages the server owner while continuing its investigation. The operator stops the mission. Four confirmed isolations remain, the server exception stays open and every unstarted action is fenced. The stop is complete. The investigation stays open.

### Rehearse the handoff

The linked walkthrough runs locally with fictional devices and no dispatch capability. Its report is a JSON snapshot of the demo, with synthetic UTC times, the authorization limits, per-device observations and a chronological event list. It contains no production evidence.

| Drill | Expected outcome |
| --- | --- |
| Declare, wait 15 seconds, then stop | Four verified workstations and one excluded server. The server has an owner and no isolation request. |
| Select **Simulate a missing isolation confirmation** before declaring | Two verified workstations. Workstation 18 remains unknown. Expansion pauses and the incident commander owns reconciliation. |
| Stop immediately | The original three detections remain unassessed. No isolation was requested. |
| Stop while the first three requests are pending | The handoff updates when their results arrive. No fourth request can start. |
| Pause and wait for expiry | Pausing does not extend the 30-minute deadline. No isolation is released by the mission timer. |

Use **Download report** to compare the evidence and event order with the screen. A second export after late results should show the new observations while preserving the original stop event.

## Implementation contract

**Separate lifecycles.** Keep the existing incident open as needed. A mission moves from prepared to active, then paused, stopped or expired. Resume requires current authority and fresh evaluation. Stop and expiry are terminal. A later declaration creates a new grant. An effect moves through proposed, denied or reserved, dispatched, observed and verified, failed or unknown. Make canceled-before-start distinct from in-flight.

**Admission.** Add dedicated declare, observe and stop permissions. Bind the assurance challenge to the acting user, organization, incident, scope digest, policy version, duration and requested decision. Require an interactive session, CSRF protection, a single-use nonce and an idempotency key. Reject mixed organizations and any incident/device mismatch even for a partner administrator. Serialize overlapping activations for the same customer. Use the intersection of live role, site and device rights, delegated policy, pinned mission, provider capability and typed tool permission. Only the dedicated declaration endpoint can issue emergency authority. Other chats, MCP callers, scheduled agents and ordinary automation retain their existing approvals.

**Release.** Add a dedicated decision source for eligible incident effects beside the existing supervised decision path. Validate the exact tool and action, including boolean variants such as explicit isolate versus release. Never accept an approval reference supplied by a model. Atomically reserve the impact budget and write the intent, evidence references, decision event and outbox before dispatch. Use the authenticated commander as the accountable authorizer and record the AI run and adapter as separate actors. Keep required user-owned release and MFA semantics. If a connector cannot honor them, expose it as unavailable.

**Revocation.** Check the grant generation, expiry, policy version, authorization, ownership, evidence freshness and budgets at reservation and final release. Serialize stop with dispatch claims. Abort unsent operations, including stale worker retries. Require online, short-lived, one-use claims for endpoint starts. No offline command backlog. An external API call already committed may finish after stop. Reconcile it visibly. No new writes on unknown state, unavailable authorization or missing durable audit. Enforce expiry using server time independently of the scheduler. Never depend on the AI to stop itself.

**Observation.** Store append-only, ordered events per organization with actor, time, decision basis, redacted effect, affected device, policy and mission revisions, operation and provider IDs, result and independent observation. Present a concise rationale and source evidence, never hidden reasoning. Stream updates with replay after disconnect. Mark stale views prominently. Monitor heartbeats, evidence age, action rate, isolations versus limits, service impact and unresolved outcomes. Pause expansion on health regressions, contradictory telemetry or lost visibility. Provide a stop endpoint independent of the model, queue and streaming UI, a second responder session and the existing global kill switch. Retain an exportable customer report and a time-stamped recovery checklist.

**Storage.** Extend `apps/api/src/db/schema/incidentResponse.ts` with separate org-scoped policy versions, missions, frozen targets, effect reservations and events. Use composite ownership constraints and forced RLS in the creating migration. Pin org and site again in workers and provider callbacks. Avoid raw evidence in public or cross-tenant records. Reuse incident evidence access rules. Web mutations use `runAction` and selected views use hash state.

## Build and prove in order

1. **Drill and live view.** Reuse `apps/web/src/pages/incidents/`, incident evidence and the timeline. Simulate a complete mission with zero dispatches. Test unauthorized, wrong-role, wrong-site and cross-org users, empty scope, invalid duration, replayed challenges, revoked roles, concurrent declarations and RLS as `breeze_app`.
2. **Authorization and stop.** Build on `apps/api/src/services/aiGuardrails.ts`, `actionIntents/` and `aiOperator/dispatchClaim.ts`. Retain ordinary decisions outside the mission. Test pause, stop, expiry, policy change, device movement, duplicate workers and in-flight ambiguity at every boundary. Prove zero new releases after the stop fence commits. Verify that stale telemetry and audit outage suspend new changes.
3. **Breeze Network Isolation.** On main (`9211196460`), `apps/api/src/services/aiToolsIncident.ts` routes network isolation through `networkIsolation/service.ts` and `startNetworkIsolation`. Reuse its incident binding, episode lifecycle, policy, management access and recovery checks. Main still pins minimum agent version to `999.0.0` in `packages/shared/src/utils/networkIsolation.ts` and disables activation in the Windows, Linux and macOS isolators. This walkthrough simulates a future eligible deployment. In production withhold the action until feature, partner, agent capability, readiness and recovery gates pass. Test revocation against both command delivery and heartbeat reconciliation. Fence unstarted work without canceling established episodes. Require verified episode state before counting success. Preserve the existing four-eyes AI release path outside the mission. A vendor connector such as SentinelOne requires separate explicit delegation. Never substitute providers silently.
4. **Adaptive response pilot.** Demonstrate the four-device example with an authorized test tenant, including a stopped in-flight command, a failed provider, missing evidence and a protected server. Measure declaration-to-first-action, declaration-to-verified-containment, notification lag, denied effects, impact and stop latency. Require complete event reconstruction and independent recovery rehearsal before expanding actions or customer scope.

## Review findings · 2026-12-14

Reviewed against main `9211196460`; every code reference above was checked there. Verdict: **revise before planning.** The safety model holds up: a frozen scope, a stop fence, separate clocks, release kept outside the grant. Five things have to change first.

1. **Reuse the autonomy machinery that already ships.** `actionIntents/policyDecide.ts` is already a decision source with no person in it, with an exposure budget (`aiUnattendedExposure.ts`, `exposureBudget.ts`) and kill-epoch pinning. AI Operator tasks already carry a deadline, a stop and a dispatch claim (`aiOperator/dispatchClaim.ts`). The Wisp autonomy ladder (#12956) adds qualified operations and suspension. A separate mission lifecycle, budget and fence would be a third copy of the same controls. See decision 1.
2. **Automated isolation is a stated non-goal of network isolation v1.** The #10088 spec (`../security/2026-10-25-network-isolation-containment-spec.md`, non-goals) rules out "automated isolation from alert/EDR rules" until the fail-safes have field time. Its OD15 denies isolation to unattended MCP principals. Outbreak Mode needs that ruling reversed on purpose. See decision 2.
3. **The first release cannot contain anything yet.** `NETWORK_ISOLATION_MIN_AGENT_VERSION` is `999.0.0` and activation is off in all three isolators. Until #10088 W07 lands and its rollout gates pass, a mission can investigate and hand off, nothing more. The plan must say which waves ship before that gate.
4. **Stop does not reach a queued command.** `startNetworkIsolation` queues the device command until the episode expiry, 72 hours by default. A request made at minute 29 for an offline device would be delivered after the mission ended. "No offline command backlog" needs a mission-bound delivery deadline, and stop and expiry must cancel undelivered commands on the server.
5. **The evidence gate must be deterministic.** The AI reads telemetry an attacker controls (process command lines, event logs) and then chooses isolation targets. A compromised host could steer isolation onto healthy devices up to the cap, or argue the AI out of acting. Qualification has to be a server-side rule over an approved provider's detections. The model chooses only among devices that already qualify. See decision 7.

Contract gaps to close in the revision:

- **Policy level and home.** The emergency response policy is a configuration table, so partner-wide first applies: a partner default with an org override, or a stated reason for org only. Containment settings already resolve through the `containment` configuration-policy feature, and a second home breaks settings rule 1. State the home, level, resolver and before/after count (rule 9).
- **Permissions.** Declare, observe and stop need entries in `packages/shared/src/constants/permissions.ts`, a grant migration for the built-in roles and a place in the role editor. Incidents use `alerts:read` and `alerts:write` today. Isolation uses `devices:execute` with MFA.
- **Five new tables.** Each needs its place in the cascade-delete order, an org-merge policy (what happens to an active mission during a merge), an export-policy class (`excludedOpen` for the JSON snapshots), the device lists, and an org-move disposition for frozen targets and reservations. The event stream needs a retention class (#11586).
- **What exists today.** An incident is org-scoped with no site column. Isolation refuses a device that is not in `incidents.affectedDevices`, so adding a newly implicated device means appending to that list first. The step-up to bind to is `services/mfaStepUpGrant.ts`. The only kill switch is platform-wide (`ai_kill_state`); there is no partner or org stop.
- **Limits.** `execute_containment` is rate-limited to 5 per 600 seconds. The pilot preset asks for ten devices in 30 minutes, five at a time.
- **Web.** Device rows in the live view mount `DeviceListView`. "Eligible sites and device classes" should be a device-group reference.
- **Undefined terms.** "Customer console", "device classes", "service" and "per-service minimum healthy capacity" have no model in the code. "Contradictory telemetry" and "lost visibility" need thresholds.

The walkthrough is self-contained: its content security policy is `default-src 'none'`, it makes no network request and its customers are synthetic. Its logic matches the five drills. The expiry drill needs a real 30-minute wait.

## Open Decisions

Owner calls. Each carries a recommendation; none is settled.

1. **Mechanism.** (a) A standalone mission grant, as written. (b) An AI Operator task with a time-boxed `incident_mission` authorization in `policyDecide`. (c) A time-boxed level on the Wisp ladder. **Recommend (b):** it reuses the claim, budget, kill epoch and suspension that already ship.
2. **Reversing "no automated isolation" (#10088).** (a) Allow it now, behind the caps. (b) Allow it after network isolation has cleared canary and an agreed period in the field. (c) Keep isolation supervised and ship fast batch approval for an incident instead. **Recommend (b), and measure (c) first:** per-action approval may not be the bottleneck.
3. **Policy level.** (a) Org only. (b) Partner default with an org override. **Recommend (b).**
4. **Who may declare.** (a) MSP responders only. (b) Customer administrators only. (c) Either, with customer opt-in for MSP declaration. **Recommend (c), MSP by default.**
5. **An outbreak across several customers.** (a) One org per mission, declared one at a time. (b) A partner-wide mission. (c) Single-org missions launched together from one MSP screen. **Recommend (c):** it keeps the per-org grant and the RLS boundary.
6. **Isolation lifetime under a mission.** (a) The 72-hour default. (b) A shorter mission default that a person can renew. **Recommend (b):** it limits the cost of a false positive. Not measured.
7. **Evidence gate.** (a) Model judgment. (b) A deterministic rule over approved provider detections. **Recommend (b).**
8. **Availability.** (a) Hosted first. (b) Hosted and self-hosted together. **Recommend (a).**
9. **Tenant-level stop.** (a) Rely on the platform kill switch. (b) Add a partner and org AI stop. **Recommend (b):** a platform-admin switch is not a customer control.
