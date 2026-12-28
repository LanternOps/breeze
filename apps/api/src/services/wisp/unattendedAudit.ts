/**
 * Wisp autonomy ladder W03b (#12956; plan D12, B26; spec §4.7): the audit of
 * an unattended Wisp attempt.
 *
 * Each phase of an attempt (the decision, and later the attempt's own phases)
 * writes at most one audit row, inserted in the SAME transaction as the change
 * it records, so the two commit or roll back together. Its id is derived, not
 * random: `wispUnattendedAuditId(intent, phase, action)` is a UUID v5 of
 * `<intent>:<phase>:<action>` under a fixed namespace, so two writers of the
 * same phase (a retry, a second reporter) collide on the primary key instead
 * of auditing it twice.
 *
 * A policy decision is never presented as a person's approval: the row is
 * the same one `attemptPolicyDecision` audits today (`action_intent.approved`
 * by the `ai_agent` actor with no person, initiated by `policy`), carrying
 * the §4.7 provenance.
 */
import type { auditLogs } from '../../db/schema/audit';
import { buildAuditLogParams, requestLikeFromSnapshot } from '../auditEvents';
import { uuidV5 } from '../../utils/uuid';
import type { WispUnattendedConsent } from './unattendedEligibility';

/** Fixed namespace of `wispUnattendedAuditId` (UUID v5). Never change it: the ids are durable. */
export const WISP_UNATTENDED_AUDIT_NS = '9ecab9e8-835b-4f96-ac17-63b48bbfe266';

/** The audit id of one phase of one attempt: UUID v5 of `<intent>:<phase>:<action>` (intent id lower-cased). */
export function wispUnattendedAuditId(intentId: string, phase: string, action: string): string {
  return uuidV5(WISP_UNATTENDED_AUDIT_NS, `${intentId.toLowerCase()}:${phase}:${action}`);
}

export interface WispDecisionAuditInput {
  intentId: string;
  orgId: string;
  actionName: string;
  argumentDigest: string;
  /** What the decision's evaluation bound. */
  consent: WispUnattendedConsent;
  /** The grantor of the run's grant (null when the grant row no longer names one). */
  grantorUserId: string | null;
  /** The level recorded on the proposal, and the resolver's reason for it. */
  level: string | null;
  levelReason: string | null;
  /** The `ai_unattended_exposure` row reserved for the attempt. */
  reservationId: string;
  policyAuthorizationKey: string;
  policySnapshotDigest: string;
  policyClassificationVersion: number;
  /** The decision's own times, as the authorising statement stored them (database clock). */
  decidedAt: string;
  releaseBy: string;
}

export type WispAuditRow = typeof auditLogs.$inferInsert;

/**
 * The decision's audit row (phase `decision`, action `authorized`), ready to
 * insert in the authorising transaction. `decisionTime` holds values read
 * at the decision (observation, exposure, the decision's own times): they are
 * kept for the audit only, and nothing later compares against them.
 */
export function buildWispDecisionAuditRow(input: WispDecisionAuditInput): WispAuditRow {
  const { consent } = input;
  const { actorType = 'ai_agent', partnerId: _partnerId, trigger: _trigger, ...row } = buildAuditLogParams(
    requestLikeFromSnapshot({}),
    {
      orgId: input.orgId,
      action: 'action_intent.approved',
      resourceType: 'action_intent',
      resourceId: input.intentId,
      actorType: 'ai_agent',
      initiatedBy: 'policy',
      result: 'success',
      details: {
        decidedVia: 'policy',
        initiatedBy: 'policy',
        outcome: 'authorized',
        actionName: input.actionName,
        argumentDigest: input.argumentDigest,
        source: 'ai_agent',
        agentId: consent.agentId,
        grantorUserId: input.grantorUserId,
        grantId: consent.grantId,
        grantRevisionId: consent.grantRevisionId,
        runId: consent.runId,
        level: input.level,
        levelReason: input.levelReason,
        qualification: { kind: 'wisp_promotion', promotionId: consent.promotionId },
        subject: { deviceId: consent.deviceId, serviceName: consent.serviceName, dispatchName: consent.dispatchName },
        promotionId: consent.promotionId,
        reservationId: input.reservationId,
        authorizedOperation: input.policyAuthorizationKey,
        policySnapshotDigest: input.policySnapshotDigest,
        policyClassificationVersion: input.policyClassificationVersion,
        policyKillEpoch: consent.killEpoch,
        decisionTime: {
          auditOnly: true,
          decidedAt: input.decidedAt,
          releaseBy: input.releaseBy,
          observation: consent.observation,
          exposure: consent.exposure,
        },
      },
    },
  );
  return {
    ...row,
    id: wispUnattendedAuditId(input.intentId, 'decision', 'authorized'),
    actorType,
    orgId: input.orgId,
    partnerId: null,
  };
}
