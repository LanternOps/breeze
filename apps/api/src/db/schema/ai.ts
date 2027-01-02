import { pgTable, uuid, varchar, text, timestamp, boolean, jsonb, pgEnum, integer, real, numeric, smallint, index, uniqueIndex, check, foreignKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations } from './orgs';
import { users } from './users';
import { devices } from './devices';
import { portalUsers } from './portal';
import { actionIntents } from './actionIntents';
import { partnerAiModels } from './aiModelRegistry';
import type { AiTurnModel } from '@breeze/shared';

// ============================================
// Enums
// ============================================

export const aiSessionStatusEnum = pgEnum('ai_session_status', ['active', 'closed', 'expired']);
export const aiMessageRoleEnum = pgEnum('ai_message_role', ['user', 'assistant', 'system', 'tool_use', 'tool_result']);
// 'rejected': the approval lifecycle ended without an approval (denied,
// expired, wait ended). 'refused': the platform refused the call before it ran
// (guardrail, RBAC, rate limit, validation, ceiling; #10411).
export const aiToolStatusEnum = pgEnum('ai_tool_status', ['pending', 'approved', 'executing', 'completed', 'failed', 'rejected', 'refused']);
export const aiApprovalModeEnum = pgEnum('ai_approval_mode', [
  'per_step', 'action_plan', 'auto_approve', 'hybrid_plan',
]);
export const aiPlanStatusEnum = pgEnum('ai_plan_status', [
  'pending', 'approved', 'rejected', 'executing', 'completed', 'aborted',
]);
export const aiBudgetReservationStatusEnum = pgEnum('ai_budget_reservation_status', [
  'active', 'settled', 'indeterminate', 'released', 'expired',
]);

// ============================================
// AI Sessions
// ============================================

