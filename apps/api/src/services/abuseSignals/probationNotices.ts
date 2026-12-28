import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { partnerTrustMode } from '../../config/partnerTrustMode';
import { opsText, type OpsAlertMessage } from '../opsAlerts';
import { trustQueueUrl } from '../trustQueueUrl';
import type { ComputedSignal } from './types';

const PROBATION_PAID = 'trust.probation_paid';
const PROBATION_INSTALLER_REFUSED = 'trust.probation_installer_refused';

/**
 * Two moments at which an operator should look at a partner on probation: it
 * has paid, or it tried to hand out an installer and was refused. Neither is
 * evidence of abuse (every genuine customer does both), so they are recorded
 * at `info` and delivered through `notifyOnce`. Do not raise them to `alert`:
 * an open alert-severity row is the `unresolved_alert` promotion blocker, so
 * paying would then keep the partner on probation.
 *
 * Computed for every partner on probation each sweep, so persistence resolves a
 * row as soon as the condition ends (see its `trust.*` rule). MUST run inside
 * a system DB context.
 */
export async function computeProbationNotices(): Promise<ComputedSignal[]> {
  if (partnerTrustMode() === 'off') return [];

  // past_due keeps the row open: a renewal that fails and recovers is not a
  // second first payment.
  const paid = (await db.execute(sql`
    SELECT id, name, created_at, plan, billing_cardholder_name FROM partners
    WHERE trust_state = 'probation' AND status = 'active' AND deleted_at IS NULL
      AND billing_subscription_status IN ('active', 'past_due')
  `)) as unknown as Array<{
    id: string;
    name: string;
    created_at: string;
    plan: string;
    billing_cardholder_name: string | null;
  }>;

  // Driven from the few partners on probation, so audit_logs is read through
  // its (resource_id, timestamp) index and never scanned.
  const refused = (await db.execute(sql`
    SELECT p.id, p.name, p.created_at, d.refused_count, d.last_refused_at
    FROM partners p
    CROSS JOIN LATERAL (
      SELECT COUNT(*) AS refused_count, MAX(a.timestamp) AS last_refused_at
      FROM audit_logs a
      WHERE a.resource_id = p.id
        AND a.resource_type = 'partner'
        AND a.action = 'partner.trust.capability_denied'
        AND a.result = 'denied'
        AND a.details->>'capability' = 'installer_distribute'
        AND a.timestamp > now() - interval '7 days'
    ) d
    WHERE p.trust_state = 'probation' AND p.status = 'active' AND p.deleted_at IS NULL
      AND d.refused_count > 0
  `)) as unknown as Array<{
    id: string;
    name: string;
    created_at: string;
    refused_count: string;
    last_refused_at: string;
  }>;

  const notice = (partnerId: string, signalKey: string, evidence: Record<string, unknown>): ComputedSignal => ({
    partnerId,
    signalKey,
    score: 0,
    severity: 'info',
    notifyOnce: true,
    evidence,
  });

  return [
    ...paid.map((p) => notice(p.id, PROBATION_PAID, {
      partnerName: p.name,
      partnerCreatedAt: p.created_at,
      plan: p.plan,
      cardholderName: p.billing_cardholder_name,
    })),
    ...refused.map((p) => notice(p.id, PROBATION_INSTALLER_REFUSED, {
      partnerName: p.name,
      partnerCreatedAt: p.created_at,
      refusedAttempts: Number(p.refused_count),
      lastRefusedAt: p.last_refused_at,
    })),
  ];
}

export function formatProbationNotice(s: ComputedSignal): OpsAlertMessage {
  const name = opsText(String(s.evidence.partnerName ?? 'unknown'));
  const what = s.signalKey === PROBATION_PAID ? 'paid' : 'tried an installer';
  const url = trustQueueUrl();
  return {
    title: `Probation partner ${what}: ${name}`,
    body: [
      `Partner: ${name}`,
      `Partner id: ${s.partnerId}`,
      ...(url ? [`Trust queue: ${url}`] : []),
      `Evidence: ${opsText(JSON.stringify(s.evidence), 800)}`,
    ].join('\n'),
  };
}
