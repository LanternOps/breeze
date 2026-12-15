---
issue: 14108
spec: docs/superpowers/specs/ai-mcp/2026-12-14-outbreak-mode-design.md
status: plan-drafted, awaiting owner approval
---

# Outbreak Mode — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** An incident commander can declare a short, single-organization AI response on an incident
with one step-up. The AI investigates a frozen device set unattended and files isolation requests
that a person approves in one batch. A stop, the deadline, a tenant AI stop or an org merge fences
new effects and cancels every isolation command that has not reached its device. A later, gated
increment lets the mission decide isolation itself.

**Architecture:** A mission is an AI Operator task (new recipe `incident_containment`) plus one
`incident_missions` authorization row and the frozen `ai_operator_task_targets` set, written in one
admission transaction. Isolation requests are ordinary supervised, task-linked action intents, so
the existing dispatch claim is the fence. Policy lives in a new emergency response section of the
`containment` configuration policy, resolved per organization. A new `ai_tenant_stops` table adds a
partner and an organization AI stop, read wherever the platform kill state is read. The mission
decision (`policyDecide` branch) is a separate wave behind an owner gate.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod validators in
`packages/shared`, BullMQ, Astro + React islands, Vitest (unit, integration, jsdom), Playwright.

**Spec:** `docs/superpowers/specs/ai-mcp/2026-12-14-outbreak-mode-design.md` (owner-approved
2026-12-14; tracking issue #14108). Section names below refer to it.

**Written against:** branch `outbreak-mode` at `3d22c07ddd` (main `acd3b77e15` plus doc commits).
Re-check every `path:line` before editing; lines drift.

**Evidence labels.** **verified**: the plan author read the code at that revision. **not checked**:
an assumption the wave must confirm before relying on it (a "premise check" step). Line numbers are
given only where the author read them.

**Read before any wave:** `CLAUDE.md`, `docs/agents/tenancy-rls.md`, `docs/agents/testing.md`,
`apps/api/migrations/README.md` (waves with a migration slot), `docs/agents/settings.md` (W01a,
W01c), `docs/agents/ui-coherence.md` and `apps/web/DESIGN.md` (web waves).

## Global Constraints

- **Feature flag off by default.** Nothing user-visible exists unless `outbreakModeEnabledForPartner`
  (C11) is true. Every wave leaves `main` releasable with the flag off. Self-hosted stays off: the
  flag requires `isHosted()`.
- **One mechanism.** No mission lifecycle outside the Operator task. No global bypass flag. No second
  place configures containment (settings rule 1).
- **The model never qualifies a device, picks a provider, an isolation lifetime, an allowlist entry,
  a cap, a deadline or a policy.** Server code decides each; a test pins each.
- **Release from isolation is never delegated.** `release_containment` stays four-eyes
  (`services/aiGuardrails.ts:925-931`, verified). `MCP_UNATTENDED_TIER3_PRINCIPALS` stays denied
  isolation.
- **Pilot preset numbers are the spec's, not new ones:** one organization, one eligible group, 30
  minutes, five concurrent isolations, ten total. `execute_containment` keeps its tool limit of 5 calls
  per 600 s (`services/aiToolRateLimits.ts:194`, verified), raised only by the organization's
  multiplier (integer 1–10).
- **Isolation lifetime under a mission:** policy field, 1 to 72 hours, proposed default 24 (not
  measured). The 72-hour default stays for isolation outside a mission.
- **Request path** under `withDbAccessContext`. A caught query failure is isolated with
  `withDbTransaction`, catch outside it, never inside a `Promise.all`.
- **Tenancy:** RLS enabled + forced + policies in the creating migration; every registration named
  in the wave, grepped, not judged (`docs/agents/tenancy-rls.md`).
- **Web:** mutations through `runAction`; transient state in `window.location.hash`
  (`lib/useHashState.ts`); overlays are `Dialog` and `ConfirmDialog`; tabs are `OverflowTabs`; device
  rows mount `DeviceListView`; dates through `lib/dateTimeFormat.ts`; every interactive element has a
  `data-testid`.
- **Locales:** 8 locale directories exist in `apps/web/src/locales` (verified: `de-DE en es-419 fr-CA
  fr-FR it-IT pt-BR tr-TR`). Every new `en` key lands in all 8. New error codes go in
  `packages/shared/src/constants/errorCodes.ts` and every locale's `errors.json`.
- **Public repository:** no customer, person or company names, hosts, IPs or regions in code, tests,
  commits or PR bodies. No list of weaknesses in shipped code.
- **Heavy commands** run through `scripts/dev/heavy -- <command>` (exit 75 = retry later), except
  `pnpm pre-pr`, which queues itself.
- After the last commit of an API wave, run the **whole** API unit suite (`cd apps/api && npx vitest
  run`): `orgMerge.test.ts` reds only in a full run.

## Review Focus

Inputs the spec implies that a happy-path test does not reach. Each has a test in the task named.

1. **A stop that commits while an isolation command is queued for an offline device**, filed in the
   last second before the stop. Zero deliveries after the commit: the command is `cancelled`, the
   episode takes `not_delivered`, and the next heartbeat carries desired state `released`. (W03b
   Task 2)
2. **A partner-wide eligible group whose members span several organizations, and a device moved to
   another organization mid-mission.** Only the mission organization's members are frozen; the moved
   device's target detaches and no claim for it can win. (W02a Task 4, W03a Task 5)
3. **Detections that must not qualify:** an unapproved provider, severity `unknown` or below the
   minimum, status `unknown`, outside the freshness window, tombstoned (`detached_at`), unlinked
   (`device_detached_at`), another organization's row, or a protected device. And a stale feed:
   connection not `connected`, last sync `error`, sync older than the window. None qualifies; a stale
   feed pauses the mission. (W03a Tasks 2–3)
4. **Two declarations for one organization at once:** a double click with two idempotency keys, two
   partner users, and a multi-organization declaration overlapping a single one. Exactly one mission;
   the others get 409 naming it. (W02b Task 4)
5. **Authority that changes mid-mission:** the commander's role revoked, the commander deleted, the
   policy edited (revision moves), a tenant stop engaged then cleared. No new request is filed after
   the change; resume needs a person with current authority; a cleared stop does not resume anything
   on its own. (W03b Task 4, W01b Task 5)

---

## Decisions for plan approval

The spec's five open questions, with the default this plan takes, and what changes if the owner
overrules it. Then the questions the plan could not settle.

| # | Question | Default taken | If overruled |
|---|---|---|---|
| D1 | Evidence rule defaults (minimum severity, freshness window, verification window) | Spec's (b) for the pilot: required fields with **no default**; a section cannot be enabled without them. (c), defaults from pilot data, is a later wave. | (a) fixed defaults: W01a adds `.default()` to three fields in C1; the owner supplies the numbers. |
| D2 | Legacy provider feeds (`s1_threats`, `huntress_incidents`) | (a): only `edr_detections` qualifies a device. | (b): W03a gains one task, an adapter per legacy table into C8's input; C8 gains a `source` field. |
| D3 | Vendor EDR isolation in the automated increment | (a): W04a covers Breeze Network Isolation only; `edr_endpoint_action` isolate stays batch-approved. | (b): W04a adds a per-provider delegation field to C1 and a second mission-only key; needs its own gate evidence. |
| D4 | Agent mode under a mission | (b): mission decisions require the mission's agent `enabled` and mode not `off`; the declaration is the authority and the stops are the brake. | (a): W04a requires mode `act`; W02b's preview lists a non-`act` agent as a missing prerequisite for decision mode only. |
| D5 | What unlocks increment 4 | Owner sets the field period at #10088 canary exit from its failure and dead-man rates; W04a proceeds when approval wait is the largest segment of qualify-to-verified time across pilot missions (C10 `approvalWaitIsLargestSegment`). Gate G1. | A different threshold changes only G1's checklist. |

**New questions (could not be settled from the spec and the code):**

- **N1. Which AI agent runs a mission.** `admitTask` needs an `agentId` and caps the deadline by that
  agent's policy (`services/aiOperator/taskService.ts:426-455`, verified). Recipes map to an agent kind
  in `RECIPE_AGENT_KINDS` (`services/aiOperator/recipeReadiness.ts:67`, verified: `service_recovery →
  triage`). **Recommend** the organization's effective `triage` agent, which must be enabled and allow
  the mission's read tools and `execute_containment`; the dialog lists anything missing. Alternative: a
  new agent kind, which changes `AI_AGENT_KINDS` and the agent settings UI.
- **N2. Frozen set size.** Admission refuses a task whose target count exceeds the agent policy's
  `taskMaxActiveTargets` (`services/aiOperator/taskLimits.ts:110-118`, verified), default 1 and
  validator maximum 100 (`packages/shared/src/types/aiAgents.ts:412`,
  `packages/shared/src/validators/aiAgents.ts:167`, verified). The spec compares that limit to the
  concurrency cap, not the frozen set. **Recommend:** for `incident_containment` only, admission
  checks `taskMaxActiveTargets ≥ concurrencyCap`, and the frozen set is bounded separately by
  `BULK_COMMAND_MAX_DEVICES` (500, `routes/devices/schemas.ts:419`, verified). Owner: confirm the
  bound or name another.
- **N3. Dual control and the clock.** **Recommend** the deadline runs from the declaration, so the
  expiry the first responder saw and bound into the step-up is exact; time spent waiting for the
  second responder is lost.
- **N4. Who gets the tenant AI stop first.** **Recommend:** the read points honor an engaged stop
  everywhere from W01b; the engage and clear controls ship behind the same rollout as the feature.
  Alternative: the control ships to every tenant at once (it only removes AI authority).
- **N5. Does renewing a mission take a step-up?** The spec allows renewal within policy and requires
  a step-up to widen the policy. **Recommend** renewal takes a fresh `incident_mission_declare` grant
  bound to the mission and the new deadline (C7). Alternative: `incident_response:declare` alone.

## Spec deviations found in the code

Stated plainly; each is handled by the task named.

1. **Deadline jitter.** Admission spreads every task deadline by ±10%
   (`taskService.ts:495-502`, verified), so a mission would not expire at the time the dialog showed.
   W02a passes `jitter: () => 1` for `incident_containment`.
2. **Frozen set vs `taskMaxActiveTargets`.** See N2. W02a changes the check for this recipe only.
3. **Cancelling a command does not apply `not_delivered`.** The cancel hook for an isolation episode
   journals `isolate_command_cancelled` and keeps the heartbeat's desired state
   (`services/commandCancelPropagation.ts:346-352`, verified). Today only the sweeper applies
   `not_delivered`, after the episode's expiry plus a grace (`jobs/networkIsolationSweeper.ts:57-80`,
   verified). W03b applies `not_delivered` itself, under `withEpisodeLock`, in the stop transaction.
4. **No way to pass a delivery deadline.** `queue()` derives `deliverWithinMs` from the isolation's
   `expiresAt`, capped at the standard TTL (`services/networkIsolation/service.ts:106-111`, verified).
   W03b adds `opts.deliverBy` to `startNetworkIsolation`.
5. **No task stop or pause endpoint exists.** `TASK_TRANSITIONS` defines the arms
   (`services/aiOperator/taskTransitions.ts:95-133`, verified), and the only writer of `stopping`
   outside the coordinator is the org-merge fence (`services/orgMergeCustomExecutors.ts:325`,
   verified). W03b adds a mission control service modeled on the fence.
6. **Operator effects today come from plan approval.** `planApproval.ts` mints one four-eyes
   `operator_plan` intent and children `decided_via = 'plan_approval'` (header, verified). Mission
   requests are individual supervised, agent-originated intents, which `decideApprovalBatch` can
   batch. W03a Task 1 is a premise check that a task-linked reasoning run can file such an intent with
   `task_id` and an operation key outside plan approval; if not, stop and amend the plan.
7. **Expiry settles as `failed` today.** A running task past its deadline with nothing in flight
   settles `failed` (`services/aiOperator/taskCoordinator.ts:855-894`, verified); a stop with an
   effect in flight settles `handed_off` (`:1006-1014`, verified). W03b drives mission expiry through
   the stop path (`stopping` → `settle_expired`). A stop with an effect in flight ends `handed_off`,
   not `cancelled`; the plan keeps that shipped rule.
8. **Pinning the tenant stop epoch needs one column** on `action_intents`, an org-cascade table. The
   spec says no column is added to such a table. W01b adds `policy_tenant_stop_epoch` (bigint,
   export `included`), next to `policy_kill_epoch` (`db/schema/actionIntents.ts:563`, verified).
9. **The dispatch claim checks only the task-level target detach** (`dispatchClaim.ts:137-139`,
   verified). A mission's per-device detach and exclusion live on `ai_operator_task_targets`. W03a
   adds a mission predicate to the claim.
10. **The guardrail kill check is process-wide and synchronous** (`services/aiGuardrails.ts`
    `checkAgentGuardrails`, `opts.killState` seam, verified). W01b passes the tenant stop the same
    way, as `opts.tenantStop`, from callers that read it.

---

## Waves