export const aiSessions = pgTable('ai_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  userId: uuid('user_id').references(() => users.id),
  deviceId: uuid('device_id').references(() => devices.id),
  status: aiSessionStatusEnum('status').notNull().default('active'),
  type: text('type').notNull().default('general'),
  title: varchar('title', { length: 255 }),
  // No default (W03 #7601): every insert names its model, a provenance
  // snapshot of the resolved offering (routing reads offering_id).
  model: varchar('model', { length: 100 }).notNull(),
  billingSource: text('billing_source', { enum: ['platform', 'partner_key'] }).notNull().default('platform'),
  catalogEntryId: uuid('catalog_entry_id'),
  catalogRevisionId: uuid('catalog_revision_id'),
  systemPrompt: text('system_prompt'),
  contextSnapshot: jsonb('context_snapshot'),
  // TOTAL input across the session — uncached + cache-read + cache-creation.
  // The SDK splits those three apart because they are priced differently, not
  // because only the first is "input"; see sumInputTokens in aiCostTracker.
  // Rows written before that fix carry the uncached slice only and read
  // implausibly low (an 8-turn session at 17 tokens); they are NOT backfilled,
  // since the split components were never persisted anywhere to recover from.
  totalInputTokens: integer('total_input_tokens').notNull().default(0),
  totalOutputTokens: integer('total_output_tokens').notNull().default(0),
  // Independent of the token columns above: cost comes from the SDK's own
  // total_cost_usd, or from per-component pricing when that is 0. It was
  // correct throughout — do not "reconcile" it against the token columns.
  totalCostCents: numeric('total_cost_cents', { precision: 20, scale: 6, mode: 'number' }).notNull().default(0),
  // Execution plane W02 (spec §6.3): sandbox compute settled onto the session.
  totalComputeCents: real('total_compute_cents').notNull().default(0),
  turnCount: integer('turn_count').notNull().default(0),
  maxTurns: integer('max_turns').notNull().default(50),
  sdkSessionId: varchar('sdk_session_id', { length: 255 }),
  lastActivityAt: timestamp('last_activity_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  flaggedAt: timestamp('flagged_at'),
  flaggedBy: uuid('flagged_by').references(() => users.id),
  flagReason: text('flag_reason'),
  // #4342 W4: set when transcript retention turned this session into a stub
  // (content gone, flag_reason too; accounting and flagged_at/by kept). The viewers show
  // "removed by retention" instead of an empty conversation.
  transcriptPurgedAt: timestamp('transcript_purged_at', { withTimezone: true }),
  delegantM365ConnectionId: uuid('delegant_m365_connection_id'),
  // AI for Office client principal (FK → portal_users). CHECKs in SQL:
  // ai_sessions_single_principal_check (never both user_id and client_user_id),
  // ai_sessions_client_principal_check (any client session — type matching the
  // `${host}_client` convention, e.g. 'excel_client'/'word_client' — ⇒ set).
  // Partial index ai_sessions_client_user_id_idx created via SQL migration.
  clientUserId: uuid('client_user_id').references(() => portalUsers.id),
  // AI for Office: the name of the Excel workbook the session happened in,
  // captured at create time so the per-user history list can tag/filter by
  // file. Nullable (older rows, non-Office sessions). Added in
  // 2026-06-13-c-ai-sessions-workbook-name.sql.
  workbookName: varchar('workbook_name', { length: 500 }),
  // AI agent principal (spec §3.3). CHECK ai_sessions_single_principal_check
  // (at most one of user_id/client_user_id/agent_id) and
  // ai_sessions_agent_type_check (type='agent' ⇒ agent_id set) live in
  // 2026-09-02-ai-agents.sql. FK is declared in SQL to avoid a circular import
  // (aiAgents.ts imports aiSessions for ai_agent_runs.session_id).
  agentId: uuid('agent_id'),
  // Topology M4-D2 (#6000): the ONE site a topology investigation is pinned to.
  // Server-owned (set only by createSession from an authorized topology page
  // context), immutable (trigger), required iff type = 'topology' (CHECK), and
  // a same-scope composite FK (topology_site_id, org_id) -> sites(id, org_id)
  // DEFERRABLE INITIALLY IMMEDIATE — all declared in
  // 2026-11-07-110000-ai-sessions-topology-site.sql.
  topologySiteId: uuid('topology_site_id'),
  // AI model registry W02 (#7600): the offering this session is bound to
  // (backfilled for live sessions by the boot reconcile; routing reads `model`
  // until W03). Composite FKs + a cross-partner org-change guard in
  // 2026-11-14-100400.
  offeringId: uuid('offering_id'),
  offeringPartnerId: uuid('offering_partner_id'),
  options: jsonb('options').$type<Record<string, unknown>>(),
  // AI model registry W03 (#7601, W05 spike): the last cumulative Agent SDK
  // modelUsage billed for this session (SdkUsageSnapshot). Advanced only in a
  // settlement transaction, as a component-wise high-water mark — except a
  // regressed turn's re-baseline, which is stored as-is (#7700 finding 3).
  sdkUsageSnapshot: jsonb('sdk_usage_snapshot').$type<Record<string, unknown> | null>(),
  // AI model registry W05 (#7603): what ran the session's last turn (an
  // AiTurnModel: served model + applied options), written when `turn_model`
  // is published. The object-only CHECK lives in SQL:
  // 2026-11-29-100100-ai-sessions-last-turn-model.sql.
  lastTurnModel: jsonb('last_turn_model').$type<AiTurnModel | null>(),
  // AI model registry W05 (#7603): the session this one continues (a model
  // switch that could not resume). Server-owned: written only by
  // insertContinuationSession, never from a request body. Composite same-org
  // self-FK (continued_from_session_id, org_id) → (id, org_id), ON DELETE SET
  // NULL (continued_from_session_id), DEFERRABLE INITIALLY IMMEDIATE, and a
  // not-self CHECK — declared in 2026-11-29-100200-ai-sessions-continued-from.sql.
  continuedFromSessionId: uuid('continued_from_session_id'),
  // Wisp W04 (#9910): the delegation grant + the revision this session was
  // created under (both-or-none CHECK ai_sessions_wisp_grant_pair_chk). The FK
  // (wisp_grant_revision_id, wisp_grant_id) -> wisp_grant_revisions(id,
  // grant_id) ON DELETE SET NULL is SQL-only (same rule as agent_id) —
  // declared in 2027-01-04-110200-wisp-threads.sql. Server-owned: written only
  // by createSession, never from a request body.
  wispGrantId: uuid('wisp_grant_id'),
  wispGrantRevisionId: uuid('wisp_grant_revision_id'),
  // #11990 W01: set while a person has paused card-free approvals in this
  // chat; null when it is not paused. Read and written only by
  // services/aiSessionPause.ts.
  pausedAt: timestamp('paused_at', { withTimezone: true }),
}, (table) => ({
  orgIdIdx: index('ai_sessions_org_id_idx').on(table.orgId),
  topologySiteIdx: index('ai_sessions_topology_site_idx').on(table.topologySiteId, table.orgId).where(sql`${table.topologySiteId} IS NOT NULL`),
  idOrgIdx: uniqueIndex('ai_sessions_id_org_uidx').on(table.id, table.orgId),
  userIdIdx: index('ai_sessions_user_id_idx').on(table.userId),
  statusIdx: index('ai_sessions_status_idx').on(table.status),
  // #4342 W4 retention scan (2027-01-24-120100).
  retentionScanIdx: index('ai_sessions_retention_scan_idx').on(table.orgId, table.lastActivityAt).where(sql`${table.flaggedAt} IS NULL`),
  // flaggedAt partial index created via SQL migration (WHERE flagged_at IS NOT NULL)
  offeringFk: foreignKey({
    columns: [table.offeringId, table.offeringPartnerId],
    foreignColumns: [partnerAiModels.id, partnerAiModels.partnerId],
    name: 'ai_sessions_offering_fk',
  }).onDelete('set null'),
  offeringOrgPartnerFk: foreignKey({
    columns: [table.orgId, table.offeringPartnerId],
    foreignColumns: [organizations.id, organizations.partnerId],
    name: 'ai_sessions_offering_org_partner_fk',
  }),
  offeringIdx: index('ai_sessions_offering_idx').on(table.offeringId).where(sql`${table.offeringId} IS NOT NULL`),
  continuedFromIdx: index('ai_sessions_continued_from_idx').on(table.continuedFromSessionId).where(sql`${table.continuedFromSessionId} IS NOT NULL`),
}));

