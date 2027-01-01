import {
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations, partners, sites } from './orgs';
import { users } from './users';
import { deviceOwnershipEpochs } from './deviceOwnershipEpochs';
import { approvalRequests, approvalFactorEnum } from './approvals';
import { softwarePolicies } from './softwarePolicies';
import { aiToolExecutions } from './ai';
import type { AssuranceLevel } from '@breeze/shared';

// PAM Track 1: privileged access management.
//
// Three flows on one table, distinguished by `flow_type`:
//   * uac_intercept  — end-user UAC prompt captured by the agent, requests
//                      temporary admin via Breeze policy.
//   * tech_jit_admin — technician-initiated just-in-time admin grant against
//                      a device they're managing.
//   * ai_tool_action — a governed (tier>=2) Breeze Helper AI tool invocation
//                      (Phase 1 of security finding A, spec 2026-06-10);
//                      links back to ai_tool_executions via execution_id.
//
// Tenancy Shape 1: direct `org_id` column. site_id / partner_id are
// denormalized for ops queries (mirrors devices.ts). RLS policies key on
// breeze_has_org_access(org_id).

export const elevationFlowTypeEnum = pgEnum('elevation_flow_type', [
  'uac_intercept',
  'tech_jit_admin',
  'ai_tool_action',
]);

// Distinct from approval_status — adds auto_approved (allowlist hit, no
// human in the loop) and revoked (cancelled before expiry).
export const elevationStatusEnum = pgEnum('elevation_status', [
  'pending',
  'approved',
  'auto_approved',
  'denied',
  'expired',
  'revoked',
  // 'actuating' = Track 5 single-use guard. Atomic CAS from 'approved' by
  // the actuator route; row stays here until the agent reports completion
  // (Track 6 — JIT credential expiry / cleanup), at which point it flips to
  // 'expired' or 'revoked'.
  'actuating',
  // #8971: the end user declined a pending request on the device (Deny, the
  // dialog timed out, or it failed). Terminal; withdrawn_at/withdrawn_reason
  // are required by elevation_requests_status_timestamps_chk.
  'withdrawn',
]);

/**
 * #8971: why the end user's device withdrew a pending request. Byte-identical
 * to elevation_requests_withdrawn_reason_chk (last widened by
 * 2027-01-15-100000-pam-withdrawn-reason-user-cancelled.sql) and the agent's
 * pamdecline Reason constants. Append only: the CHECK lists the same values.
 *   user_cancelled — #10190 W07: the person chose "Cancel request" on the
 *                    waiting card after handing the request to IT.
 */
export const PAM_WITHDRAW_REASONS = ['user_denied', 'user_timeout', 'dialog_error', 'user_cancelled'] as const;
export type PamWithdrawReason = (typeof PAM_WITHDRAW_REASONS)[number];

/**
 * #10190: which on-device renderer carried an end-user elevation decision
 * (plan Global Constraints "Audit": assist | native | headless). Audit detail
 * only; never a column.
 */
export const PAM_PROMPT_RENDERERS = ['assist', 'native', 'headless'] as const;
export type PamPromptRenderer = (typeof PAM_PROMPT_RENDERERS)[number];

export const elevationAuditEventTypeEnum = pgEnum('elevation_audit_event_type', [
  'requested',
  'auto_approved',
  'approved',
  'denied',
  'expired',
  'revoked',
  'session_started',
  'session_ended',
  'command_executed',
  'evidence_attached',
  // #9517: the agent reported it could not act on the request.
  'device_unable',
  // #8971: the end user declined the pending request on the device.
  'withdrawn',
]);

export const elevationAuditActorEnum = pgEnum('elevation_audit_actor', [
  'end_user',
  'technician',
  'system',
  'policy',
]);

