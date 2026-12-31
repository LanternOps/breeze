import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AiAgentActAssets,
  AiAgentKind,
  AiAgentLimits,
  AiAgentMode,
  AiAgentPolicySnapshot,
  AiAgentProtectedResources,
  AiAgentRecipients,
  AiAgentRunProfile,
  AiAgentRunStatus,
  AiAgentTriggerKind,
  AiAgentTriggers,
} from '@breeze/shared';
import { alertCorrelationGroups, alerts } from './alerts';
import { aiSessions } from './ai';
import { partnerAiModels } from './aiModelRegistry';
import { aiAgentSchedules } from './aiAgentSchedules';
import { devices } from './devices';
import { metricAnomalyIncidents } from './metricAnomalyIncidents';
import { organizations, partners } from './orgs';
import { tickets } from './portal';
import { reportRuns } from './reports';
import { users } from './users';

// Dual-ownership (#2135, spec §4.1): an agent belongs to EITHER one org
// (org_id set) OR a whole partner (partner_id set, org_id NULL). The XOR
// CHECK `ai_agents_one_owner_chk` lives in 2026-09-02-ai-agents.sql.
// Never hard-deleted: `disabled_at` is the soft delete and the partial
// unique indexes only consider live rows.
export const aiAgents = pgTable('ai_agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  kind: text('kind').$type<AiAgentKind>().notNull(),
  name: varchar('name', { length: 120 }).notNull(),
  enabled: boolean('enabled').notNull().default(false),
  mode: text('mode').$type<AiAgentMode>().notNull().default('off'),
  // AI model registry W02 (#7600): the offering this policy is bound to. The
  // legacy `model` column is no longer mapped (retired W08 #7606; W08b drops it).
  offeringId: uuid('offering_id'),
  offeringPartnerId: uuid('offering_partner_id'),
  toolAllowlist: jsonb('tool_allowlist').$type<string[]>().notNull().default([]),
  // Agent tool grants W2 (#13236): capability ids the operator chose in full in
  // the picker. A picker record with NO effect on authority: never merged,
  // snapshotted or read by the guardrail, admission or release; the picker and
  // the agents list use it to show ungranted operations for review.
  // CORE_TENANT_EXPORT_POLICY excludedOpen (same bucket as tool_allowlist).
  toolCapabilitiesChosen: text('tool_capabilities_chosen').array().notNull().default(sql`'{}'::text[]`),
  protectedResources: jsonb('protected_resources').$type<Partial<AiAgentProtectedResources>>().notNull().default({}),
  limits: jsonb('limits').$type<Partial<AiAgentLimits>>().notNull().default({}),
  triggers: jsonb('triggers').$type<Partial<AiAgentTriggers>>().notNull().default({}),
  recipients: jsonb('recipients').$type<Partial<AiAgentRecipients>>().notNull().default({}),
  // Wave 4 Part B (Task 6, #3826): per-script act-mode authorization — see
  // AiAgentActAssets's docstring. New column (migrations/2026-09-15-ai-agents-act-assets.sql);
  // registered CORE_TENANT_EXPORT_POLICY excludedOpen (open jsonb container,
  // same bucket as every other policy column on this table).
  actAssets: jsonb('act_assets').$type<Partial<AiAgentActAssets>>().notNull().default({}),
  instructions: text('instructions'),
  cooldownSeconds: integer('cooldown_seconds').notNull().default(900),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  disabledBy: uuid('disabled_by').references(() => users.id),
  // AI Suggested Fixes W2: nullable only for system-provisioned rows, which
  // must set provisionedBy instead (ai_agents_creator_chk).
  createdBy: uuid('created_by').references(() => users.id),
  provisionedBy: varchar('provisioned_by', { length: 64 }),
  lastUpdatedBy: uuid('last_updated_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  partnerKindUq: uniqueIndex('ai_agents_partner_kind_uq').on(table.partnerId, table.kind)
    .where(sql`${table.orgId} IS NULL AND ${table.disabledAt} IS NULL`),
  orgKindUq: uniqueIndex('ai_agents_org_kind_uq').on(table.orgId, table.kind)
    .where(sql`${table.disabledAt} IS NULL`),
  partnerIdx: index('ai_agents_partner_id_idx').on(table.partnerId),
  orgIdx: index('ai_agents_org_id_idx').on(table.orgId),
  offeringFk: foreignKey({
    columns: [table.offeringId, table.offeringPartnerId],
    foreignColumns: [partnerAiModels.id, partnerAiModels.partnerId],
    name: 'ai_agents_offering_fk',
  }).onDelete('set null'),
  offeringOrgPartnerFk: foreignKey({
    columns: [table.orgId, table.offeringPartnerId],
    foreignColumns: [organizations.id, organizations.partnerId],
    name: 'ai_agents_offering_org_partner_fk',
  }),
  offeringIdx: index('ai_agents_offering_idx').on(table.offeringId).where(sql`${table.offeringId} IS NOT NULL`),
}));