// ============================================
// AI Messages
// ============================================

export const aiMessages = pgTable('ai_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: uuid('session_id').notNull().references(() => aiSessions.id, { onDelete: 'cascade' }),
  role: aiMessageRoleEnum('role').notNull(),
  content: text('content'),
  contentBlocks: jsonb('content_blocks'),
  toolName: varchar('tool_name', { length: 100 }),
  toolInput: jsonb('tool_input'),
  toolOutput: jsonb('tool_output'),
  toolUseId: varchar('tool_use_id', { length: 100 }),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  // #13042: by session, and by session and time (the Tool discovery report).
  sessionCreatedIdx: index('ai_messages_session_created_idx').on(table.sessionId, table.createdAt),
  roleIdx: index('ai_messages_role_idx').on(table.role)
}));

/**
 * How a called tool reached the model (#12421 W01). The migration's
 * ai_tool_executions_discovery_chk lists exactly these values, in this order
 * (aiToolSearchEvents.contract.test.ts).
 */
export const AI_TOOL_DISCOVERY = ['always_loaded', 'searched_this_turn', 'loaded_earlier', 'unknown'] as const;
export type AiToolDiscovery = (typeof AI_TOOL_DISCOVERY)[number];

// ============================================
// AI Tool Executions (audit trail)
// ============================================