export const elevationRequests = pgTable(
  'elevation_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    // Tenancy (Shape 1)
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    siteId: uuid('site_id').references(() => sites.id),
    partnerId: uuid('partner_id').references(() => partners.id),

    // No FK to devices (PAM ownership epochs W2, #8204): the row is anchored to
    // the ownership epoch it was created in, (device_id, org_id, device_epoch)
    // -> device_ownership_epochs, DEFERRABLE INITIALLY IMMEDIATE, so it keeps
    // its original org after the device moves and survives the device's
    // deletion when it belongs to an earlier epoch (forward-looking: until W6
    // lifts the PAM move guard no actuated request can sit in an earlier
    // epoch, and an un-actuated one follows its device). The FK and the epoch guard
    // trigger (breeze_pam_chain_epoch_guard) are declared in
    // migrations/2026-12-23-150000-pam-chain-epoch-anchor.sql.
    deviceId: uuid('device_id').notNull(),
    // Set to the device's current ownership epoch on insert (the guard rejects
    // any other value); re-anchored with the device only while no actuation
    // references the request.
    deviceEpoch: integer('device_epoch').notNull(),

    flowType: elevationFlowTypeEnum('flow_type').notNull(),

    // Subject: who the elevation is FOR.
    // uac_intercept may have a NULL subject_user_id (OS-account-only end users).
    // tech_jit_admin requires subject_user_id (enforced by DB CHECK).
    subjectUserId: uuid('subject_user_id').references(() => users.id, { onDelete: 'set null' }),
    subjectUsername: varchar('subject_username', { length: 255 }).notNull(),

    reason: text('reason').notNull(),

    // What's being elevated — uac_intercept only.
    targetExecutablePath: text('target_executable_path'),
    targetExecutableHash: varchar('target_executable_hash', { length: 64 }),
    targetExecutableSigner: varchar('target_executable_signer', { length: 255 }),
    targetPublisher: varchar('target_publisher', { length: 255 }),

    status: elevationStatusEnum('status').notNull().default('pending'),
    revision: integer('revision').notNull().default(1),

    // Lifecycle (first-class timestamps per Todd).
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedReason: text('revoked_reason'),

    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    deniedByUserId: uuid('denied_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    denialReason: text('denial_reason'),

    // Cross-references (per spec).
    parentApprovalId: uuid('parent_approval_id').references(
      () => approvalRequests.id,
      { onDelete: 'set null' },
    ),
    softwarePolicyMatchId: uuid('software_policy_match_id').references(
      () => softwarePolicies.id,
      { onDelete: 'set null' },
    ),

    // ai_tool_action flow (Phase 1, spec 2026-06-10): links the PAM decision
    // back to the AI tool gate. ON DELETE SET NULL — historical elevations
    // outlive their execution rows; flow_shape_chk requires tool_name only.
    executionId: uuid('execution_id').references(() => aiToolExecutions.id, {
      onDelete: 'set null',
    }),
    toolName: varchar('tool_name', { length: 100 }),
    actionDigest: varchar('action_digest', { length: 64 }),
    riskTier: smallint('risk_tier'),

    // Level satisfied by the decision (1..4); DB-capped by
    // elevation_requests_decided_level_range_chk. `.$type` aligns the inferred
    // read type with that invariant (issue #1372).
    decidedAssuranceLevel: smallint('decided_assurance_level').$type<AssuranceLevel>(),
    decidedVia: approvalFactorEnum('decided_via'),
    authenticatorDeviceId: uuid('authenticator_device_id'),

    // Session info, set by the agent once the grant is exercised.
    sessionStartedAt: timestamp('session_started_at', { withTimezone: true }),
    sessionEndedAt: timestamp('session_ended_at', { withTimezone: true }),
    clientIp: inet('client_ip'),
    userAgent: text('user_agent'),

    // #9517: set when the agent reports it cannot act on this request (no
    // SYSTEM helper in the requester's session, ...). First report wins; a
    // still-pending request is closed as 'expired' in the same write. CHECK
    // elevation_requests_device_unable_chk (2027-01-02-180000 migration) keeps
    // the three together and bounds the code and detail.
    deviceUnableAt: timestamp('device_unable_at', { withTimezone: true }),
    deviceUnableReason: varchar('device_unable_reason', { length: 64 }),
    deviceUnableDetail: text('device_unable_detail'),

    // #8971: set when the agent reports the end user declined a pending
    // request (POST /agents/:id/elevation-requests/:requestId/withdraw).
    // Both are required by elevation_requests_status_timestamps_chk when
    // status = 'withdrawn'; the reason is bounded by
    // elevation_requests_withdrawn_reason_chk (PAM_WITHDRAW_REASONS).
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnReason: varchar('withdrawn_reason', { length: 32 }).$type<PamWithdrawReason>(),

    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    deviceIdIdx: index('elevation_requests_device_id_idx').on(table.deviceId),
    orgIdIdx: index('elevation_requests_org_id_idx').on(table.orgId),
    statusIdx: index('elevation_requests_status_idx').on(table.status),
    createdAtIdx: index('elevation_requests_created_at_idx').on(table.createdAt),
    // Composite-FK target: unique on (id, org_id) so elevation_audit can
    // reference it via FK. `id` is already PK so this adds no new tenancy
    // invariant — it just declares the tuple the composite FK references.
    // Mirrors organizations_id_partner_uq (2026-04-11-users-rls.sql §3).
    idOrgIdUq: unique('elevation_requests_id_org_id_key').on(table.id, table.orgId),
    deviceEpochFk: foreignKey({
      columns: [table.deviceId, table.orgId, table.deviceEpoch],
      foreignColumns: [deviceOwnershipEpochs.deviceId, deviceOwnershipEpochs.orgId, deviceOwnershipEpochs.epoch],
      name: 'elevation_requests_device_epoch_fkey',
    }),
    // Note: the partial / WHERE-clause indexes
    //   elevation_requests_org_pending_idx,
    //   elevation_requests_expires_at_idx,
    //   elevation_requests_parent_approval_id_idx,
    //   elevation_requests_software_policy_match_id_idx
    // are declared in the SQL migration only; Drizzle's index DSL doesn't
    // model partial indexes cleanly. They show up in pg_indexes and are
    // covered by the migration; db:check-drift ignores partial-index WHERE
    // clauses (see the precedent in devices.ts hot indexes added by
    // 2026-05-17-a / 2026-05-19).
  }),
);