Every wave is based on `main` and targets `main`; none is stacked. "Depends on" means merged first,
unless it says "contract only". A part that builds against an unmerged contract copies the file
verbatim from the owning branch (`git show origin/<branch>:<path>`).

| Wave | Title | Area | Depends on | Tier | Migration | Owner gate |
|---|---|---|---|---|---|---|
| W00 | Rollout flag and availability endpoint | API | — | sonnet | no | no |
| W01a | Emergency response policy section and resolver | API + shared | W00 | opus | no | no |
| W01b | Incident response permissions and tenant AI stop | API + shared | W00 | opus | yes (2) | no |
| W01c | Containment tab section and tenant stop control | web | W01a, W01b (contract only; merges after both) | sonnet | no | no |
| W02a | Mission table, recipe and admission | API + shared | W01a, W01b | opus | yes | no |
| W02b | Declaration: preview, step-up, declare, drill, reads | API + shared | W02a (cherry-pick its schema commit; merges after) | opus | no | no |
| W02c | Declare dialogs and incidents list column | web | W02b (contract only) | sonnet | no | no |
| W02d | Response tab (read view) and header indicator | web | W02b (contract only) | sonnet | no | no |
| W03a | Evidence rule, qualification, mission requests, pauses | API + shared | W02a, W02b | opus | no | no |
| W03b | Stop fence: stop, pause, resume, exclude, renew, expiry, merge | API | W02a, W02b | opus | no | no |
| W03c | Batch approval, measurement, handoff report | API | W03a; merges after W03b | opus | no | no |
| W03d | Live Response tab and controls | web | W03a–W03c (contract only) | sonnet | no | no |
| W03e | Docs for the first release | docs | W03d | sonnet | no | no |
| G1 | Gate: mission decision | owner | #10088 W07, its canary, field period, C10 result | — | — | **yes** |
| W04a | Mission decision for isolation | API | G1, W03a–c | opus | yes | **yes (G1)** |
| W04b | Decision mode in the UI | web | W04a (contract only) | sonnet | no | **yes (G1)** |
| W04c | Docs for the automated increment | docs | W04b | sonnet | no | **yes (G1)** |
| O-pilot | Pilot on an authorized test tenant | operator | W04a–c deployed | — | — | yes |

Spec increment mapping: 1 → W00, W01a–c; 2 → W02a–d; 3 → W03a–e; 4 → G1, W04a–c; 5 → O-pilot.
Increments 1–3 ship before the #10088 gate. Increment 4 is gated.

Branches: `feature/14108-outbreak-mode/wave-<sub-issue#>`. PR body: `Closes #<sub-issue#>`.

### Shared-file overlaps between parallel waves

- W01a and W01b each add one `StepUpOperation` (`services/mfaStepUpGrant.ts`, `routes/auth/schemas.ts`,
  `routes/auth/mfa.ts`). Adjacent-line additions; the second to merge rebases.
- W03b and W03c each mount a sub-router in `routes/incidentMissions/index.ts` (one line each). W03c
  merges after W03b.
- W02c (header action) and W02d (tab strip) both edit `IncidentDetailPage.tsx` in different regions.
  W02d merges first; W02c rebases.
- W01b and #14109 (critical patch alerts, planned in parallel) may both edit
  `packages/shared/src/constants/permissions.ts`, `db/seed.ts` and `errorCodes.ts`. Rebase, never
  reorder existing entries.

## Sequencing and gates

1. **Queue behind in-flight registered features** (owner rule of 2026-10-25). Registering this
   feature does not start W00 while registered features still have open waves the owner has not
   parked. In-flight work this plan touches or waits on:

   | Work | State found 2026-12-14 (`gh`) | Why it matters |
   |---|---|---|
   | #10088 network isolation | open. W01–W06, W08–W13, W16, W17 closed. **W07 #10095 open** (activation: capability 1, version-gate pin). W14 #10102 open. **W15 #10103 open** (dead-man) | Until W07, a mission's Breeze isolation requests are refused with the feature's own codes (`NETWORK_ISOLATION_MIN_AGENT_VERSION` sentinel). G1 depends on W07 and its canary. |
   | #12956 Wisp autonomy ladder | open. W01–W04, W06–W08 closed. **W05 #12973 "Full auto" open** | Likely edits `policyDecide.ts` and `agentReleaseAuthority.ts` (not checked), which W01b and W04a also edit. Whoever merges second rebases. |
   | #11586 retention | open. W00 closed; W01–W06 open | Mission tables are low volume and are not registered for retention. No wave here touches #11586. |
   | #14109 critical patch alerts | spec approved, plan written in parallel | Independent feature; shared files above. |

2. **W00 first** (small). Then **W01a ∥ W01b**. **W01c** builds against C1, C3, C4 at once and merges
   after both.
3. **W02a** after W01a and W01b merge (it reads the resolver and the permissions). **W02b** starts
   from W02a's schema commit and merges after W02a. **W02c ∥ W02d** build against C7 at once.
4. **W03a ∥ W03b** after W02a and W02b merge. **W03c** after W03a, merging after W03b. **W03d** builds
   against C8–C10 and merges last. **W03e** after W03d.
5. **G1 is an owner gate.** W04a starts only when the owner records, on #14108: #10088 W07 merged and
   released; its canary passed; the owner-set field period elapsed (D5); and C10 measurements from
   first-release missions show approval wait as the largest segment of qualify-to-verified time.
   Without that, increment 4 does not start, and the feature stays at batch approval.
6. `pnpm test` runs no RLS or integration suite. Waves with a table or a tenancy change run their
   named integration files on `pnpm test-stack up`, then `pnpm test-stack down`.
7. A plain sibling-based PR gets no CI (`ci.yml` triggers on `pull_request: branches: [main]`).
   Every wave here is based on `main`; if one is ever based on a sibling, dispatch
   `gh workflow run CI --ref <branch>`.

## Operator steps (not fixer tasks)

| Id | When | What | Output |
|---|---|---|---|
| O1 | W02a–W02d deployed on hosted | Set `OUTBREAK_MODE_ROLLOUT=canary` and `OUTBREAK_MODE_PARTNER_IDS=<our own partner>` on the hosted deployments. Confirm `AI_OPERATOR_TASKS_ENABLED` and `BREEZE_AI_AGENTS_ENABLED` there (not checked). | #14108 comment: flag state, no partner names |
| O2 | O1 done | Run the spec's five drills as no-write drill missions on our own tenant; compare the downloaded report with the screen. | #14108 comment: pass or fail per drill |
| O3 | W03a–W03d deployed | Add one canary partner who asked for it (authorized). Investigate-only missions with batch approval. Collect C10 per mission. | #14108 comment: numbers only |
| O4 | Before G1 | Evidence pack for G1: #10088 W07 release, canary result, field period, C10 summary across missions. | owner decision on #14108 |
| O5 | W04a–W04c deployed, G1 passed | **Pilot** (spec increment 5) on an authorized test tenant: the four-device example, a stopped in-flight command, a failed provider, missing evidence, a protected server. Measure declaration-to-first-action, declaration-to-verified-containment, notification lag, denied effects, impact and stop latency. Require complete event reconstruction from the report and an independent recovery rehearsal. | #14108 comment; owner decides any expansion |
| O6 | After O5 | Self-hosted availability decision (spec decision 8). | owner |

## Migration slots

Newest committed migration at `3d22c07ddd`: `2027-02-19-120000-policy-predicate-canary-tables-2.sql`,
after `2027-02-19-110000-ai-agents-tool-capabilities-chosen.sql` (verified; plain `ls | tail -5` also
shows the `optional/` and `preflight/` directories and `README.md`).

| Wave | Slot |
|---|---|
| W01b | `2027-02-20-100000-incident-response-permissions.sql` |
| W01b | `2027-02-20-100100-ai-tenant-stops.sql` |
| W02a | `2027-02-20-110000-incident-missions.sql` |
| W04a | `2027-02-20-120000-incident-mission-exposure-source.sql` |

Rules for every slot: re-check the newest name on `origin/main` before enqueue and rename to sort after
it (W04a will certainly need this); idempotent (`IF NOT EXISTS`, `DO $$` guards, `pg_policies` checks);
no inner `BEGIN;`/`COMMIT;`; any row write starts with `SELECT set_config('breeze.scope', 'system',
true);`; then `pnpm db:check-drift` and `cd apps/api && npx vitest run src/db/autoMigrate.test.ts
src/db/migrationRlsScope.test.ts`.

---

## Contracts between waves

A wave's implementer sees only their own wave. These names and shapes are shared; a wave that changes
one updates it here in the same PR. Types and signatures, not implementations.

### C1. Emergency response section (W01a, `packages/shared/src/validators/containmentPolicy.ts`)

`containmentInlineSettingsSchema` (strict, `version: 1`) gains one optional key with **no default**,
so a stored policy without it parses to the same object as today:

```ts
export const emergencyResponseSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  eligibleDeviceGroupId: z.string().uuid(),
  protectedDeviceGroupIds: z.array(z.string().uuid()).default([]),
  approvedProviders: z.array(z.string().min(1).max(30)).min(1),  // EDR adapter keys; the API checks the registry
  minSeverity: z.enum(['critical', 'high', 'medium', 'low']),     // D1: required, no default
  evidenceFreshnessMinutes: z.number().int().min(1),              // D1: required, no default
  verificationMinutes: z.number().int().min(1),                   // D1: required, no default
  concurrencyCap: z.number().int().min(1),
  totalCap: z.number().int().min(1),
  missionDurationCeilingMinutes: z.number().int().min(1),
  missionIsolationLifetimeHours: z.number().int().min(1).max(72).default(24),
  dualControl: z.boolean().default(false),
  recoveryContactUserIds: z.array(z.string().uuid()).default([]),
  declaringUserIds: z.array(z.string().uuid()).optional(),        // organization-owned override only
}).superRefine(/* totalCap >= concurrencyCap; verificationMinutes <= missionDurationCeilingMinutes */);

// in containmentInlineSettingsSchema:
emergencyResponse: emergencyResponseSettingsSchema.optional(),

export type EmergencyResponseSettings = z.infer<typeof emergencyResponseSettingsSchema>;

/** True when `next` grants more than `prev`: section enabled, eligible group changed, a protected
 *  group removed, a provider added, minSeverity lowered, freshness or verification window longer,
 *  either cap higher, ceiling longer, isolation lifetime longer, dual control turned off, a declaring
 *  user added. Pure. */
export function isEmergencyResponseWidening(
  prev: EmergencyResponseSettings | undefined,
  next: EmergencyResponseSettings | undefined,
): boolean;
```

Array upper bounds: reuse an existing config-policy array cap if `featureLinks.ts` has one (not
checked); otherwise W01a asks in its PR rather than inventing one. `ContainmentInlineSettings` keeps
its name; the device-level `ContainmentPolicy` type omits `emergencyResponse`.

### C2. Resolver (W01a, `apps/api/src/services/featureConfigResolver.ts`)

```ts
export interface EmergencyResponsePolicy {
  settings: EmergencyResponseSettings;           // enabled === true here; otherwise the resolver returns null
  revision: string;                              // 'er1:' + sha256 of the parsed section, 32 hex
  level: 'partner' | 'organization';
  ownerScope: 'partner' | 'organization';        // who owns the winning policy
  sourcePolicyId: string;
  featureLinkId: string;
}
/** Partner- and organization-level containment assignments only; organization wins. Device, site and
 *  group assignments are ignored. Invalid stored section or a disabled section → null (no mission). */
export async function resolveEmergencyResponsePolicy(orgId: string): Promise<EmergencyResponsePolicy | null>;
```

`containmentRevision` (`featureConfigResolver.ts:4153`, verified) hashes the network fields only,
explicitly omitting `emergencyResponse`, so editing the section never changes a device's revision.

### C3. Tenant AI stop (W01b)

DDL sketch (`2027-02-20-100100-ai-tenant-stops.sql`):

```sql
CREATE TABLE IF NOT EXISTS ai_tenant_stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NULL REFERENCES organizations(id), partner_id uuid NULL REFERENCES partners(id),
  engaged boolean NOT NULL DEFAULT false,
  epoch bigint NOT NULL DEFAULT 0,               -- bumped on every engage and clear
  engaged_at timestamptz NULL, engaged_by_user_id uuid NULL,   -- user ids: typed references, no FK
  reason varchar(500) NULL,
  cleared_at timestamptz NULL, cleared_by_user_id uuid NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_tenant_stops_one_owner_chk CHECK ((org_id IS NULL) <> (partner_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_tenant_stops_org_uq ON ai_tenant_stops (org_id) WHERE org_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ai_tenant_stops_partner_uq ON ai_tenant_stops (partner_id) WHERE partner_id IS NOT NULL;
ALTER TABLE ai_tenant_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_tenant_stops FORCE ROW LEVEL SECURITY;
-- one FOR ALL policy: system OR breeze_has_org_access(org_id) OR breeze_has_partner_access(partner_id)
-- one additive FOR SELECT policy: org_id IS NULL AND partner_id = public.breeze_current_partner_id()
--   (template: 2026-10-05-110000-config-policy-partner-wide-select.sql)
ALTER TABLE action_intents ADD COLUMN IF NOT EXISTS policy_tenant_stop_epoch bigint;
```