export const aiToolExecutions = pgTable('ai_tool_executions', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: uuid('session_id').notNull().references(() => aiSessions.id, { onDelete: 'cascade' }),
  messageId: uuid('message_id').references(() => aiMessages.id, { onDelete: 'set null' }),
  toolName: varchar('tool_name', { length: 100 }).notNull(),
  toolInput: jsonb('tool_input').notNull(),
  toolOutput: jsonb('tool_output'),
  status: aiToolStatusEnum('status').notNull().default('pending'),
  approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at'),
  commandId: uuid('command_id'),
  durationMs: integer('duration_ms'),
  errorMessage: text('error_message'),
  delegantToolCallId: varchar('delegant_tool_call_id', { length: 64 }),
  // Links this execution ledger row to the durable action_intents row it was
  // created for (Tier-3 chat flow only — services/actionIntents/intentService.ts's
  // createActionIntent). NULL for legacy Tier-2 per_step / helper-PAM
  // executions, which never go through the intents layer. Set in
  // 2026-07-18-c-ai-executions-intent-id.sql; used by
  // loadSelfDecidableExecution (services/aiAgent.ts) to detect intent-backed executions and refuse to
  // report a self-approval success for them (whole-branch review CRITICAL-3).
  intentId: uuid('intent_id').references(() => actionIntents.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
  // How the called tool reached the model this turn (#12421 W01): stamped
  // provisionally by the pre/post hooks from the session's discovery
  // observer, reconciled by tool_use_id at the turn flush
  // (services/aiToolDiscoveryLedger.ts). NULL on rows written before W01.
  discovery: text('discovery').$type<AiToolDiscovery>(),
  // The SDK's tool-use id for this call (PreToolUseCallback.toolUseId); the
  // reconcile key. NULL when the SDK sent none. No index: the reconcile
  // filters by session_id first.
  toolUseId: varchar('tool_use_id', { length: 100 })
}, (table) => ({
  sessionIdIdx: index('ai_tool_executions_session_id_idx').on(table.sessionId),
  statusIdx: index('ai_tool_executions_status_idx').on(table.status),
  createdAtIdx: index('ai_tool_executions_created_at_idx').on(table.createdAt),
  discoveryChk: check('ai_tool_executions_discovery_chk', sql`${table.discovery} IS NULL OR ${table.discovery} IN (${sql.raw(AI_TOOL_DISCOVERY.map((v) => `'${v}'`).join(', '))})`)
}));

// ============================================
// AI Tool Search Events (tool-discovery telemetry, #12421 W01)
// ============================================
//
// One `search` row per ToolSearch in a chat turn and one `turn` row per turn.
// Session-keyed FK child of ai_sessions with no org_id (parent-FK-join RLS,
// registered in PARENT_FK_JOIN_POLICY_TABLES); deliberately absent from the
// org cascade / merge / export registries, like ai_tool_executions. Migration:
// 2027-01-30-140000-ai-tool-search-events.sql.

export const aiToolSearchEvents = pgTable('ai_tool_search_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: uuid('session_id').notNull().references(() => aiSessions.id, { onDelete: 'cascade' }),
  turnMessageId: uuid('turn_message_id').references(() => aiMessages.id, { onDelete: 'set null' }),
  kind: text('kind').$type<'search' | 'turn'>().notNull(),
  toolUseId: varchar('tool_use_id', { length: 100 }),
  roundTripId: varchar('round_trip_id', { length: 100 }),
  surface: text('surface').notNull(),
  surfaceFingerprint: text('surface_fingerprint').notNull(),
  query: text('query'),
  maxResults: integer('max_results'),
  selectMode: boolean('select_mode'),
  resultToolNames: text('result_tool_names').array().notNull().default(sql`'{}'::text[]`),
  calledToolNames: text('called_tool_names').array().notNull().default(sql`'{}'::text[]`),
  totalDeferred: integer('total_deferred'),
  empty: boolean('empty'),
  searches: integer('searches'),
  searchOnlyRoundTrips: integer('search_only_round_trips'),
  workRoundTrips: integer('work_round_trips'),
  firstCallAfterSearches: integer('first_call_after_searches'),
  aborted: boolean('aborted'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  sessionIdIdx: index('ai_tool_search_events_session_id_idx').on(table.sessionId),
  createdAtIdx: index('ai_tool_search_events_created_at_idx').on(table.createdAt),
  resultToolNamesIdx: index('ai_tool_search_events_result_tool_names_gin_idx').using('gin', table.resultToolNames),
  kindChk: check('ai_tool_search_events_kind_chk', sql`${table.kind} IN ('search', 'turn')`),
  queryLenChk: check('ai_tool_search_events_query_len_chk', sql`${table.query} IS NULL OR octet_length(${table.query}) <= 1024`)
}));

// ============================================
// AI Cost Usage (daily/monthly aggregates)
// ============================================