export const pamDesiredStateEnum = ['active', 'cleanup'] as const;
export type PamDesiredState = (typeof pamDesiredStateEnum)[number];

export const pamObservedStateEnum = [
  'pending_dispatch', 'dispatched', 'received', 'verified_active',
  'cleanup_pending', 'cleaned', 'failed', 'legacy_untracked',
] as const;
export type PamObservedState = (typeof pamObservedStateEnum)[number];

export const pamResultKindEnum = ['received', 'verified_active', 'cleaned', 'failed'] as const;
export type PamResultKind = (typeof pamResultKindEnum)[number];

export const pamActuations = pgTable(
  'pam_actuations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id').notNull(),
    // Ownership epoch the actuation was created in (W2, #8204); immutable.
    deviceEpoch: integer('device_epoch').notNull(),
    elevationRequestId: uuid('elevation_request_id').notNull(),
    requestRevision: integer('request_revision').notNull(),
    generation: integer('generation').notNull(),
    desiredState: text('desired_state').notNull().$type<PamDesiredState>(),
    observedState: text('observed_state').notNull().$type<PamObservedState>(),
    currentCommandId: uuid('current_command_id'),
    targetExecutablePath: text('target_executable_path').notNull(),
    targetExecutableHash: varchar('target_executable_hash', { length: 64 }),
    subjectUsername: varchar('subject_username', { length: 255 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    cleanupRequestedAt: timestamp('cleanup_requested_at', { withTimezone: true }),
    cleanedAt: timestamp('cleaned_at', { withTimezone: true }),
    failureCode: varchar('failure_code', { length: 128 }),
    latestEvidence: jsonb('latest_evidence').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    requestRevisionUq: unique('pam_actuations_request_revision_key').on(
      table.elevationRequestId,
      table.requestRevision,
    ),
    idOrgUq: unique('pam_actuations_id_org_id_key').on(table.id, table.orgId),
    // Target of pam_actuation_results' epoch FK.
    idDeviceOrgEpochUq: unique('pam_actuations_id_device_org_epoch_key').on(
      table.id,
      table.deviceId,
      table.orgId,
      table.deviceEpoch,
    ),
    deviceEpochFk: foreignKey({
      columns: [table.deviceId, table.orgId, table.deviceEpoch],
      foreignColumns: [deviceOwnershipEpochs.deviceId, deviceOwnershipEpochs.orgId, deviceOwnershipEpochs.epoch],
      name: 'pam_actuations_device_epoch_fkey',
    }).onDelete('cascade'),
    requestOrgFk: foreignKey({
      columns: [table.elevationRequestId, table.orgId],
      foreignColumns: [elevationRequests.id, elevationRequests.orgId],
      name: 'pam_actuations_elevation_request_id_org_id_fkey',
    }).onDelete('cascade'),
    deviceGenerationIdx: index('pam_actuations_device_generation_idx').on(
      table.deviceId,
      table.generation,
    ),
    // The two reads of jobs/pamActuationSweep.ts.
    openCleanupIdx: index('pam_actuations_open_cleanup_idx')
      .on(table.updatedAt)
      .where(sql`${table.desiredState} = 'cleanup' AND ${table.observedState} <> 'cleaned'`),
    pendingDispatchIdx: index('pam_actuations_pending_dispatch_idx')
      .on(table.createdAt)
      .where(sql`${table.desiredState} = 'active' AND ${table.observedState} = 'pending_dispatch'`),
  }),
);