Service (`apps/api/src/services/aiTenantStop.ts`, create):

```ts
export interface AiTenantStopSnapshot {
  stopped: boolean;
  source: 'partner' | 'organization' | null;
  /** partnerEpoch + orgEpoch. Both only grow, so an unchanged sum means neither changed. */
  epoch: number;
}
export async function readAiTenantStop(orgId: string): Promise<AiTenantStopSnapshot>; // TTL cache per org, fail closed on read error
export async function engageAiTenantStop(input: { level: 'partner' | 'organization'; ownerId: string; userId: string; reason: string }): Promise<AiTenantStopSnapshot>;
export async function clearAiTenantStop(input: { level: 'partner' | 'organization'; ownerId: string; userId: string }): Promise<AiTenantStopSnapshot>;
```

Routes (`apps/api/src/routes/aiTenantStops.ts`, create; mounted under `/api/v1`):
`GET /ai/tenant-stop?orgId=` → `{ organization: Row | null, partner: Row | null, effective: AiTenantStopSnapshot }`;
`POST /ai/tenant-stop/engage { level, orgId?, reason }` needs `incident_response:stop` at that level;
`POST /ai/tenant-stop/clear { level, orgId?, stepUpGrant }` needs `ai_agents:write` and a step-up for
`StepUpOperation 'ai_tenant_stop_clear'`, digest over `{ level, ownerId, epoch }`. An organization user
cannot clear or engage a partner stop (403).

### C4. Permissions (W01b, `packages/shared/src/constants/permissions.ts`)

```ts
INCIDENT_RESPONSE_DECLARE: { resource: 'incident_response', action: 'declare' },
INCIDENT_RESPONSE_OBSERVE: { resource: 'incident_response', action: 'observe' },
INCIDENT_RESPONSE_STOP:    { resource: 'incident_response', action: 'stop' },
```

Built-in role grants: Partner Technician declare, observe, stop; Partner Viewer observe; Org Admin
declare, observe, stop; Org Technician observe. Partner Admin matches through `*:*`. Observing a
mission also needs `alerts:read`. Declaring also needs `devices:execute`. An organization-scope user
may declare only when the organization-owned override names them in `declaringUserIds`.

### C5. `incident_missions` (W02a)

DDL sketch (`2027-02-20-110000-incident-missions.sql`):

```sql
CREATE TABLE IF NOT EXISTS incident_missions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  task_id uuid NOT NULL,
  incident_id uuid NULL REFERENCES incidents(id) ON DELETE SET NULL, -- same-org checked at declaration
  commander_user_id uuid NOT NULL,       -- user ids: typed references, no FK (ai_operator_task_events precedent)
  drill boolean NOT NULL DEFAULT false, dual_control boolean NOT NULL,
  decision_mode text NOT NULL CHECK (decision_mode IN ('batch_approval', 'mission_decides')),
  second_confirmed_by_user_id uuid NULL, second_confirmed_at timestamptz NULL,
  policy_source_policy_id uuid NOT NULL, policy_feature_link_id uuid NOT NULL,
  policy_revision text NOT NULL,         -- C2 revision
  snapshot_digest text NOT NULL,         -- C7 digest
  step_up_resource_digest text NOT NULL, -- never the grant id
  eligible_group_id uuid NOT NULL,
  eligible_count integer NOT NULL CHECK (eligible_count >= 0),
  protected_count integer NOT NULL CHECK (protected_count >= 0),
  concurrency_cap integer NOT NULL CHECK (concurrency_cap >= 1),
  total_cap integer NOT NULL CHECK (total_cap >= concurrency_cap),
  isolation_lifetime_hours integer NOT NULL CHECK (isolation_lifetime_hours BETWEEN 1 AND 72),
  min_severity text NOT NULL, evidence_freshness_minutes integer NOT NULL, verification_minutes integer NOT NULL,
  declared_deadline_at timestamptz NOT NULL, declared_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz NULL, ended_by_user_id uuid NULL,
  end_reason text NULL CHECK (end_reason IN ('stopped', 'expired', 'tenant_stop', 'platform_kill',
                                             'org_merge', 'handed_off', 'admission_refused')),
  receipt jsonb NOT NULL,                -- providers, protected group ids, forbidden actions, capability snapshot
  CONSTRAINT incident_missions_task_uq UNIQUE (task_id),
  CONSTRAINT incident_missions_task_org_fk FOREIGN KEY (task_id, org_id)
    REFERENCES ai_operator_tasks (id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);
CREATE UNIQUE INDEX IF NOT EXISTS incident_missions_one_live_per_org
  ON incident_missions (org_id) WHERE ended_at IS NULL;
-- RLS enabled + forced; one FOR ALL policy:
--   breeze_current_scope() = 'system' OR breeze_has_org_access(org_id)
-- BEFORE UPDATE trigger: only ended_at/end_reason/ended_by_user_id (from NULL),
--   second_confirmed_* (from NULL) and incident_id (to NULL) may change.
-- ai_operator_task_events_event_type_chk is dropped and re-added with C6's types
--   (precedent: 2026-10-26-170100-ai-operator-human-work-links.sql).
```

Tenancy shape 1 (`org_id NOT NULL`; justification: authority is per organization, spec decision 5).
Every path that ends a mission sets `ended_at`, so the partial unique index is the database's
one-live-mission rule; W02b's per-organization advisory lock is the application's. A live drill
counts: a real declaration gets 409 naming the drill, and the responder stops it first (one click).

Drizzle: `apps/api/src/db/schema/incidentMissions.ts` (create), exported from the schema index.

### C6. Mission event types (W02a, `db/schema/aiOperatorTaskGraph.ts` `AI_OPERATOR_TASK_EVENT_TYPES`)

Added in one migration so W03 and W04 need none: `mission_declared`, `mission_confirmed`,
`mission_target_qualified`, `mission_isolation_requested`, `mission_isolation_decided`,
`mission_isolation_verified`, `mission_paused`, `mission_pause_acknowledged`, `mission_resumed`,
`mission_target_excluded`, `mission_renewed`, `mission_cap_reached`, `mission_stopped`,
`mission_cancelled_before_delivery`.

`detail` stays bounded text (the table has no jsonb, by design). Format in
`packages/shared/src/types/incidentMission.ts`:

```ts
export interface MissionEventDetail {
  basis?: 'qualified' | 'model_judgment' | 'cap' | 'tool_limit' | 'lost_visibility'
        | 'contradiction' | 'verification_timeout' | 'policy_changed' | 'authority_lost' | 'user';
  deviceId?: string; detectionIds?: string[]; providerKeys?: string[]; policyRevision?: string;
  intentId?: string; operationKey?: string; commandId?: string; isolationId?: string;
  batchId?: string; batchSize?: number;
  result?: string;                 // short code, never vendor text
}
export function encodeMissionEventDetail(d: MissionEventDetail): string;   // stable key order, within appendTaskEvent's bound
export function decodeMissionEventDetail(s: string | null): MissionEventDetail;
```

### C7. Declaration (W02b)

**Preview** `POST /incident-missions/preview` (interactive session; `incident_response:declare`,
`devices:execute`):

```ts
interface MissionPreviewRequest {
  orgId: string;
  incidentId?: string;            // XOR newIncident
  newIncident?: { title: string; severity: IncidentSeverity };  // the incidents table's own severity type
  objective: string;              // bounded like incidents.summary (not checked)
  durationMinutes: number;        // ≤ policy ceiling, and ≤ the agent's taskDeadlineHours
  drill: boolean;
}
interface MissionPreview {
  snapshotDigest: `sha256:${string}`; policyRevision: string;
  orgId: string; incidentId: string | null;
  eligibleGroup: { id: string; name: string }; eligibleCount: number;
  protectedGroups: Array<{ id: string; name: string }>; protectedCount: number;
  approvedProviders: Array<{ key: string; connected: boolean; lastDetectionSyncAt: string | null }>;
  evidence: { minSeverity: string; freshnessMinutes: number; verificationMinutes: number; qualifyingNow: number };
  caps: { concurrency: number; total: number }; isolationLifetimeHours: number;
  deadlineAt: string;             // exact; now + durationMinutes, no jitter
  decisionMode: 'batch_approval'; // W04a adds 'mission_decides'
  dualControl: boolean; dataCollected: string[];   // the read tools the mission may use
  permittedActions: string[]; unavailableActions: Array<{ action: string; code: string }>;
  missingPrerequisites: Array<{ code: string; detail: string }>;   // any entry → declare is refused
}
```

**Snapshot digest:** sha256 over canonical JSON of every preview field except `snapshotDigest` and
`evidence.qualifyingNow` (a count that moves), with ids canonicalized by `canonicalId`.

**Step-up:** `StepUpOperation 'incident_mission_declare'` (TTL default 300 s), resource:

```ts
interface IncidentMissionDeclareResource {
  orgId: string; incidentId: string | null; snapshotDigest: string; policyRevision: string;
  durationMinutes: number; concurrencyCap: number; totalCap: number;
  decisionMode: 'batch_approval' | 'mission_decides'; drill: boolean;
}
export function incidentMissionDeclareResourceDigest(r: IncidentMissionDeclareResource): `sha256:${string}`;
export function incidentMissionBulkDeclareResourceDigest(items: readonly IncidentMissionDeclareResource[]): `sha256:${string}`;
  // sorted by orgId, kind 'incident_mission_declare_bulk' (precedent parkedBulkAssignResourceDigest, mfaStepUpGrant.ts:452)
// renewal (N5): kind 'incident_mission_renew', { missionId, newDeadlineAt }
```

**Declare** `POST /incident-missions` (`requireInteractiveSession()`, CSRF, `Idempotency-Key` header →
task `client_idempotency_key`): body `MissionPreviewRequest & { snapshotDigest; stepUpGrant }`.
Responses: `201 { missionId, taskId, incidentId, deadlineAt, state: 'queued' | 'awaiting_confirmation' }`;
`200` same body on an idempotent replay; `409 MISSION_ALREADY_LIVE { missionId }`;
`409 MISSION_SNAPSHOT_CHANGED { preview }` (the dialog shows the difference); `403` step-up missing,
consumed or mismatched; `404` incident not in the organization; `422 MISSION_PREREQUISITE_MISSING
{ missingPrerequisites }`.