export const aiCostUsage = pgTable('ai_cost_usage', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  period: varchar('period', { length: 10 }).notNull(), // 'daily' or 'monthly'
  periodKey: varchar('period_key', { length: 10 }).notNull(), // '2026-02-06' or '2026-02'
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  totalCostCents: numeric('total_cost_cents', { precision: 20, scale: 6, mode: 'number' }).notNull().default(0),
  // Execution plane W02 (spec §6.3): sandbox compute rolled up per period.
  computeCents: real('compute_cents').notNull().default(0),
  sessionCount: integer('session_count').notNull().default(0),
  messageCount: integer('message_count').notNull().default(0),
  toolExecutionCount: integer('tool_execution_count').notNull().default(0),
  // Most-recent-writer label, not a per-source cost split; deductions are decided per turn, never from this column.
  billingSource: text('billing_source', { enum: ['platform', 'partner_key'] }).notNull().default('platform'),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  orgPeriodIdx: uniqueIndex('ai_cost_usage_org_period_idx').on(table.orgId, table.period, table.periodKey)
}));

// ============================================
// AI Budgets (per-org configuration)
// ============================================

export const aiBudgets = pgTable('ai_budgets', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id).unique(),
  enabled: boolean('enabled').notNull().default(true),
  monthlyBudgetCents: integer('monthly_budget_cents'),
  dailyBudgetCents: integer('daily_budget_cents'),
  maxTurnsPerSession: integer('max_turns_per_session').notNull().default(50),
  messagesPerMinutePerUser: integer('messages_per_minute_per_user').notNull().default(20),
  messagesPerHourPerOrg: integer('messages_per_hour_per_org').notNull().default(200),
  approvalMode: aiApprovalModeEnum('approval_mode').notNull().default('per_step'),
  // #4388 — pre-cap alert ladder. NULL = inherit default [50,80,95]; [] = off.
  // Property name must equal the partner-JSONB key so the AI_BUDGET_FIELDS
  // merge loop in effectiveSettings.ts reads both sides with one name.
  alertThresholdPercents: integer('alert_threshold_pcts').array(),
  // Execution plane W02 (spec §6.3): daily per-org sandbox compute ceiling.
  maxComputeCentsPerDay: integer('max_compute_cents_per_day').notNull().default(500),
  // #6476 — raises every per-tool AI/MCP rate limit (TOOL_RATE_LIMITS) by this
  // factor: ceil(limit × multiplier). 1 = shipped limits. Never lowers or
  // removes a limit; the CHECK pins it to 1–10. Same property name as the
  // partner-JSONB key, for the AI_BUDGET_FIELDS merge.
  toolRateLimitMultiplier: integer('tool_rate_limit_multiplier').notNull().default(1),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  toolRateLimitMultiplierRange: check(
    'ai_budgets_tool_rate_limit_multiplier_chk',
    sql`${table.toolRateLimitMultiplier} BETWEEN 1 AND 10`,
  ),
}));

// ============================================
// AI Budget Reservations — durable pre-dispatch spend fence (RLS shape 1)
// ============================================