// Ledger (spec §4.2). org_id is ALWAYS the target org (the device's org), even
// for a partner-wide agent. Shape 1 RLS + device cascade + org-denormalized.
export const aiAgentRuns = pgTable('ai_agent_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id').notNull().references(() => aiAgents.id, { onDelete: 'restrict' }),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
  alertId: uuid('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
  // Phase 2 wave P2-1 (alert verdicts, migrations/2026-09-21-ai-agents-alert-verdicts.sql):
  // 'full' is the pre-existing run shape; 'verdict' scopes the run to
  // producing one ai_alert_verdicts row instead of a full triage/patch/
  // helpdesk turn. correlationGroupId is set only for a verdict run
  // evaluating a correlation group rather than a single alert.
  profile: text('profile').$type<AiAgentRunProfile>().notNull().default('full'),
  correlationGroupId: uuid('correlation_group_id')
    .references(() => alertCorrelationGroups.id, { onDelete: 'set null' }),
  // P2-2: the partner schedule whose occurrence admitted this sweep run.
  // ON DELETE SET NULL — a deleted schedule keeps its historical runs.
  // Lazy `(): AnyPgColumn =>` reference (not a plain `() =>` typed one):
  // aiAgentSchedules.ts imports `aiAgents` from this file for its own
  // agentId FK, so this is a genuine cross-file cycle, not merely a
  // same-file self-reference like `aiAlertVerdicts.supersededBy` — same
  // workaround, applied across the module boundary this time.
  scheduleId: uuid('schedule_id').references((): AnyPgColumn => aiAgentSchedules.id, { onDelete: 'set null' }),
  // P2-3 (#4190): the narrative ARTIFACT (`report_runs`), not the definition —
  // the trace links to something downloadable; the definition is
  // `report_runs.report_id`. ON DELETE SET NULL, same treatment as
  // scheduleId/alertId: run history survives artifact deletion. A plain
  // `() =>` reference is safe here: reports.ts imports only orgs/users, so
  // this edge introduces no cycle (and reports.sourceAiAgentScheduleId is
  // deliberately SQL-only for exactly that reason — see its comment).
  reportRunId: uuid('report_run_id').references(() => reportRuns.id, { onDelete: 'set null' }),
  sessionId: uuid('session_id').references(() => aiSessions.id, { onDelete: 'set null' }),
  // Wave 6 PR 3 (#3828): the triggering ticket for a `triggerKind==='ticket'`
  // run. ON DELETE SET NULL (run history survives ticket deletion — mirrors
  // alertId/deviceId's set-null-on-delete treatment, not action_intents'
  // ON DELETE RESTRICT composite FK, which exists for a different reason:
  // preserving requesting_agent_run_id attribution on an approval record).
  ticketId: uuid('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  // Wave 6 PR 4 (#3828): the triggering incident for a `triggerKind==='anomaly'`
  // run. ON DELETE SET NULL — run history survives incident deletion, same
  // treatment as alertId/deviceId/ticketId above. This is the ONE direction
  // of the ai_agent_runs <-> metric_anomaly_incidents relationship that gets
  // a real FK constraint (Drizzle AND SQL) — the reverse column,
  // metricAnomalyIncidents.agentRunId, deliberately has none, because both
  // tables are org-cascade members and a real mutual FK pair would be a
  // 2-node cycle tenantCascade.ts's topologicalCascadeOrder() cannot resolve
  // (see metricAnomalyIncidents.ts's docstring and the migration header for
  // the full account). No import-cycle concern either way:
  // metricAnomalyIncidents.ts imports neither this file nor `tickets`.
  anomalyIncidentId: uuid('anomaly_incident_id')
    .references(() => metricAnomalyIncidents.id, { onDelete: 'set null' }),
  triggerKind: text('trigger_kind').$type<AiAgentTriggerKind>().notNull(),
  triggerEventId: varchar('trigger_event_id', { length: 64 }),
  triggerRef: jsonb('trigger_ref').$type<Record<string, unknown>>().notNull().default({}),
  dedupeKey: varchar('dedupe_key', { length: 255 }).notNull(),
  modeAtStart: text('mode_at_start').$type<Exclude<AiAgentMode, 'off'>>().notNull(),
  policySnapshot: jsonb('policy_snapshot').$type<AiAgentPolicySnapshot>().notNull(),
  status: text('status').$type<AiAgentRunStatus>().notNull().default('queued'),
  summary: text('summary'),
  outcome: jsonb('outcome').$type<Record<string, unknown>>().notNull().default({}),
  intentIds: uuid('intent_ids').array().notNull().default(sql`'{}'::uuid[]`),
  turnCount: integer('turn_count').notNull().default(0),
  costCents: integer('cost_cents').notNull().default(0),
  // Execution plane W02 (spec §6.3). `workspaceId` carries NO Drizzle
  // `.references()` and no SQL FK: a real FK here plus
  // ai_run_workspaces.run_id -> ai_agent_runs would be a 2-node cycle
  // topologicalCascadeOrder() cannot resolve (the metric_anomaly_incidents
  // precedent above). The constrained edge lives on the child table.
  computeCpuMs: bigint('compute_cpu_ms', { mode: 'number' }),
  computeWallMs: bigint('compute_wall_ms', { mode: 'number' }),
  computeCents: integer('compute_cents'),
  computeReservedCents: integer('compute_reserved_cents'),
  // #9451: this attempt's compute settlement claim (every billing source).
  // Only the settle that sets it writes compute_cents, the rollups and the
  // credit debit intent; the enqueue_failed reclaim (a new attempt) clears it.
  computeSettledAt: timestamp('compute_settled_at', { withTimezone: true }),
  workspaceId: uuid('workspace_id'),
  errorCode: varchar('error_code', { length: 64 }),
  correlationId: varchar('correlation_id', { length: 64 }),
  queuedAt: timestamp('queued_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // AI Operator task linkage (#5205 W03, spec §6.2). All three NULL for every
  // legacy/standalone run, all three set for a task-linked one —
  // `ai_agent_runs_task_link_chk` enforces all-or-none. Admission identity is
  // (task_id, task_step_key, task_attempt_ordinal), unique where task_id is
  // not null; retries and lease recovery reuse the same tuple.
  //
  // `taskStepKey` is text, not the spec's `task_step_id` uuid: the thin slice
  // has no `ai_operator_task_steps` table, so an unbacked uuid would be a
  // string "resource id" pretending to be a key. P3-2 adds the steps table.
  //
  // The composite `(task_id, org_id) -> ai_operator_tasks(id, org_id)` FK is
  // SQL-ONLY (migrations/2026-10-14-100000-ai-operator-thin-slice.sql):
  // `aiOperatorTasks.ts` imports this module for its operation->run FK, so the
  // reverse Drizzle edge would be a module cycle. Postgres has the constraint
  // either way — same technique as `reports.sourceAiAgentScheduleId`.
  taskId: uuid('task_id'),
  taskStepKey: text('task_step_key'),
  taskAttemptOrdinal: integer('task_attempt_ordinal'),
  // Wisp W02 (Wisp design §4.3): the delegation grant + the revision this run
  // was admitted under. Both NULL for every non-Wisp run, both set otherwise
  // (`ai_agent_runs_grant_link_chk`). FKs (grant_revision_id, grant_id) ->
  // wisp_grant_revisions(id, grant_id) (ON DELETE SET NULL, erasure only) and
  // grant_id -> wisp_grants(id) (ON DELETE RESTRICT) are SQL-ONLY
  // (migrations/2027-01-04-100100-wisp-grants.sql), like `taskId` above.
  grantId: uuid('grant_id'),
  grantRevisionId: uuid('grant_revision_id'),
  // Wisp W07 (w00 A11): specialist lineage. A child run requested by Wisp's
  // assessment run carries depth 1, the requesting run and the grant revision
  // the request was made under; every other row is depth 0 with both NULL
  // (`ai_agent_runs_depth_chk`). FKs are SQL-ONLY
  // (migrations/2027-01-05-100400-wisp-specialist-lineage.sql): the
  // (requested_by_run_id, org_id) self-FK uses `ON DELETE SET NULL
  // (requested_by_run_id)`, which Drizzle cannot model.
  requestedByRunId: uuid('requested_by_run_id'),
  parentGrantRevisionId: uuid('parent_grant_revision_id'),
  depth: smallint('depth').notNull().default(0),
  // Wisp analysis sessions W03: analysis-chain lineage. A continuation carries
  // the run it continues, the chain's root and its depth (>= 1); a root is
  // depth 0 with both NULL (`ai_agent_runs_chain_chk`). The (pointer, org_id)
  // self-FKs and the two partial indexes are SQL-ONLY
  // (migrations/2027-01-27-130000-ai-analysis-run-lineage.sql): they use
  // `ON DELETE SET NULL (<pointer>)`, which Drizzle cannot model — the same
  // reason as `requestedByRunId` above.
  continuedFromRunId: uuid('continued_from_run_id'),
  chainRootRunId: uuid('chain_root_run_id'),
  chainDepth: smallint('chain_depth').notNull().default(0),
  // Spec §6.2: no prompt registry exists yet, so runs 1 and 4 of one task may
  // use different released prompts. That drift is accepted but must be
  // RECORDED. `resolvedModel` because runLoop.ts may fall back to the org's
  // LLM default rather than the policy snapshot's configured model.
  promptVersion: text('prompt_version'),
  resolvedModel: text('resolved_model'),
  // Execution plane W04 (spec §6.3): the frozen input allowlist of an
  // `analysis`-profile run — `{ handles, deviceIds, region }`. NULL for every
  // other profile. Read DEFENSIVELY (jsonb has no compile-time shape).
  stagedInputs: jsonb('staged_inputs').$type<AiAgentRunStagedInputs>(),
  /** AI model registry W03 (#7601): funding of the offering resolved at admission. NULL = admitted before W03. */
  fundingSource: text('funding_source').$type<'platform' | 'partner_key'>(),
  /** W03 (review finding 6): the offering admission resolved; the run dispatches this one or is blocked. No FK (provenance id). */
  admittedOfferingId: uuid('admitted_offering_id'),
  /** W09 (#7607): the offering that served the run's model tokens when it was a failover hop. */
  servedOfferingId: uuid('served_offering_id'),
  /** W09: that hop's funding. Sandbox compute stays on `fundingSource` (D7). */
  servedFundingSource: text('served_funding_source').$type<'platform' | 'partner_key'>(),
  /** W09: the hop index; a re-driven run resumes on this hop's reservation key. */
  servedFailoverHop: smallint('served_failover_hop'),
  /** W09: why it failed over; restores the ledger provenance on a re-driven run. */
  servedFailoverCause: text('served_failover_cause'),
  /** #7787: the offering the run was routed to BEFORE its failover (the ledger's failover_from_offering_id). No FK (provenance id). */
  servedFailoverFromOfferingId: uuid('served_failover_from_offering_id'),
}, (table) => ({
  // Tenant-scoped (see 2026-09-02-ai-agents.sql): a global unique on
  // dedupe_key is enforced below RLS and leaks cross-tenant existence.
  dedupeUq: unique('ai_agent_runs_org_dedupe_key_uq').on(table.orgId, table.dedupeKey),
  // Declares the tuple the action_intents AND ticket_drafts composite
  // tenant FKs reference. `id` is already PK, so this adds no new tenancy
  // invariant on its own — it exists so (requesting_agent_run_id, org_id) /
  // (run_id, org_id) have a target. Renamed from the original
  // ai_agent_runs_id_org_id_key (2026-09-05-a-agent-originated-intents.sql)
  // to ai_agent_runs_id_org_uq by 2026-09-25-ai-agents-ticket-triage.sql —
  // same physical index, new name only — see that migration's comment for
  // why (a second composite-FK dependent forced the rename).
  idOrgUq: unique('ai_agent_runs_id_org_uq').on(table.id, table.orgId),
  agentQueuedIdx: index('ai_agent_runs_agent_queued_idx').on(table.agentId, table.queuedAt.desc()),
  orgQueuedIdx: index('ai_agent_runs_org_queued_idx').on(table.orgId, table.queuedAt.desc()),
  // Wave 6 PR 1 (#3828, migrations/2026-09-17-ai-agent-runs-keyset-index.sql):
  // covers the org-wide keyset list's (org_id, queued_at DESC, id DESC) walk.
  // orgQueuedIdx above lacks the id tiebreaker a keyset needs and is kept
  // (not dropped) — see the migration header for why.
  orgQueuedIdIdx: index('ai_agent_runs_org_queued_id_idx').on(table.orgId, table.queuedAt.desc(), table.id.desc()),
  // jobs/aiAgentRunRecovery.ts: the runs that have not ended.
  openQueuedIdx: index('ai_agent_runs_open_queued_idx')
    .on(table.queuedAt, table.id)
    .where(sql`${table.status} IN ('queued', 'running')`),
  deviceIdx: index('ai_agent_runs_device_id_idx').on(table.deviceId),
  ticketIdx: index('ai_agent_runs_ticket_id_idx').on(table.ticketId),
  anomalyIncidentIdx: index('ai_agent_runs_anomaly_incident_id_idx').on(table.anomalyIncidentId),
  // Phase 2 wave P2-1: verdict admission counts only verdict-profile rows
  // (runService step 6b) — mirrors migrations/2026-09-21-ai-agents-alert-verdicts.sql's
  // ai_agent_runs_agent_profile_queued_idx.
  agentProfileQueuedIdx: index('ai_agent_runs_agent_profile_queued_idx')
    .on(table.agentId, table.orgId, table.profile, table.queuedAt.desc()),
  correlationGroupIdx: index('ai_agent_runs_correlation_group_idx')
    .on(table.correlationGroupId).where(sql`${table.correlationGroupId} IS NOT NULL`),
  // P2-2: mirrors migrations/2026-09-23-ai-agents-scheduled-sweeps.sql's
  // ai_agent_runs_schedule_idx.
  scheduleIdx: index('ai_agent_runs_schedule_idx')
    .on(table.scheduleId).where(sql`${table.scheduleId} IS NOT NULL`),
  // P2-6 (#4193, migrations/2026-09-30-ai-agents-impact.sql): serves the
  // rollup's tickets_triaged/narratives_delivered/full-profile scans — one
  // index covers all four passes (equality on profile, range on
  // finished_at).
  orgProfileFinishedIdx: index('ai_agent_runs_org_profile_finished_idx')
    .on(table.orgId, table.profile, table.finishedAt).where(sql`${table.finishedAt} IS NOT NULL`),
  // #4342 W5 retention (2027-01-23-130000, built CONCURRENTLY): the global
  // finished-run age scan (jobs/historyRetention/aiAgentRuns.ts), which the
  // org-leading index above cannot serve.
  finishedIdx: index('ai_agent_runs_finished_idx')
    .on(table.finishedAt).where(sql`${table.finishedAt} IS NOT NULL`),
  // W03 (#5208): AI Operator admission identity — one reasoning run per task
  // step and attempt (spec §6.2). Partial so legacy rows never collide.
  taskAdmissionUq: uniqueIndex('ai_agent_runs_task_admission_uq')
    .on(table.taskId, table.taskStepKey, table.taskAttemptOrdinal)
    .where(sql`${table.taskId} IS NOT NULL`),
}));

export type AiAgentRow = typeof aiAgents.$inferSelect;
/** Wisp analysis sessions W02 — what an analysis run's device frame covers. */
export type AnalysisScopeKind = 'devices' | 'site' | 'org';

/**
 * Wisp analysis sessions W02 — row classes inside an exportable dataset that
 * need a permission beyond the dataset's own (spec §4.4 "Permission").
 */
export type AnalysisSensitiveGate = 'security_events' | 'user_account_changes';

/**
 * Wisp analysis sessions W02 — the datasets an analysis run may export and the
 * sensitive gates it holds, evaluated once against the live grant ceiling when
 * the run is admitted and frozen into `staged_inputs`. Never re-derived from
 * the run principal (it has no role).
 */
export interface AiRunExportGrants {
  datasets: string[];
  sensitiveGates: AnalysisSensitiveGate[];
}

/**
 * Execution plane W04 — shape of `ai_agent_runs.staged_inputs`: the frozen
 * artifact handles and device set an `analysis` run may reach.
 *
 * W02 (Wisp analysis sessions) adds two OPTIONAL fields so a run admitted
 * before it still executes:
 * - `scope`: what the frozen `deviceIds` was expanded from. Absent on a
 *   pre-W02 run, which is read as an explicit device list.
 * - `exportGrants`: the frozen export authority. ABSENT MEANS LEGACY (the
 *   original seven datasets, no sensitive gate held), never "everything".
 */
export interface AiAgentRunStagedInputs {
  handles: string[];
  deviceIds: string[];
  region: 'eu' | 'us';
  scope?: { kind: AnalysisScopeKind; siteId: string | null; deviceCount: number };
  exportGrants?: AiRunExportGrants;
}

export type AiAgentRunRow = typeof aiAgentRuns.$inferSelect;