**Bulk declare** `POST /incident-missions/bulk` with `items[]` (one per organization, at most the
incidents list's page size) and one grant over the sorted set. Each item commits or
refuses on its own: `200 { results: Array<{ orgId; status: number; body }> }`.

**Confirm (dual control)** `POST /incident-missions/:id/confirm { stepUpGrant }`: a second user with
declare rights, never the commander.

**Reads:** `GET /incident-missions/:id` → `MissionView` (mission row fields, task state, remaining
time, targets with state, counts versus caps); `GET /incident-missions/:id/events?afterSeq=` (ordered
by `transition_seq`, decoded C6 detail); `GET /incident-missions/live` → live missions the caller can
observe, with a per-organization count for partner users. All reads need
`incident_response:observe` and `alerts:read`.

### C8. Evidence rule (W03a, `apps/api/src/services/incidentMissions/evidenceRule.ts`)

```ts
export interface EvidenceRuleSettings {
  approvedProviders: readonly string[];
  minSeverity: 'critical' | 'high' | 'medium' | 'low';
  freshnessMinutes: number;
}
export interface DetectionInput {
  id: string; orgId: string; breezeDeviceId: string | null; provider: string;
  severity: EdrSeverity; status: EdrDetectionStatus; detectedAt: Date | null;
  detachedAt: Date | null; deviceDetachedAt: Date | null;
}
export interface FeedInput {               // edr_tenants row for the org when mapped, else the connection
  provider: string; connectionStatus: EdrConnectionStatus;
  lastDetectionSyncStatus: EdrSyncStatus | null; lastDetectionSyncAt: Date | null;
}
export interface TargetInput { deviceId: string; state: 'active' | 'pending' | 'skipped' | 'detached' | string; protected: boolean }

export type EvidenceRuleResult =
  | { kind: 'paused'; basis: 'lost_visibility'; providers: string[] }
  | { kind: 'evaluated'; qualifying: Map<string, string[]>; /* deviceId → detection ids */ };

/** Pure. No I/O, no clock read: `now` is an argument. */
export function evaluateEvidenceRule(input: {
  orgId: string; now: Date; settings: EvidenceRuleSettings;
  detections: readonly DetectionInput[]; feeds: readonly FeedInput[]; targets: readonly TargetInput[];
}): EvidenceRuleResult;

/** Loads the inputs for one mission under the caller's context (system in workers). */
export async function loadEvidenceInputs(missionId: string, orgId: string): Promise<Parameters<typeof evaluateEvidenceRule>[0]>;
```

Qualifies: `orgId` matches; `breezeDeviceId` is a frozen target in `active` or `pending`, not
protected; provider approved; severity rank ≥ minimum (`unknown` and `info` never); status `open` or
`in_progress`; `detectedAt` within `freshnessMinutes` of `now`; `detachedAt` and `deviceDetachedAt`
null. Lost visibility: any approved provider whose feed is not `connected`, whose last sync status is
`error`, or whose `lastDetectionSyncAt` is null or older than the window.

Called at preview (count), on detection arrival, inside the mission effect gate, at the dispatch
claim, and (W04a) in the mission decision. When a device first qualifies the server appends it to
`incidents.affected_devices` and writes `mission_target_qualified` with the detection ids.

### C9. Mission control (W03b, `apps/api/src/services/incidentMissions/control.ts`; routes under `/incident-missions/:id`)

| Endpoint | Permission | Effect |
|---|---|---|
| `POST /stop { reason? }` | `incident_response:stop` | task → `stopping`; cancels the mission's pending intents; cancels undelivered isolation commands and applies `not_delivered` to their episodes; `ended_at`, `end_reason 'stopped'`; `mission_stopped` and one `mission_cancelled_before_delivery` per command. One transaction. |
| `POST /pause` | `incident_response:stop` | task → `paused`; deadline unchanged; claims refuse. |
| `POST /resume` | `incident_response:declare` + `devices:execute` | re-reads the policy and the resumer's authority; revision moved or authority missing → 409 with reasons; else `running` and plan revision bump (pending intents of the old revision cannot be claimed). |
| `POST /acknowledge-pause { note }` | `incident_response:declare` | records `mission_pause_acknowledged` for a derived pause (C8 lost visibility, contradiction, verification timeout); expansion may resume. |
| `POST /targets/:targetId/exclude` | `incident_response:declare` | target → `skipped`; its pending intent cancelled; its undelivered command cancelled as in stop. |
| `POST /renew { durationMinutes, stepUpGrant }` | `incident_response:declare` + step-up (N5) | new `deadline_at` ≤ declared_at + policy ceiling; `mission_renewed`. |

**What stop cancels**, exactly: (a) action intents with `task_id` = the mission's task and status
`pending_approval` or `approved` (through `cancelActionIntent`'s task-linked branch,
`intentService.ts:4428`, verified to exist); (b) `device_commands` of type `execute_containment` whose
id is the `command_id` of a `device_network_isolations` row linked to the mission's intents, in a
not-yet-delivered status (status set: W03b premise check against `cancelDeviceCommands` callers);
(c) for each such episode in `requested` or `dispatched` with `last_journal_seq = 0`, the
`not_delivered` event under `withEpisodeLock`, as `jobs/networkIsolationSweeper.ts:72-80` does. A
command already delivered is left to finish and is reconciled.

Expiry runs the same function from `runReconcilerPass` with `end_reason 'expired'`. The org-merge
fence, an engaged tenant stop and the platform kill state run it with their own `end_reason`.

### C10. Measurement and handoff (W03c, `apps/api/src/services/incidentMissions/measurement.ts`)

```ts
interface SegmentStats { count: number; p50Ms: number | null; p90Ms: number | null; maxMs: number | null }
export interface MissionMeasurement {
  missionId: string; declaredAt: string; endedAt: string | null;
  perDevice: Array<{ deviceId: string; qualifiedAt: string | null; requestedAt: string | null;
    approvedAt: string | null; verifiedAt: string | null; outcome: string }>;
  segments: { qualifyToRequest: SegmentStats; requestToApproval: SegmentStats; approvalToVerified: SegmentStats };
  declarationToFirstVerifiedMs: number | null;
  batchSizes: number[];
  refusedByCap: number; refusedByToolLimit: number;
  stopLatencyMs: number | null;            // stop request → last cancellation committed
  approvalWaitIsLargestSegment: boolean | null;   // null when no device was verified
}
export async function computeMissionMeasurement(missionId: string, orgId: string): Promise<MissionMeasurement>;
```

Sources only: task events (C6), `action_intents.created_at` and `decided_at`,
`device_network_isolations.verified_at`. No new table.

`GET /incident-missions/:id/report` → JSON: authorization limits (the mission row and receipt),
per-device observations (state, last evidence time, isolation expiry, owner, open questions), the
chronological event list and the measurement. Late results append; the original stop event stays.

### C11. Rollout (W00, `apps/api/src/services/outbreakMode/rollout.ts`)

```ts
export type OutbreakModeStage = 'off' | 'canary' | 'on';
export const OUTBREAK_MODE_ROLLOUT_ENV = 'OUTBREAK_MODE_ROLLOUT';
export const OUTBREAK_MODE_PARTNER_IDS_ENV = 'OUTBREAK_MODE_PARTNER_IDS';
export function outbreakModeStage(env?: NodeJS.ProcessEnv): OutbreakModeStage;   // invalid → 'off', warn once
/** isHosted() AND (stage 'on', or stage 'canary' and partnerId listed). Read at call time. */
export function outbreakModeEnabledForPartner(partnerId: string | null, env?: NodeJS.ProcessEnv): boolean;
/** isHosted() AND stage !== 'off'. For RECIPE_FLAGS, which is partner-agnostic. */
export function outbreakModeDeployed(env?: NodeJS.ProcessEnv): boolean;
```

`GET /incident-response/availability?orgId=` → `{ enabled: boolean }` (any authenticated user with
`alerts:read`). W04a adds `OUTBREAK_MISSION_DECIDE_ENABLED` (default `false`).

**Precedents:** the stage-plus-partner-list shape is `services/assistRollout.ts`
(`ASSIST_REQUESTS_ROLLOUT` + `ASSIST_REQUESTS_PARTNER_IDS`, verified); the hosted-only conjunction and
the production boot refusal without `IS_HOSTED=true` is `wispEnabled()` in `config/env.ts` (verified);
the partner UUID list validation is `NETWORK_ISOLATION_ENABLED_PARTNER_IDS` in
`config/validate.ts:1343` (verified), read in `services/networkIsolation/gates.ts:8-10`.

**Read at:** `RECIPE_FLAGS[incident_containment].enabled` (`outbreakModeDeployed`); the declaration,
preview, confirm and bulk routes (404 when off for the organization's partner); the availability
route; the emergency response section write check (W01a); the tenant stop engage and clear routes
(W01b, per N4).

### C12. Mission decision (W04a, `services/actionIntents/policyDecide.ts`)

```ts
export const MISSION_DECIDABLE_KEY = 'execute_containment:network_isolation';  // NOT in POLICY_DECIDABLE_TIER3
type MissionDecideRefusal = 'mission_not_found' | 'mission_not_deciding' | 'mission_flag_off' | 'task_fenced'
  | 'commander_authority_lost' | 'policy_revision_moved' | 'target_not_frozen' | 'target_protected'
  | 'not_qualified' | 'provider_unavailable' | 'tenant_stop_engaged' | 'kill_switch_engaged'
  | 'agent_off' | 'concurrency_cap' | 'total_cap' | 'guardrail_denied' | 'isolation_gate_refused';
async function attemptMissionDecision(intent: LoadedIntent, mission: IncidentMissionRow): Promise<'authorized' | MissionDecideRefusal>;
```

Authorize writes, in one transaction under `pg_advisory_xact_lock(hashtextextended('ai-exposure:' || org_id, 0))`
(`policyDecide.ts:322`, verified): the cap counts, an `ai_unattended_exposure` row with
`source = 'incident_mission'`, and the intent CAS to `approved` with `decided_via =
'incident_mission'`, `decided_by_user_id NULL`, `policy_kill_epoch`, `policy_tenant_stop_epoch`.
`action_intents.decided_via` has no value CHECK (verified: no constraint in the migrations names one),
so only the TypeScript union and the readers change. Any refusal degrades to an ordinary supervised
card. The branch runs after the shared loads in `attemptPolicyDecision` (intent, expiry, run) and
before the agent-policy gates (`mode === 'act'`, `supervisedActionKeys`), which do not apply to it
(D4); it has its own flag instead of `policyDecideEnabled()`.

---

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | the four slots: naming order, replay on Postgres 16 and 18, drift, `migrationRlsScope.test.ts`, RLS coverage on 18 |
| Test API | route and service tests; `migrationRlsScope.test.ts`; `autoMigrate.test.ts`; `orgMerge.test.ts` (full run only: a table with no merge policy throws); `cascadeDelete.test.ts` and `moveOrg.coverage.test.ts` (neither new table has `device_id`); `envComposeParity.test.ts` (W00); `actionIntentStatusWriters.contract.test.ts` (W03b, W04a); `verdictProfile.contract.test.ts` (W04a); the permission migration test (W01b); the tenant-stop read-point contract (W01b) |
| Integration Tests | `rls-coverage.integration.test.ts` (`DUAL_AXIS_TENANT_TABLES`, partner-wide SELECT branch), `tenantCascade.integration.test.ts`, `orgMergeRegistry.integration.test.ts`, `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `orgLifecycleFoundations.integration.test.ts` (deferrable composite FK), `tenantCascadePartner.integration.test.ts` (partner rows), and every suite named in the waves. **These never fail in Test API.** |
| Test Shared | `containmentPolicy.test.ts`, `incidentMission.test.ts` |
| Test Web | component tests; `no-new-device-tables.test.ts`; `no-handwritten-tablist.test.ts`; `no-silent-mutations.test.ts`; locale parity and translation coverage |
| Lint | `.github/scripts/unit-always-tests.txt` for any new test that reads source files (the W01b read-point contract) |
| Smoke | nothing specific; flag off |

The org-cascade and export-policy suites need a live database, so a PR on a stale base can be green
and red `main` after merge. Run them locally on `pnpm test-stack up` in every wave that adds a table
or a column.

### Standard commands (waves refer to these by name)

- **Unit (API):** `cd apps/api && npx vitest run <paths>` (never `pnpm --filter … test -- --run`;
  path filters are substring matches, so check the file count).
- **Integration:** `pnpm test-stack up`; `cd apps/api && npx vitest run --config
  vitest.integration.config.ts src/__tests__/integration/<file> …`; `pnpm test-stack down`.
- **Registration suites:** Integration with `tenantCascade.integration.test.ts
  orgMergeRegistry.integration.test.ts tenant-export-policy.integration.test.ts
  tenantExportErasureRoundtrip.integration.test.ts orgLifecycleFoundations.integration.test.ts
  tenantCascadePartner.integration.test.ts`, then `DB_CONTEXTLESS_WRITE_STRICT=true pnpm
  --filter=@breeze/api test:rls-coverage`.
- **Migration checks:** `pnpm db:check-drift`; Unit with `src/db/autoMigrate.test.ts
  src/db/migrationRlsScope.test.ts`.
- **Full API unit:** `cd apps/api && npx vitest run`.
- **Shared / Web:** `cd packages/shared && npx vitest run <paths>`; `cd apps/web && npx vitest run <paths>`.

---

## W00 — Rollout flag and availability endpoint

**Goal:** C11, inert everywhere.

**Files:** create `apps/api/src/services/outbreakMode/rollout.ts` (+ `rollout.test.ts`),
`apps/api/src/routes/incidentResponse.ts` (+ test); modify `apps/api/src/config/validate.ts`
(+ `validate.test.ts`), `apps/api/src/system/connections/internalEnvVars.ts`, `apps/api/src/index.ts`
(mount), `docker-compose.yml`, `deploy/docker-compose.prod.yml`, `.env.example`, `deploy/.env.example`.

### Task 1: Stage and partner list

- [ ] Red, `rollout.test.ts`: `off when unset`; `off when not hosted even with stage on`; `canary enables
  only listed partners`; `canary with a null partner is off`; `invalid stage reads as off and warns
  once`; `a non-UUID list entry is ignored`; `outbreakModeDeployed is false for off and true for canary
  and on when hosted`.
- [ ] Run `cd apps/api && npx vitest run src/services/outbreakMode/rollout.test.ts` → FAIL (module missing).
- [ ] Implement C11 after `services/assistRollout.ts`; read `isHosted()` at call time.
- [ ] Green; commit `feat(api): outbreak mode rollout flag (#14108 W00)`.

### Task 2: Boot validation and env plumbing

- [ ] Red, `config/validate.test.ts`: `refuses OUTBREAK_MODE_ROLLOUT=canary in production without
  IS_HOSTED=true` (mirror the `BREEZE_WISP_ENABLED` case); `refuses a non-UUID partner list`;
  `accepts off without IS_HOSTED`.
- [ ] Implement; add both names to `internalEnvVars.ts`, both compose files and both `.env.example`
  files with `off` and an empty list. Run `cd apps/api && npx vitest run src/config/validate.test.ts
  src/config/envComposeParity.test.ts` → PASS.
- [ ] Commit.

### Task 3: Availability route

- [ ] Red, `routes/incidentResponse.test.ts`: `401 without a session`; `403 without alerts:read`;
  `false when the stage is off`; `true for a listed partner's organization`; `404 for an organization the
  caller cannot read`.
- [ ] Implement `GET /incident-response/availability`; mount in `apps/api/src/index.ts`.
- [ ] Whole API unit suite; commit.

**Verification:** unit only; nothing visible. **Execution:** one agent, **Sonnet** for all three
tasks, Opus reviewer.

## W01a — Emergency response policy section and resolver

**Goal:** C1 and C2: one home, partner default with organization override, device revision unchanged.

**Files** (under `apps/api/src` unless shown): modify
`packages/shared/src/validators/containmentPolicy.ts` (+ test), `services/featureConfigResolver.ts`,
`services/containmentRestriction.ts`, `routes/configurationPolicies/featureLinks.ts`,
`services/aiToolsConfigPolicy.ts`, `services/mfaStepUpGrant.ts`, `routes/auth/{schemas,mfa}.ts`,
`packages/shared/src/constants/errorCodes.ts`, `apps/web/src/locales/*/errors.json`; create
`services/emergencyResponsePolicy.test.ts`, `__tests__/integration/emergencyResponsePolicy.integration.test.ts`.

### Task 1: Shared schema (C1)

- [ ] Red, `containmentPolicy.test.ts`: `a policy without emergencyResponse parses unchanged`
  (`toEqual` the pre-change parse of the same input); `an enabled section without minSeverity is
  rejected`; `totalCap below concurrencyCap is rejected`; `isolation lifetime 73 is rejected and 72
  accepted`; `verificationMinutes above the ceiling is rejected`; `unknown keys are rejected`;
  `isEmergencyResponseWidening` table: each widening field → true, each narrowing → false, `undefined →
  enabled` → true, identical → false.
- [ ] Run `cd packages/shared && npx vitest run src/validators/containmentPolicy.test.ts` → FAIL.
- [ ] Implement C1.
- [ ] Green; commit `feat(shared): emergency response policy section (#14108 W01a)`.

### Task 2: Device revision and per-device resolver ignore the section

- [ ] Red, `featureConfigResolver` unit test (existing containment test file, or
  `services/emergencyResponsePolicy.test.ts`): `containment revision is identical with and without an
  emergencyResponse section`; `resolveContainmentPolicy omits emergencyResponse`; `a restriction row
  carrying a section does not change the restricted result`.
- [ ] Implement: `containmentRevision` hashes the parsed object with `emergencyResponse` removed;
  the device-level result and `applyContainmentRestriction` drop it.
- [ ] Green; commit.

### Task 3: Resolver (C2)

- [ ] Red, unit: `organization assignment wins over partner`; `site, device_group and device
  assignments are ignored`; `a disabled section resolves to null`; `an invalid stored section resolves
  to null and reports invalid settings`; `an inactive policy is ignored`.
- [ ] Red, `emergencyResponsePolicy.integration.test.ts` (real Postgres, `breeze_app`): partner-owned
  policy assigned at partner level resolves for an organization of that partner and for no other
  partner's organization; an organization override wins; a second partner's org-scoped user cannot
  insert an assignment to the first partner's policy (expect SQLSTATE 42501).
- [ ] Implement `resolveEmergencyResponsePolicy(orgId)`: read the organization's partner, query
  `configPolicyAssignments` at levels `partner` and `organization` joined as `resolveContainmentPolicy`
  joins (`featureConfigResolver.ts:3994-4024`, verified), parse only `emergencyResponse`.
- [ ] Integration run (below); commit.

### Task 4: Save-time rules

- [ ] Red, `featureLinks` route tests: on both write paths (`featureLinks.ts:649` and `:930`,
  verified): `an unknown provider key is 400`; `an eligible group of another organization or partner is
  400`; `an eligible group that is not execution-safe is 400` (use `groupExecutionKinds` /
  `readExecutionGroupMembers`, `services/executionGroupMembers.ts:152, :227`, verified to exist);
  `a partner-owned policy naming declaringUserIds is 400`; `a partner-owned policy naming a
  recovery contact who is not a partner user is 400`; `concurrencyCap above the effective
  execute_containment limit is 400` (base 5 × the owning scope's multiplier, `scaleToolRateLimit`);
  `writing an enabled section when the rollout is off for the policy's partner is 404`.
- [ ] Implement; error codes `EMERGENCY_RESPONSE_INVALID` with a `reason` field, added to
  `errorCodes.ts` and `errors.json` × 8.
- [ ] Commit.

### Task 5: Widening takes a fresh step-up

- [ ] Red: `a widening save without a grant is 403 STEP_UP_REQUIRED`; `a grant minted for one set of
  values does not redeem for a wider set`; `a narrowing save needs no grant`; `the grant is single-use`.
- [ ] Implement `StepUpOperation 'emergency_response_policy_widen'`, digest
  `emergencyResponseWideningResourceDigest({ featureLinkId, next })` over the canonical next section
  (precedent `scriptLanePolicyResourceDigest`, `mfaStepUpGrant.ts:605`, verified); resource schema in
  `routes/auth/schemas.ts`; digest branch in `routes/auth/mfa.ts`.
- [ ] Commit.

### Task 6: The AI cannot edit the section

- [ ] Red, `aiToolsConfigPolicy` test: `a tool call whose containment settings change emergencyResponse
  is refused before any intent is created`; `a tool call that leaves the section byte-identical is
  allowed`.
- [ ] Implement in `services/aiToolsConfigPolicy.ts` (the `containment` entry, `:165`, verified).
- [ ] Commit.

**Tests:** Shared with `src/validators/containmentPolicy.test.ts`; Unit with
`src/services/emergencyResponsePolicy.test.ts src/routes/configurationPolicies/featureLinks
src/services/aiToolsConfigPolicy src/routes/auth/mfa`; Integration with
`emergencyResponsePolicy.integration.test.ts`; Full API unit.

**Settings (rule 9), PR statement:** home: Configuration Policies → `containment` feature, emergency
response section. Level: partner default, organization override. Resolver:
`resolveEmergencyResponsePolicy(orgId)`. Containment configured in 1 place before and 1 after;
emergency response 0 before, 1 after.

**Verification:** integration suite; a worktree stack walk after W01c.

### Execution split and parallelism (W01a)

- Task 1 first (everything reads C1).
- PARALLEL GROUP A: Task 2 + Task 3 (`featureConfigResolver.ts`, `containmentRestriction.ts`; one
  agent, same file), Task 6 (`aiToolsConfigPolicy.ts`). Then Task 4 (route), then Task 5 (step-up;
  touches the route again).
- **Opus:** Tasks 2–5. **Sonnet:** Task 1 (schema and table tests), Task 6, the `errors.json` fan-out.

## W01b — Incident response permissions and tenant AI stop

**Goal:** C3 and C4. An engaged stop refuses runs, decisions and releases for its tenant.

**Files** (paths under `apps/api/src` unless shown): modify
`packages/shared/src/constants/permissions.ts`, `db/seed.ts`, `routes/permissionsCatalog.ts`,
`db/schema/actionIntents.ts`, `services/tenantCascade.ts`, `services/orgMergeRegistry.ts`,
`services/tenantExportPolicyRegistry.ts`, `__tests__/integration/rls-coverage.integration.test.ts`,
every non-test caller of `readAiKillState` (Task 4 lists them), `services/actionIntents/revalidateRelease.ts`,
`services/mfaStepUpGrant.ts`, `routes/auth/{schemas,mfa}.ts`, `index.ts`, `errorCodes.ts`,
`errors.json` × 8; create both migration slots, `db/schema/aiTenantStops.ts`,
`services/aiTenantStop.ts` (+ test), `services/aiTenantStopReadPoints.contract.test.ts`,
`routes/aiTenantStops.ts` (+ test), `db/incidentResponsePermissionMigration.test.ts`,
`__tests__/integration/{aiTenantStopsRls,aiTenantStopEnforcement}.integration.test.ts`.

### Task 1: Permissions (C4)

- [ ] Red, `db/incidentResponsePermissionMigration.test.ts` (precedent
  `db/devicesRecoverAgentPermissionMigration.test.ts`): the migration's descriptions are byte-identical
  to `DEFAULT_PERMISSIONS`; it grants exactly C4's built-in roles; it elects system scope first.
- [ ] Red, `db/seed.test.ts`: the four roles carry C4's keys and no other role does.
- [ ] Implement: shared keys; seed entries and role lists (`seed.ts:122`, `:359`, `:393`, `:436`,
  `:502`, verified); migration slot 1 (insert by existence check — `permissions` has no unique key on
  `(resource, action)` — then `role_permissions` for system roles by name, `ON CONFLICT DO NOTHING`,
  `RAISE WARNING` with the count); `RESOURCE_LABELS.incident_response = 'Incident response'` and action
  labels `declare`, `observe`, `stop` in `routes/permissionsCatalog.ts` (the role editor renders
  groups from this catalog, `RoleManager.tsx:640`, verified — no web change).
- [ ] Green; commit `feat(api): incident response permissions (#14108 W01b)`.

### Task 2: `ai_tenant_stops` and its registrations (C3)

- [ ] Red, `aiTenantStopsRls.integration.test.ts` (as `breeze_app`): `an org user inserts its own org
  stop`; `inserting a stop for another partner's organization fails with 42501`; `a row with both
  org_id and partner_id fails with 23514`, and `with neither fails with 23514`; `an org-scoped user
  reads its partner's stop` (SELECT branch); `an org-scoped user cannot update its partner's stop`
  (zero rows); `a second org stop for the same organization fails with 23505`.
- [ ] Implement migration slot 2 (C3 DDL), Drizzle schema, `policy_tenant_stop_epoch` on
  `actionIntents`. Registrations, each grepped after the edit:
  `CORE_ORG_CASCADE_DELETE_ORDER` (alphabetical; `'ai_tenant_stops'`);
  `orgMergeRegistry.ts`: `ai_tenant_stops: { kind: 'leave-for-erasure', note: 'the survivor's own stop applies' }`;
  `CORE_TENANT_EXPORT_POLICY`: `ai_tenant_stops` all columns `included` (check `reason` and the
  `*_by_user_id` names against `SUSPICIOUS_NAME_PARTS`), and `policy_tenant_stop_epoch` added to
  `action_intents.included` (`tenantExportPolicyRegistry.ts:76`, verified);
  `DUAL_AXIS_TENANT_TABLES` (`rls-coverage.integration.test.ts:606`, verified) with a comment naming
  the XOR check and the SELECT branch. No `device_id`, so no device list; no `ticket_id`. Partner rows
  are removed by the partner erasure, which discovers `partner_id` tables at runtime
  (`tenantCascade.ts:3270-3281`, verified); `tenantCascadePartner.integration.test.ts` covers it.
- [ ] Premise check: read `action_intents_block_content_update()` (latest definition) and confirm a
  CAS that sets `policy_kill_epoch` may also set `policy_tenant_stop_epoch`; extend the trigger in the
  same migration if not.
- [ ] Integration run (below) including the six registration suites; commit.

### Task 3: Service (C3)

- [ ] Red, `services/aiTenantStop.test.ts`: `an engaged partner stop stops every organization of the
  partner`; `an organization cannot clear a partner stop`; `epoch is partner + organization and grows
  on engage and on clear`; `a read failure reports stopped (fail closed) and recovers on the next
  successful read`; `the cache is per organization and invalidated cluster-wide on engage`
  (`registerClusterInvalidator`, `services/clusterInvalidator.ts:36`, verified).
- [ ] Implement after `services/aiKillState.ts` (same TTL, same fail-closed rule, keyed by org).
- [ ] Commit.

### Task 4: Read at every kill-state point

- [ ] Red, `aiTenantStopReadPoints.contract.test.ts`: every non-test file under `apps/api/src` that
  calls `readAiKillState(` also calls `readAiTenantStop(`, except `services/aiKillState.ts`,
  `routes/admin/aiKillState.ts` and `services/aiTenantStop.ts`. Today's list (verified by grep):
  `jobs/intentReleaseWorker.ts`, `routes/aiAgents.ts`, `services/aiGuardrails.ts`,
  `services/actionIntents/{policyDecide,scriptReviewerAutonomy,agentReleaseAuthority,ticketAutonomy}.ts`,
  `services/wisp/{unattendedEligibility,coordinator}.ts`,
  `services/aiAgents/{runLoop,ticketReplyMode,actRevalidation,ticketTriageFindings}.ts`. Register the
  test in `.github/scripts/unit-always-tests.txt`.
- [ ] Red, unit: `checkAgentGuardrails denies when opts.tenantStop.stopped`; `policyDecide degrades
  with tenant_stop_engaged and pins policy_tenant_stop_epoch on success`; `agentReleaseAuthority refuses
  a policy-decided intent whose pinned tenant epoch differs`.
- [ ] Implement: `opts.tenantStop` on `checkAgentGuardrails` beside `opts.killState`; each caller
  reads `readAiTenantStop(orgId)` and passes it; `policyDecide` writes the epoch in the authorize CAS;
  release paths compare it like `policyKillEpoch` (`agentReleaseAuthority.ts:483`,
  `revalidateRelease.ts:180`, verified).
- [ ] Commit.

### Task 5: Engaging stops live Operator tasks

- [ ] Red, integration (`aiTenantStopEnforcement.integration.test.ts`): `engaging an org stop moves the
  org's queued, running, waiting and paused tasks to stopping`; `a partner stop does it for every
  organization of the partner`; `clearing resumes nothing`; `a dispatch claim after the engage commits
  is refused`.
- [ ] Implement in `engageAiTenantStop`, with the same `UPDATE` shape as `fenceAiOperatorTasks`
  (`orgMergeCustomExecutors.ts:325`, verified), reason recorded in `outcome_detail`. Missions get
  command cancellation in W03b.
- [ ] Commit.

### Task 6: Routes and step-up

- [ ] Red, `routes/aiTenantStops.test.ts`: every C3 status: `engage without incident_response:stop is
  403`; `org user engaging a partner stop is 403`; `clear without a grant is 403`; `clear with a grant
  for another epoch is 403`; `404 when the rollout is off for the partner` (N4).
- [ ] Implement routes, `StepUpOperation 'ai_tenant_stop_clear'`, digest, mount, audit events
  `ai.tenant_stop.engaged` / `.cleared`, error codes × 8 locales.
- [ ] Red→green, integration: `an engaged stop refuses run admission, a policy decision and an intent
  release for that organization and not for a sibling organization`.
- [ ] Whole API unit suite; commit.

**Tests:** Unit with `src/db/incidentResponsePermissionMigration.test.ts src/db/seed.test.ts
src/services/aiTenantStop.test.ts src/services/aiTenantStopReadPoints.contract.test.ts
src/services/aiGuardrails src/services/actionIntents/policyDecide
src/services/actionIntents/agentReleaseAuthority src/routes/aiTenantStops.test.ts`; Integration with
`aiTenantStopsRls.integration.test.ts aiTenantStopEnforcement.integration.test.ts`; Registration
suites; Migration checks; Full API unit.

**Verification:** integration suites above; a worktree stack walk (engage, see a run refused, clear
with step-up) after W01c.

### Execution split and parallelism (W01b)

- PARALLEL GROUP A: Task 1 (permissions files, migration slot 1), Task 2 (schema, migration slot 2,
  registries). File-disjoint.
- Then Task 3, then Task 4 and Task 5 in parallel (Task 4: guardrail and intent files; Task 5:
  `aiTenantStop.ts` only), then Task 6.
- **Opus:** Tasks 2–6. **Sonnet:** Task 1's seed and catalog edits, the locale fan-out.

## W01c — Containment tab section and tenant stop control

**Goal:** the section has one editor; the stop has one control per level.

**Files:** modify `apps/web/src/components/configurationPolicies/featureTabs/ContainmentTab.tsx`
(+ test), `apps/web/src/pages/settings/ai.astro`, `apps/web/src/locales/*/` (8); create
`apps/web/src/components/configurationPolicies/featureTabs/EmergencyResponseSection.tsx` (+ test),
`apps/web/src/components/settings/AiTenantStopControl.tsx` (+ test),
`apps/web/src/lib/emergencyResponseResource.ts` (step-up resource builder; precedent
`lib/parkedAssignResource.ts`).

### Task 1: Emergency response section

- [ ] Red, `EmergencyResponseSection.test.tsx`: `hidden when availability is false`; `the three D1
  fields have no prefilled value`; `the note says the section applies only through partner and
  organization assignments`; `a partner-owned policy shows no declaring-users field`; `a widening save
  asks for a step-up and resubmits with the grant`; `the eligible and protected groups render as links
  to the group`; `the isolation lifetime shows 24 hours as the proposed default`.
- [ ] Implement inside `ContainmentTab.tsx`'s form; page Save (settings rule 7); `runAction` for the
  save; `lib/mfaStepUp.ts` for the grant.
- [ ] Commit.

### Task 2: Tenant stop control

- [ ] Red, `AiTenantStopControl.test.tsx`: `an org user sees the partner stop as read-only with the
  sentence that an organization cannot override it`; `engage opens ConfirmDialog with a reason field`;
  `clear asks for a step-up`; `engage and clear use runAction`; `hidden when availability is false`.
- [ ] Implement; mount above `SettingsCatalog` in `ai.astro` (a control, not a settings page, so the
  catalogue and `settingsPageRegistry.test.ts` do not change).
- [ ] Locales × 8; `cd apps/web && npx vitest run src/components/configurationPolicies/featureTabs
  src/components/settings/AiTenantStopControl.test.tsx src/lib/__tests__`; commit.

**PR statement:** settings rule 9 as W01a; `ui-coherence.md` §6: page type unchanged, shared parts
`Dialog`/`ConfirmDialog`, zero hand-written overlays, tab strips or formatters.

**Verification:** worktree stack walk (`worktree-stack` skill): partner default, organization
override, widening step-up, engage and clear.

### Execution split and parallelism (W01c)

Two file-disjoint tasks, PARALLEL. **Sonnet** both; locale fan-out Sonnet.

## W02a — Mission table, recipe and admission

**Goal:** C5, C6 and an admission path that writes the task, the frozen set and the mission row in one
transaction.

**Files** (under `apps/api/src` unless shown): create the migration slot, `db/schema/incidentMissions.ts`,
`packages/shared/src/types/incidentMission.ts` (+ test), `services/aiOperator/recipes/incidentContainment.ts`
(+ test), `__tests__/integration/{incidentMissionsRls,incidentMissionAdmission}.integration.test.ts`;
modify `db/schema/index.ts`, `db/schema/aiOperatorTaskGraph.ts`, `services/aiOperator/recipes/index.ts`,
`services/aiOperator/taskService.ts`, `services/aiOperator/recipeReadiness.ts`,
`services/tenantCascade.ts`, `services/orgMergeRegistry.ts`, `services/tenantExportPolicyRegistry.ts`.

### Task 1: Migration and schema (C5, C6)

- [ ] Red, `incidentMissionsRls.integration.test.ts` (as `breeze_app`): `org A cannot read or insert
  org B's mission (42501 on insert)`; `a second live mission for one organization fails with 23505`;
  `an ended mission does not block a new one`; `updating policy_revision is refused by the trigger`;
  `setting ended_at from null is allowed once`; `deleting the task cascades the mission`; `an org merge
  with constraints deferred does not abort on the composite FK`.
- [ ] Implement C5 DDL and C6 CHECK in slot `2027-02-20-110000`; Drizzle schema with the composite FK
  declared; `AI_OPERATOR_TASK_EVENT_TYPES` extended.
- [ ] Registrations: `CORE_ORG_CASCADE_DELETE_ORDER` (`'incident_missions'`, alphabetical; the
  runtime topological sort orders the real deletes, `tenantCascade.ts:378-383`, verified);
  `orgMergeRegistry.ts`: `incident_missions: { kind: 'leave-for-erasure', note: 'stays with its task;
  fenceAiOperatorTasks stops a live mission first (W03b adds command cancellation)' }`;
  `CORE_TENANT_EXPORT_POLICY`: scalar columns `included`, `receipt` `excludedOpen`, `snapshot_digest`
  and `step_up_resource_digest` `reviewedIncluded` if `SUSPICIOUS_NAME_PARTS` flags them. No
  `device_id`, no `ticket_id`. Shape 1 is auto-discovered by RLS coverage (no allowlist entry).
- [ ] Integration and Registration suites; commit.

### Task 2: Shared types

- [ ] Red, `incidentMission.test.ts`: `encode then decode round-trips every MissionEventDetail field`;
  `encoding is stable under key order`; `decode of null is {}`; `a long detectionIds list stays within
  the bound and records truncation`.
- [ ] Implement `packages/shared/src/types/incidentMission.ts` (C6 detail, `MissionView`, C7 and C10
  wire types); export from the barrel. Commit.

### Task 3: Recipe registration

- [ ] Red, `recipes/incidentContainment.test.ts` and `recipes/index.test.ts`: `the recipe is registered
  at version 1`; `targetKinds is ['device']`; `its RECIPE_FLAGS entry reads outbreakModeDeployed`;
  `RECIPE_AGENT_KINDS maps it to triage` (N1); `buildPlan returns no effects` (effects are filed by the
  mission effect path, W03a); steps `investigate` (reason), `document` (document).
- [ ] Implement the recipe with input schema `{ missionId: uuid }`; W03a adds steps.
- [ ] Commit.

### Task 4: Admission writes task, frozen set and mission row together

- [ ] Red, `incidentMissionAdmission.integration.test.ts`: `admission writes one task, one device target
  per member of the eligible group in the organization, and one mission row, or nothing`; `members of a
  partner-wide group in another organization are not frozen`; `protected group members are frozen as
  skipped` (so they are visible and never targets); `the deadline equals now + duration exactly (no
  jitter)`; `taskMaxActiveTargets below the concurrency cap refuses; above it, a frozen set larger than
  taskMaxActiveTargets is admitted` (N2); `a frozen set above BULK_COMMAND_MAX_DEVICES refuses`; `an
  idempotent replay returns the same task and writes nothing`; `a failure after the task insert leaves no
  mission row and no task`.
- [ ] Implement an `incident_containment` branch in `admitTask` (`taskService.ts:379-416`, verified)
  with its own `AdmissionTargets`: `resolve` reads members through `readExecutionGroupMembers(groupIds,
  { orgId })`; `beforeInsert` re-checks no live mission; `afterInsert` writes targets with
  `createTaskTarget` and the mission row (from a `pendingMission` value the caller passes in the recipe
  input envelope, never from the model), and appends `mission_declared`. Jitter `() => 1` for this
  recipe; active-target check on `concurrencyCap`.
- [ ] Whole API unit suite; commit.

**Tests:** Shared with `src/types/incidentMission.test.ts`; Unit with
`src/services/aiOperator/recipes src/services/aiOperator/taskService`; Integration with the two new
suites and `aiOperatorAdmission.integration.test.ts` (other recipes unchanged); Registration suites;
Migration checks; Full API unit. **Verification:** integration suites.

### Execution split and parallelism (W02a)

- PARALLEL GROUP A: Task 1 (migration, schema, registries), Task 2 (`packages/shared` only).
- Then Task 3, then Task 4.
- **Opus:** Tasks 1, 3, 4. **Sonnet:** Task 2.

## W02b — Declaration

**Goal:** C7. One step-up declares exactly what the dialog showed.

**Files:** create `apps/api/src/services/incidentMissions/{preview,snapshotDigest,declare,read}.ts`
(+ tests), `apps/api/src/routes/incidentMissions/{index,declare,read}.ts` (+ tests),
`apps/api/src/__tests__/integration/incidentMissionDeclare.integration.test.ts`; modify
`services/mfaStepUpGrant.ts`, `routes/auth/schemas.ts`, `routes/auth/mfa.ts`, `apps/api/src/index.ts`,
`errorCodes.ts`, `errors.json` × 8. Start by cherry-picking W02a's Task 1 and Task 2 commits.

### Task 1: Preview and snapshot digest

- [ ] Red, `preview.test.ts`: `no policy in force → missingPrerequisites POLICY_NOT_IN_FORCE`;
  `agent off → AGENT_UNAVAILABLE` (D4); `taskMaxActiveTargets below the cap → AGENT_TARGET_LIMIT`;
  `concurrency cap above the effective tool limit → TOOL_LIMIT`; `an org user not named in the override
  → NOT_A_DECLARING_USER`; `Breeze isolation refused by the start gate → listed in
  unavailableActions with the gate's code` (`isolationStartGate`, `gates.ts:7-17`, verified);
  `duration above the ceiling is 400`; `empty eligible group → EMPTY_ELIGIBLE_GROUP`; `deadlineAt is
  exact`.
- [ ] Red, `snapshotDigest.test.ts`: `qualifyingNow does not change the digest`; `any other field
  does`; `id case does not`.
- [ ] Implement.
- [ ] Commit.

### Task 2: Step-up operation

- [ ] Red: `a grant for one org's resource does not redeem for another`; `bulk digest is
  order-insensitive`; `a consumed grant fails`; `renew digest binds missionId and the new deadline`.
- [ ] Implement `'incident_mission_declare'` with C7 digests and resource schemas; the `mfa.ts`
  branch.
- [ ] Commit.

### Task 3: Declare (single)

- [ ] Red, `routes/incidentMissions/declare.test.ts`: `no interactive session → 401`; `missing
  devices:execute → 403`; `wrong role (Org Technician) → 403`; `incident of another organization → 404
  even for a partner admin`; `invalid duration → 400`; `snapshot moved → 409 MISSION_SNAPSHOT_CHANGED
  with the new preview`; `replayed grant → 403`; `rollout off → 404`.
- [ ] Implement: recompute the preview inside the request, compare digests, consume the grant, then
  admit (W02a). A new incident is created in the same transaction. Notify on-call staff and the
  recovery contacts through the organization's configured channels after commit (entry point in
  `services/notificationDispatcher.ts`, not checked — find the path incidents use).
- [ ] Commit.

### Task 4: One live mission, concurrency, dual control

- [ ] Red, `incidentMissionDeclare.integration.test.ts`: `two concurrent declarations for one
  organization → one 201 and one 409`; `two idempotency keys from one user → one mission`; `revoking
  the declarer's role between preview and declare → 403`; `RLS as breeze_app: a partner user without
  access to the organization cannot declare by id`; `dual control: state awaiting_confirmation; the
  commander cannot confirm; a second declarer confirms with their own grant`.
- [ ] Implement the per-organization advisory lock (`pg_advisory_xact_lock(hashtextextended('incident-mission:'
  || org_id, 0))`) before the live check; `POST /:id/confirm`. Until confirmed, the recipe's first step
  waits (reason `approval`) and every claim is refused (W03a predicate reads `second_confirmed_at`).
- [ ] Commit.

### Task 5: Bulk declare

- [ ] Red: `one grant over three organizations declares three missions`; `one organization's refusal
  does not stop the others and is reported in its slot`; `a grant for a different set is 403 for all`;
  `more than one incident for the same organization is 400`.
- [ ] Implement `POST /incident-missions/bulk`. Commit.

### Task 6: Drill and reads

- [ ] Red: `a drill mission is admitted with drill = true and the same checks`; `GET /:id needs
  incident_response:observe and alerts:read`; `GET /:id/events?afterSeq= returns only later events in
  order`; `GET /live counts per organization for a partner user and shows only accessible orgs`.
- [ ] Implement `read.ts` and the read routes. Mount `routes/incidentMissions/index.ts`.
- [ ] Error codes × 8 locales; whole API unit suite; commit.

**Tests:** Unit with `src/services/incidentMissions src/routes/incidentMissions src/routes/auth/mfa`;
Integration with `incidentMissionDeclare.integration.test.ts incidentMissionAdmission.integration.test.ts`;
Full API unit. **Verification:** integration suite; worktree stack walk with a drill mission
(isolation shows as unavailable until #10088 W07).

### Execution split and parallelism (W02b)

- PARALLEL GROUP A: Task 1 (`preview.ts`, `snapshotDigest.ts`), Task 2 (step-up files). Then Task 3,
  Task 4, Task 5 in order (same route files). Task 6 can run beside Task 5 (`read.ts`, read routes).
- **Opus:** Tasks 1–5. **Sonnet:** Task 6's read service, the locale fan-out.

## W02c — Declare dialogs and incidents list column

**Files:** modify `apps/web/src/components/incidents/IncidentDetailPage.tsx` (header action only),
`apps/web/src/components/incidents/IncidentsPage.tsx` (+ tests), locales × 8; create
`apps/web/src/components/incidents/mission/DeclareMissionDialog.tsx`,
`BulkDeclareMissionDialog.tsx`, `apps/web/src/lib/incidentMissionResource.ts`,
`apps/web/src/lib/incidentMissions.ts` (fetch helpers) (+ tests).

### Task 1: Single declaration

- [ ] Red, `DeclareMissionDialog.test.tsx`: `shows organization, incident or new-incident reason,
  objective, eligible count, protected devices, caps, permitted and unavailable actions and the exact
  expiry without expanding anything`; `missing prerequisites disable Declare and list each`;
  `a 409 snapshot change shows the difference and asks again`; `declare runs through runAction with the
  step-up grant`; `a drill toggle is visible and labelled`; `hidden when availability is false`.
- [ ] Implement with `Dialog`; open from the incident header and an incidents list row action. Commit.

### Task 2: Several organizations

- [ ] Red, `BulkDeclareMissionDialog.test.tsx`: `one section per organization`; `one step-up`;
  `per-organization results shown after submit`; `a second incident from the same organization cannot be
  selected`.
- [ ] Implement from `IncidentsPage` when all organizations are selected. Commit.

### Task 3: Response column

- [ ] Red, `IncidentsPage.test.tsx`: `the Response column shows Live, Awaiting confirmation or nothing
  per row`; `no stop control yet` (W03d adds it).
- [ ] Implement from `GET /incident-missions/live`. Locales × 8. Commit.

**Tests:** `cd apps/web && npx vitest run src/components/incidents src/lib/incidentMission`.
**PR statement:** `ui-coherence.md` §6 (record page and list; `Dialog`; counts zero).
**Execution:** Tasks 1 and 3 PARALLEL (different files); Task 2 after Task 1. **Sonnet**, Opus review.

## W02d — Response tab (read view) and header indicator

**Files:** modify `apps/web/src/components/incidents/IncidentDetailPage.tsx` (+ tests),
`apps/web/src/components/layout/Header.tsx` (+ test), locales × 8; create
`apps/web/src/components/incidents/mission/ResponseTab.tsx`, `MissionTargets.tsx`,
`MissionEventList.tsx`, `apps/web/src/components/layout/ActiveMissionIndicator.tsx` (+ tests).

### Task 1: Tabs to `OverflowTabs` with hash state

- [ ] Red, `IncidentDetailPage.test.tsx`: `the selected tab is read from and written to the hash`;
  `the Response tab exists only when the incident has a mission`; `a mission opens on Response`.
- [ ] Replace the hand-written strip (`IncidentDetailPage.tsx:243-266`, verified) with `OverflowTabs`
  and `useHashState`. Commit.

### Task 2: Response tab (read only)

- [ ] Red, `ResponseTab.test.tsx`: `shows commander, remaining time, impact versus caps, scope links
  to the eligible and protected groups, and coverage gaps`; `isolated devices count as impact`;
  `events poll with afterSeq and append in order`; `a failed poll keeps the last view and marks it
  stale`.
- [ ] Red, `MissionTargets.test.tsx`: `device rows mount DeviceListView` (the guard test also enforces
  it). Premise check: how to show exactly the frozen set through `DeviceListView` (`preset` filter on a
  device-id field, `DeviceListView.tsx:109-139`, verified props; a device-id filter field not checked).
  If no such field exists, stop and ask before adding one.
- [ ] Implement. Commit.

### Task 3: Header indicator

- [ ] Red, `ActiveMissionIndicator.test.tsx`: `an org user with observe sees one indicator for their
  organization`; `a partner user sees a count across organizations`; `hidden without observe or when
  availability is false`.
- [ ] Implement; mount in `Header.tsx`. Locales × 8. Commit.

**Tests:** `cd apps/web && npx vitest run src/components/incidents src/components/layout/Header.test.tsx
src/components/layout/ActiveMissionIndicator.test.tsx src/lib/__tests__/no-new-device-tables.test.ts
src/lib/__tests__/no-handwritten-tablist.test.ts`.
**Execution:** Task 1 first (same file as Task 2's mount), then Tasks 2 and 3 PARALLEL. **Sonnet**.

## W03a — Evidence rule, qualification, mission requests and pauses

**Goal:** C8 and the mission effect gate. Isolation requests wait for a person.

**Files:** create `apps/api/src/services/incidentMissions/{evidenceRule,evidenceInputs,qualification,effectGate,suspension}.ts`
(+ tests), `apps/api/src/__tests__/integration/incidentMissionEvidence.integration.test.ts`; modify
`services/aiOperator/recipes/incidentContainment.ts`, `services/aiOperator/dispatchClaim.ts`,
`services/actionIntents/intentService.ts` (call the gate), the EDR detection sync caller of
`persistDetections` (`services/edrProviders/persist.ts:428`, verified to exist; caller not checked).

### Task 1: Premise check — the effect path

- [ ] Read `effectDispatch.ts`, `planApproval.ts`, `stepService.ts` and how a task-linked reasoning
  run's tool call becomes an intent. Confirm a run admitted for this task can call `execute_containment`
  and the intent carries `task_id`, `task_step_key` and an operation key reserved in the same
  transaction (`reserveOperation`). Also confirm the `investigate` step's runs may call the read tools
  named in the preview's `dataCollected` without approval and attach results to `incident_evidence`
  through the existing evidence tool. Write the finding in the PR. **If either needs plan approval or a
  new bypass, stop and report** (deviation 6).
- [ ] Then add the recipe steps (`investigate` reason step with read tools only; `document`) and a red
  test in `recipes/incidentContainment.test.ts`: `the investigate step permits no mutating tool`.

### Task 2: Pure rule (C8)

- [ ] Red, `evidenceRule.test.ts`, table-driven, one row per Review Focus 3 case plus: `a qualifying
  detection qualifies`; `two providers, one stale → paused lost_visibility`; `a skipped target never
  qualifies`; `a protected target never qualifies`; `detectedAt exactly at the window edge qualifies,
  one ms older does not`.
- [ ] Implement `evaluateEvidenceRule`. Commit (Sonnet-able: pure function and table).

### Task 3: Inputs and qualification

- [ ] Red, `incidentMissionEvidence.integration.test.ts`: `loadEvidenceInputs reads only the mission
  organization's detections under RLS`; `the feed is the org's edr_tenants row when mapped, else the
  connection`; `first qualification appends the device to incidents.affected_devices once and writes
  mission_target_qualified with detection ids`; `a detection arriving for a live mission wakes its task`.
- [ ] Premise check: read `services/edrProviders/edrActions.chokepoint.contract.test.ts` and confirm
  the new readers are outside its forbidden set.
- [ ] Implement `loadEvidenceInputs`, `qualification.ts`; post-commit wake from the sync job through
  `services/aiOperator/taskOutbox.ts` (shape not checked). Commit.

### Task 4: Mission effect gate

- [ ] Red, `effectGate.test.ts`: `a request for a non-frozen device is refused`; `for an excluded
  target is refused`; `a request beyond the total cap is refused and writes mission_cap_reached`;
  `beyond the concurrency cap (non-terminal isolations) is refused`; `a request for a non-qualifying
  device is filed and marked model_judgment`; `a drill records mission_isolation_requested with
  result=drill and files no intent`; `a model-supplied ttlHours different from the mission's is
  refused`; `a paused mission files nothing`; `unknown state or a failed audit write files nothing`
  (fail closed).
- [ ] Implement `assertMissionEffectAllowed(intentDraft, task)` called from intent creation for
  `incident_containment` tasks; the intent stays supervised (`policy_decision_state 'human_required'`
  in this wave).
- [ ] Commit.

### Task 5: Claim-time mission predicate

- [ ] Red, `dispatchClaim.test.ts` and `aiOperatorDispatchClaim.integration.test.ts`: `a claim for a
  detached target is refused`; `for a skipped target is refused`; `for a target that no longer
  qualifies is refused`; `before dual-control confirmation is refused`; `a device moved to another
  organization detaches and its claim loses`; non-mission tasks unchanged.
- [ ] Implement `evaluateMissionClaimPredicate` beside `evaluateTaskClaimPredicate`
  (`dispatchClaim.ts:119`, verified), under the same task lock. Commit.

### Task 6: Derived pauses

- [ ] Red, `suspension.test.ts`: `lost visibility pauses new requests for the whole mission`; `a
  qualifying detection moving to resolved, mitigated, false_positive or dismissed after a request
  pauses`; `an isolation not verified within verificationMinutes pauses`; `an acknowledgement after the
  pause allows expansion; one before it does not` (shape after `services/wisp/operationSuspension.ts`).
- [ ] Implement; the gate (Task 4) reads it. Whole API unit suite; commit.

**Tests:** Unit with `src/services/incidentMissions src/services/aiOperator/dispatchClaim
src/services/actionIntents/intentService`; Integration with `incidentMissionEvidence.integration.test.ts
aiOperatorDispatchClaim.integration.test.ts`; Full API unit. **Verification:** integration suite with
synthetic `edr_detections`; real isolation delivery cannot be verified until #10088 W07 activates.

### Execution split and parallelism (W03a)

- Task 1 first (gate). PARALLEL GROUP A: Task 2 (`evidenceRule.ts`), Task 6 (`suspension.ts`). Then
  Task 3, Task 4, Task 5 in order.
- **Opus:** Tasks 1, 3, 4, 5, 6. **Sonnet:** Task 2.

## W03b — Stop fence

**Goal:** C9. Zero deliveries after a stop or expiry commits.

**Files** (under `apps/api/src`): create `services/incidentMissions/{control,cancellation}.ts`
(+ tests), `routes/incidentMissions/control.ts` (+ test),
`__tests__/integration/incidentMissionStopFence.integration.test.ts`; modify
`services/networkIsolation/service.ts`, `services/aiToolsIncident.ts`,
`services/aiOperator/taskReconciler.ts`, `services/orgMergeCustomExecutors.ts`,
`services/aiTenantStop.ts`, `routes/incidentMissions/index.ts`.

### Task 1: Delivery deadline and mission lifetime at dispatch

- [ ] Red, `service.test.ts`: `with opts.deliverBy the command's deliverWithinMs is min(deliverBy,
  expiresAt, standard TTL) - now`; without it, unchanged.
- [ ] Red, `aiToolsIncident` test: `a mission-linked execute_containment passes ttlHours =
  mission.isolation_lifetime_hours and deliverBy = task.deadline_at`; non-mission calls unchanged.
- [ ] Implement `opts.deliverBy?: Date` on `startNetworkIsolation` (`service.ts:123`, verified) and in
  `queue()`; the tool handler (`aiToolsIncident.ts:296-317`, verified) looks up the mission by the
  run's `task_id`. Commit.

### Task 2: Cancellation (C9)

- [ ] Red, `incidentMissionStopFence.integration.test.ts`: `stop cancels pending and approved mission
  intents`; `stop cancels an undelivered command and the episode becomes failed/not_delivered with
  desired state released`; `a command filed one second before the stop for an offline device is
  cancelled, and the next heartbeat for that device carries no isolate`; `an already-delivered command
  is not cancelled and its late result is reconciled`; `a claim after the stop commits loses`; `stop is
  idempotent`.
- [ ] Premise check: the undelivered status set for `device_commands` (read `cancelDeviceCommands`
  callers and the command relay's statuses).
- [ ] Implement `cancelMissionEffects(tx, mission, reason)`: intents, then commands through
  `cancelDeviceCommands` with `isolateFailures: false`, then `not_delivered` per episode under
  `withEpisodeLock` + `writeEpisodeSnapshot` + `synchronizeEpisodeOutcome` as the sweeper does. Order
  respects the claim's lock order (task → operation → intent). Commit.

### Task 3: Stop, pause, exclude endpoints

- [ ] Red, `routes/incidentMissions/control.test.ts`: C9 permission rows; `stop without
  incident_response:stop is 403`; `pause leaves deadline_at unchanged`; `exclude cancels only that
  target's request`; `org-scope user of another org → 404`; `second responder session can stop`.
- [ ] Implement `control.ts`: state writes with the fence's `UPDATE` shape, `appendTaskEvent` for
  each C6 type, `ended_at` and `end_reason`. Commit.

### Task 4: Resume and renew

- [ ] Red: `resume after the policy revision moved is 409 with policy_revision_moved`; `resume by a user
  whose role was revoked is 403`; `resume bumps the plan revision so pre-pause approvals cannot be
  claimed`; `renew beyond the ceiling is 400`; `renew needs the step-up (N5)`; `the commander deleted
  mid-mission: new requests stop; a person with declare rights resumes`.
- [ ] Implement. Commit.

### Task 5: Expiry, org merge, tenant and platform stop

- [ ] Red, integration: `a mission past its deadline is moved to stopping and cancelled by
  runReconcilerPass with end_reason expired`; `even with the reconciler not run, a command queued
  before the deadline cannot be delivered after it` (delivery deadline); `an org merge fences a live
  mission and cancels its undelivered commands`; `engaging the tenant stop ends live missions with
  tenant_stop`; `the platform kill state ends live missions with platform_kill`.
- [ ] Implement in `runReconcilerPass` (`taskReconciler.ts:123`, verified; a new guarded set, like
  set 6), `fenceAiOperatorTasks`, `engageAiTenantStop`. Run the `actionIntentStatusWriters` contract.
- [ ] Mount `control.ts`; whole API unit suite; commit.

**Tests:** Unit with `src/services/incidentMissions src/routes/incidentMissions
src/services/networkIsolation/service src/services/aiToolsIncident
src/services/actionIntents/actionIntentStatusWriters.contract.test.ts`; Integration with
`incidentMissionStopFence.integration.test.ts networkIsolationService.integration.test.ts
orgMergeRegistry.integration.test.ts`; Full API unit. **Verification:** integration suite on real
Postgres with the isolation start gate stubbed open in the test; device-side delivery and heartbeat
behavior cannot be verified until #10088 W07 activates (lab).

### Execution split and parallelism (W03b)

- PARALLEL GROUP A: Task 1 (`networkIsolation/service.ts`, `aiToolsIncident.ts`), Task 2
  (`cancellation.ts`). Then Task 3, Task 4, Task 5.
- **Opus:** all five (fence, concurrency, cancellation).

## W03c — Batch approval, measurement and handoff report

**Files:** create `apps/api/src/services/incidentMissions/{measurement,report,waitingRequests}.ts`
(+ tests), `apps/api/src/routes/incidentMissions/report.ts` (+ test),
`apps/api/src/__tests__/integration/incidentMissionBatchApproval.integration.test.ts`; modify
`routes/incidentMissions/index.ts`, the approval decision hook that appends events (location not
checked: `services/approvals/decideApprovalRequest.ts` or the intent fan-in).

### Task 1: Batch approval proof

- [ ] Red, `incidentMissionBatchApproval.integration.test.ts`: `the mission's waiting isolation cards
  pass loadHomogeneousBatch` (same organization, tool, action; supervised; agent-originated,
  `batchDecide.ts:184`, verified to exist); `one decideApprovalBatch call approves them all`; `a
  four-eyes card in the set fails the whole batch`; `the commander may approve the cards unless the
  approval rules forbid the requester` (record which, from the code); `each approved card appends
  mission_isolation_decided with batchId and batchSize`.
- [ ] Implement the event hook only; no change to `batchDecide.ts` unless the proof fails (then stop
  and report).
- [ ] Commit.

### Task 2: Waiting requests

- [ ] Red: `GET /incident-missions/:id/waiting-requests` returns qualifying requests preselected and
  model-judgment requests apart, never preselected; observe + `alerts:read` required.
- [ ] Implement. Commit.

### Task 3: Measurement (C10)

- [ ] Red, `measurement.test.ts` with a fixed event list: each segment; `approvalWaitIsLargestSegment`
  true, false and null cases; `stop latency from mission_stopped to the last
  mission_cancelled_before_delivery`.
- [ ] Implement. Commit (Sonnet-able).

### Task 4: Handoff report and early-release notice

- [ ] Red: `the report lists per-device state, last evidence time, isolation expiry, owner and open
  questions`; `a protected device or a missing check-in never reads as clean`; `a second export after a
  late result keeps the original stop event`; `opening or exporting grants no authority`; `a mission
  isolation released before its expiry (not by expiry) notifies the commander and recovery contacts`
  (hook into the isolation release event; location not checked).
- [ ] Implement `report.ts` and the route; mount. Whole API unit suite; commit.

**Tests:** Unit with `src/services/incidentMissions src/routes/incidentMissions`; Integration with
`incidentMissionBatchApproval.integration.test.ts`; Full API unit.

### Execution split and parallelism (W03c)

- Task 1 first. Then PARALLEL: Task 2 (`waitingRequests.ts`), Task 3 (`measurement.ts`). Then Task 4.
- **Opus:** Tasks 1, 2, 4. **Sonnet:** Task 3.

## W03d — Live Response tab and controls

**Files:** modify `apps/web/src/components/incidents/mission/ResponseTab.tsx`, `MissionTargets.tsx`,
`IncidentsPage.tsx`, `ActiveMissionIndicator.tsx`, locales × 8; create
`mission/WaitingRequestsPanel.tsx`, `mission/MissionControls.tsx`, `mission/PauseBanner.tsx`
(+ tests).

### Task 1: Waiting requests and batch approve

- [ ] Red: `qualifying requests preselected; model-judgment requests listed apart and unselected`;
  `Approve selected` runs the existing batch decide flow through `runAction` (one assertion);
  per-card results shown.
- [ ] Implement. Commit.

### Task 2: Controls

- [ ] Red: `stop uses ConfirmDialog and runAction`; `pause, resume, exclude and renew each use
  runAction`; `renew asks for a step-up`; `resume shows the 409 reasons`; `controls hidden without the
  permission`; `the incidents list Response column and the header indicator offer stop`.
- [ ] Implement. Commit.

### Task 3: Pause banner, stale marker, report

- [ ] Red: `a derived pause shows its basis and an acknowledge action`; `a stale view is marked`;
  `Download report saves the JSON`.
- [ ] Implement. Locales × 8. Commit.

**Tests:** `cd apps/web && npx vitest run src/components/incidents src/components/layout
src/lib/__tests__/no-silent-mutations.test.ts`. **Verification:** worktree stack walk of the five
drills as drill missions. **Execution:** three file-disjoint tasks, PARALLEL. **Sonnet**, Opus review.

## W03e — Docs for the first release

- [ ] Use the `update-breeze-docs` skill. Update `apps/docs/src/content/docs/features/incident-response.mdx`
  (declare, Response tab, stop, handoff, drills), `features/network-isolation.mdx` (isolation lifetime
  under a mission; release stays four-eyes), `features/ai-tasks.mdx` (the recipe), `features/ai-agents.mdx`
  (tenant AI stop). Say plainly that missions do not isolate without a person yet. No env var page
  change: the rollout is hosted-only.
- [ ] Commit `docs: outbreak mode first release (#14108 W03e)`. **Sonnet.**

---

## G1 — Gate: mission decision (owner)

Not a fixer task. The owner records on #14108, from O4's evidence pack: #10088 W07 (#10095) merged and
in a release; its canary passed; the field period the owner set at canary exit (D5) has elapsed; and
C10 across first-release missions shows approval wait as the largest segment of qualify-to-verified
time. Any item missing → W04a does not start.

## W04a — Mission decision for isolation (gated)

**Goal:** C12. A qualifying request is decided by the mission without a prompt; every failed gate
falls back to the batch card.

**Files:** migration slot `2027-02-20-120000-incident-mission-exposure-source.sql` (drop and re-add
`ai_unattended_exposure_source_chk` with `'incident_mission'`, `2026-09-16-ai-agents-policy-decide-foundations.sql:97`,
verified); modify `db/schema/aiUnattendedExposure.ts` (`AI_UNATTENDED_EXPOSURE_SOURCES`),
`services/actionIntents/policyDecide.ts`, `services/actionIntents/intentService.ts`
(`resolvePolicyDecisionState`, `:1279`, verified), `services/actionIntents/agentReleaseAuthority.ts`,
`services/actionIntents/exposureBudget.ts`, `services/incidentMissions/preview.ts` (decision mode),
`config/validate.ts` and env files (`OUTBREAK_MISSION_DECIDE_ENABLED`), C1 (`missionDecidesIsolation:
boolean` field, default false); create `apps/api/src/__tests__/integration/incidentMissionDecide.integration.test.ts`.

### Task 1: Stamping and key

- [ ] Red: `a mission-linked execute_containment intent for a mission_decides mission is stamped
  unattempted`; `every other intent's stamping is unchanged`; `MISSION_DECIDABLE_KEY is not in
  POLICY_DECIDABLE_TIER3` and `no agent policy can list it`; `MCP_UNATTENDED_TIER3_PRINCIPALS cannot
  reach it`.
- [ ] Implement. Commit.

### Task 2: The branch (C12)

- [ ] Red, unit: one test per `MissionDecideRefusal`, each degrading to a supervised card; D4: `agent
  in shadow decides`, `agent off does not`; `a non-qualifying device is never decided`; `vendor EDR
  isolation is never substituted`.
- [ ] Red, integration: `two workers deciding the same intent produce one approval and one exposure
  row`; `concurrency and total caps hold under parallel decisions`; `an ordinary agent's fleet budget
  sees the mission's exposure rows`; `pause, stop, expiry, policy change and device move at each
  boundary (before decide, between decide and claim, after claim) leave no undelivered command`.
- [ ] Implement `attemptMissionDecision` beside the agent-policy branch; read
  `services/aiAgents/verdictProfile.contract.test.ts` first and keep it green. Commit.

### Task 3: Release revalidation

- [ ] Red: `release refuses a mission-decided intent whose mission ended, whose tenant or kill epoch
  moved, whose target detached or stopped qualifying`; `release_containment stays four-eyes`.
- [ ] Implement in `agentReleaseAuthority.ts`. Whole API unit suite; commit.

**Tests:** Unit with `src/services/actionIntents src/services/aiAgents/verdictProfile.contract.test.ts`;
Integration with `incidentMissionDecide.integration.test.ts incidentMissionStopFence.integration.test.ts`;
Migration checks; Full API unit.
**Verification:** cannot be verified on devices until #10088 W07 activates; then O5.
**Execution:** sequential; **Opus** all.

## W04b — Decision mode in the UI (gated)

- [ ] Red: `the declare dialog shows "Mission decides isolation" only when the policy allows it and the
  flag is on`; `the policy section shows the toggle with a widening step-up`; `mission-decided events
  read "decided by the mission" with the commander named as accountable`.
- [ ] Implement in `DeclareMissionDialog.tsx`, `EmergencyResponseSection.tsx`, `MissionEventList.tsx`;
  locales × 8. **Sonnet.**

## W04c — Docs for the automated increment (gated)

- [ ] Update the W03e pages: what the mission decides, the caps, what still needs a person. **Sonnet.**

---

## Docs and verification summary

| Wave | Beyond unit tests |
|---|---|
| W00 | none (inert) |
| W01a, W01b | integration suites; stack walk after W01c |
| W01c | worktree stack walk |
| W02a, W02b | integration suites; drill mission on a worktree stack |
| W02c, W02d | worktree stack walk |
| W03a–c | integration suites; real delivery cannot be verified until #10088 W07 activates |
| W03d | the five drills as drill missions on a worktree stack (O2 repeats on hosted) |
| W03e | docs build |
| W04a–c | cannot be verified until #10088 W07 activates; then O5 pilot |

## Not verified by this plan

- How a task-linked reasoning run files an intent outside plan approval (W03a Task 1 gate).
- The notification entry point for on-call staff and the early-release hook (W02b Task 3, W03c Task 4).
- The `device_commands` status set that means "not delivered" (W03b Task 2).
- Whether `DeviceListView` can show an exact device-id set (W02d Task 2).
- Whether `featureLinks.ts` has an array cap to reuse (C1).
- Whether #12956 W05 edits `policyDecide.ts` or `agentReleaseAuthority.ts`.
- Hosted values of `AI_OPERATOR_TASKS_ENABLED` and `BREEZE_AI_AGENTS_ENABLED` (O1).
- Incident severity enum values used in C7's `newIncident`.

Nothing in this plan was run.