export const aiBudgetReservations = pgTable('ai_budget_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull(),
  sessionId: uuid('session_id'),
  billingSource: text('billing_source', { enum: ['platform', 'partner_key'] }).notNull(),
  // #5557: which cap this hold was admitted against. 'technician' is every
  // operator-facing surface; 'client' is the Office add-in, which also carries
  // the client_ai_org_policies sub-cap. The ORG cap stays global (settled
  // client spend already lands in ai_cost_usage), so only the client sub-cap's
  // in-flight sum is namespace-filtered.
  namespace: text('namespace', { enum: ['technician', 'client'] }).notNull().default('technician'),
  dailyPeriodKey: varchar('daily_period_key', { length: 10 }).notNull(),
  monthlyPeriodKey: varchar('monthly_period_key', { length: 7 }).notNull(),
  uncapped: boolean('uncapped').notNull().default(false),
  // NUMERIC retains the existing fractional-cent accounting without binary
  // floating-point comparisons at the admission boundary.
  reservedCostCents: numeric('reserved_cost_cents', { precision: 20, scale: 6 }).notNull(),
  actualCostCents: numeric('actual_cost_cents', { precision: 20, scale: 6 }),
  status: aiBudgetReservationStatusEnum('status').notNull().default('active'),
  settlementFingerprint: varchar('settlement_fingerprint', { length: 64 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  indeterminateAt: timestamp('indeterminate_at', { withTimezone: true }),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  // A reservation holds the org's ENTIRE remaining cap, so an unsettled one is
  // a denial of the tenant's own budget. `expires_at` bounds that: admission
  // ignores rows past it, and `jobs/aiBudgetReservationSweep.ts` relabels them.
  // Mirrors the column's SQL DEFAULT so an insert that omits it still gets a
  // bounded reservation rather than failing (or, worse, an immortal one).
  expiresAt: timestamp('expires_at', { withTimezone: true })
    .notNull()
    .default(sql`now() + interval '30 minutes'`),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
  expiryReason: varchar('expiry_reason', { length: 32 }),
  // AI model registry W03 (#7601, spec §9.2): the TurnBinding this reservation
  // claimed. Settlement only bills a rate bound here.
  modelBinding: jsonb('model_binding').$type<Record<string, unknown> | null>(),
  // A settlement deferred by org-lock contention, replayed by the sweep.
  pendingSettlement: jsonb('pending_settlement').$type<Record<string, unknown> | null>(),
  // #7773: turn-time rate of each unbound BYOK refusal-fallback key, written
  // by settleInvocation from the connection's offering (first write wins) and
  // verified by the settlement transaction, so a deferred replay settles at it.
  unboundRateAttestations: jsonb('unbound_rate_attestations').$type<Record<string, unknown> | null>(),
  // Replay dead-letter (#7700 finding 5): failed replays so far, the last
  // scrubbed error, and when it was given up on (excluded from replay).
  pendingSettlementAttempts: integer('pending_settlement_attempts').notNull().default(0),
  pendingSettlementError: varchar('pending_settlement_error', { length: 128 }),
  pendingSettlementDeadAt: timestamp('pending_settlement_dead_at', { withTimezone: true }),
  // Exactly-once keyed platform credit debit (`ai-settlement:<id>`). `due` is
  // set only by a ledger settlement of platform spend; failed = terminal (4xx
  // or retries exhausted), excluded from the sweep's retry and operator-visible.
  creditsDebitDueAt: timestamp('credits_debit_due_at', { withTimezone: true }),
  creditsDebitedAt: timestamp('credits_debited_at', { withTimezone: true }),
  creditsDebitFailedAt: timestamp('credits_debit_failed_at', { withTimezone: true }),
  creditsDebitError: varchar('credits_debit_error', { length: 128 }),
  creditsDebitAttempts: integer('credits_debit_attempts').notNull().default(0),
}, (table) => ({
  orgIdempotencyIdx: uniqueIndex('ai_budget_reservations_org_idempotency_uidx')
    .on(table.orgId, table.idempotencyKey),
  activePeriodIdx: index('ai_budget_reservations_active_period_idx')
    .on(table.orgId, table.dailyPeriodKey, table.monthlyPeriodKey, table.status),
  namespacePeriodIdx: index('ai_budget_reservations_namespace_period_idx')
    .on(table.orgId, table.namespace, table.dailyPeriodKey, table.monthlyPeriodKey, table.status),
  // Partial indexes created via SQL migration
  // (ai_budget_reservations_expiry_sweep_idx, WHERE status IN ('active','indeterminate');
  // W03: _pending_settlement_idx, _credits_undebited_idx, _credits_debit_failed_idx,
  // _pending_replay_idx, _pending_dead_idx; W05: _session_turn_idx, WHERE session_id IS NOT NULL; CHECK
  // ai_budget_reservations_credits_debit_attempts_chk, _pending_settlement_attempts_chk).
  // Composite (session_id, org_id) FK is SQL-only because Drizzle cannot
  // express PostgreSQL's column-specific ON DELETE SET NULL (session_id).
}));

// ============================================
// AI credit debits (#9451, #7717) — durable outbox for keyed platform credit
// debits with no budget reservation: sandbox compute ('compute', source_id =
// ai_agent_runs.id) and unreserved token settlements ('invocation', source_id =
// the first ai_invocations.id). Written in the transaction of the spend it
// bills; retried by the sweep; terminal failures re-driven by an operator
// under the SAME idempotency_key and cost_cents. RLS shape 1.
// ============================================

export const aiCreditDebits = pgTable('ai_credit_debits', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  source: varchar('source', { length: 16 }).$type<'compute' | 'invocation'>().notNull(),
  // No FK on purpose (see the migration): identity is the idempotency key.
  sourceId: uuid('source_id').notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),
  costCents: numeric('cost_cents', { precision: 20, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  debitedAt: timestamp('debited_at', { withTimezone: true }),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  error: varchar('error', { length: 128 }),
  attempts: integer('attempts').notNull().default(0),
}, (table) => ({
  idempotencyKeyIdx: uniqueIndex('ai_credit_debits_idempotency_key_uidx').on(table.idempotencyKey),
  orgIdx: index('ai_credit_debits_org_idx').on(table.orgId),
  sourceCheck: check('ai_credit_debits_source_check', sql`${table.source} IN ('compute', 'invocation')`),
  costPositiveCheck: check('ai_credit_debits_cost_positive_check', sql`${table.costCents} > 0`),
  attemptsCheck: check('ai_credit_debits_attempts_check', sql`${table.attempts} >= 0`),
  // Partial indexes created via SQL migration: ai_credit_debits_undelivered_idx,
  // ai_credit_debits_failed_idx.
}));

// ============================================
// AI Budget Alert Events (#4388) — durable outbox, one row per threshold
// crossing per (org, period, period_key). RLS shape 1.
// ============================================

export const aiBudgetAlertEvents = pgTable('ai_budget_alert_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  period: text('period', { enum: ['daily', 'monthly'] }).notNull(),
  periodKey: varchar('period_key', { length: 10 }).notNull(),
  thresholdPct: smallint('threshold_pct').notNull(),
  capCents: integer('cap_cents').notNull(),
  usedCents: integer('used_cents').notNull(),
  billingSource: text('billing_source', { enum: ['platform', 'partner_key'] }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  deliveryAttempts: integer('delivery_attempts').notNull().default(0),
  lastDeliveryError: text('last_delivery_error'),
  recipientCount: integer('recipient_count'),
}, (table) => ({
  orgPeriodRungIdx: uniqueIndex('ai_budget_alert_events_org_period_rung_uidx')
    .on(table.orgId, table.period, table.periodKey, table.thresholdPct),
  undeliveredIdx: index('ai_budget_alert_events_undelivered_idx')
    .on(table.createdAt)
    .where(sql`${table.deliveredAt} IS NULL`),
}));

// ============================================
// AI Action Plans (multi-step approval)
// ============================================

export const aiActionPlans = pgTable('ai_action_plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  // ON DELETE CASCADE since #4342 W4 (2027-01-24-120000): a retention stub is hard-deleted with its plans.
  sessionId: uuid('session_id').notNull().references(() => aiSessions.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  status: aiPlanStatusEnum('status').notNull().default('pending'),
  steps: jsonb('steps').notNull(),           // Array<ActionPlanStep>
  currentStepIndex: integer('current_step_index').notNull().default(0),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: timestamp('approved_at'),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  sessionIdIdx: index('ai_action_plans_session_id_idx').on(table.sessionId),
  statusIdx: index('ai_action_plans_status_idx').on(table.status),
}));

// ============================================
// AI Screenshots (temporary storage for vision analysis)
// ============================================

export const aiScreenshots = pgTable('ai_screenshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  // ON DELETE CASCADE since #4342 W4 (2027-01-24-120000). The retention job
  // never relies on it: it expires a session's screenshots first so
  // helperScreenshotRetention removes the file, and deletes a stub only once
  // none remain (a cascaded row would orphan its file).
  sessionId: uuid('session_id').references(() => aiSessions.id, { onDelete: 'cascade' }),
  storageKey: varchar('storage_key', { length: 500 }).notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  capturedBy: varchar('captured_by', { length: 50 }).notNull().default('agent'),
  reason: varchar('reason', { length: 200 }),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  deviceIdIdx: index('ai_screenshots_device_id_idx').on(table.deviceId),
  orgIdIdx: index('ai_screenshots_org_id_idx').on(table.orgId),
  expiresAtIdx: index('ai_screenshots_expires_at_idx').on(table.expiresAt),
}));