export const pamActuationResults = pgTable(
  'pam_actuation_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    observationId: uuid('observation_id').notNull(),
    orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id').notNull(),
    // Must equal the actuation's epoch (4-column FK below). The DB default 1
    // only exists so the column could be added without rewriting this
    // append-only table; writers always pass the actuation's value.
    deviceEpoch: integer('device_epoch').notNull().default(1),
    actuationId: uuid('actuation_id').notNull(),
    generation: integer('generation').notNull(),
    resultKind: text('result_kind').notNull().$type<PamResultKind>(),
    failureCode: varchar('failure_code', { length: 128 }),
    evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    observationUq: unique('pam_actuation_results_observation_key').on(
      table.actuationId,
      table.generation,
      table.resultKind,
      table.observationId,
    ),
    actuationOrgFk: foreignKey({
      columns: [table.actuationId, table.orgId],
      foreignColumns: [pamActuations.id, pamActuations.orgId],
      name: 'pam_actuation_results_actuation_id_org_id_fkey',
    }).onDelete('cascade'),
    actuationEpochFk: foreignKey({
      columns: [table.actuationId, table.deviceId, table.orgId, table.deviceEpoch],
      foreignColumns: [pamActuations.id, pamActuations.deviceId, pamActuations.orgId, pamActuations.deviceEpoch],
      name: 'pam_actuation_results_actuation_epoch_fkey',
    }).onDelete('cascade'),
    actuationGenerationIdx: index('pam_actuation_results_actuation_generation_idx').on(
      table.actuationId,
      table.generation,
    ),
  }),
);

export type ElevationRequest = typeof elevationRequests.$inferSelect;
export type NewElevationRequest = typeof elevationRequests.$inferInsert;
export type PamActuation = typeof pamActuations.$inferSelect;
export type NewPamActuation = typeof pamActuations.$inferInsert;
export type PamActuationResult = typeof pamActuationResults.$inferSelect;
export type NewPamActuationResult = typeof pamActuationResults.$inferInsert;

export const elevationAudit = pgTable(
  'elevation_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    // Denormalized org_id so the RLS policy is a direct Shape-1 check
    // (no JOIN through elevation_requests). Same pattern as
    // incident_evidence / incident_actions.
    orgId: uuid('org_id').notNull().references(() => organizations.id),

    // FK declared as a composite (elevation_request_id, org_id) →
    // elevation_requests(id, org_id) in the table-options block below.
    // No single-column .references() here — the composite FK is the only
    // DB-level tie, which guarantees the denormalized org_id matches the
    // parent's org_id (Shape-4 pattern, mirrors users_org_partner_fk).
    elevationRequestId: uuid('elevation_request_id').notNull(),

    eventType: elevationAuditEventTypeEnum('event_type').notNull(),
    actor: elevationAuditActorEnum('actor').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),

    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),

    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    // clock_timestamp(), not now(): the insert's own time, so the ledger
    // export's (created_at, id) walk never sees a late insert sort behind it (#4910).
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (table) => ({
    requestOccurredIdx: index('elevation_audit_request_id_occurred_at_idx').on(
      table.elevationRequestId,
      table.occurredAt,
    ),
    orgIdIdx: index('elevation_audit_org_id_idx').on(table.orgId),
    // #4910: per-org keyset traversal for the ledger export, in recorded order.
    orgCreatedIdIdx: index('elevation_audit_org_created_id_idx').on(
      table.orgId,
      table.createdAt,
      table.id,
    ),
    eventTypeIdx: index('elevation_audit_event_type_idx').on(table.eventType),
    // Composite FK: (elevation_request_id, org_id) →
    // elevation_requests(id, org_id). Structural guarantee that the
    // denormalized org_id always matches the parent row's org_id.
    // ON DELETE CASCADE preserves the original single-column FK semantics.
    elevationRequestOrgFk: foreignKey({
      columns: [table.elevationRequestId, table.orgId],
      foreignColumns: [elevationRequests.id, elevationRequests.orgId],
      name: 'elevation_audit_elevation_request_id_org_id_fkey',
    }).onDelete('cascade'),
  }),
);

export type ElevationAuditEntry = typeof elevationAudit.$inferSelect;
export type NewElevationAuditEntry = typeof elevationAudit.$inferInsert;
