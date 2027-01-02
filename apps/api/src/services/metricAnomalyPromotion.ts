import { and, eq, ne } from 'drizzle-orm';

import { db } from '../db';
import { metricAnomalies, metricAnomalyIncidents } from '../db/schema';
import { createSourcedAlert } from './alertService';
import { shouldProduceMlOutput } from './mlFeatureFlags';

type MetricAnomalyRow = typeof metricAnomalies.$inferSelect;

const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

/**
 * Two detectors can emit the SAME logical incident under different metric_name
 * rows: the baseline detector emits anomaly_type='network_egress' for
 * metric_name='bandwidth_out_bps', while detectProcessSampleRunaways emits the
 * same 'network_egress' (and a 'process_runaway' CPU/RAM analog) for
 * metric_name='top_process_net_bps_sum'. The metric_anomalies ON CONFLICT key
 * includes metric_name, so those rows never collide at write time — one real
 * event becomes two promotable anomalies.
 *
 * We can't dedupe at the detection layer without losing the per-metric evidence,
 * so we collapse here at promotion: anomalies that share
 * (deviceId, anomalyType, bucketSeconds, windowStart) are the same incident and
 * must promote to a SINGLE alert. We pick the higher-severity / higher-confidence
 * row as the canonical one driving the alert, and link every sibling to that one
 * alert so a second promotion is a no-op reuse instead of a duplicate incident.
 */
function isHigherPriority(candidate: MetricAnomalyRow, current: MetricAnomalyRow): boolean {
  const candidateRank = SEVERITY_RANK[severityForAnomaly(candidate)] ?? -1;
  const currentRank = SEVERITY_RANK[severityForAnomaly(current)] ?? -1;
  if (candidateRank !== currentRank) return candidateRank > currentRank;
  if (candidate.confidence !== current.confidence) return candidate.confidence > current.confidence;
  if (candidate.score !== current.score) return candidate.score > current.score;
  // Stable tiebreak so the canonical row is deterministic across re-promotions.
  return candidate.id < current.id;
}

export type MetricAnomalyPromotionResult =
  | {
      status: 'not_found';
    }
  | {
      status: 'disabled';
      anomaly: MetricAnomalyRow;
    }
  | {
      status: 'promoted';
      anomaly: MetricAnomalyRow;
      alertId: string;
      created: boolean;
    };

export type PromoteMetricAnomalyToAlertOptions = {
  orgId: string;
  deviceId: string;
  anomalyId: string;
  /**
   * Who promoted it. The `alert.triggered` event carries no actor: the outbox
   * publishes it after COMMIT without a `userId`, as for every staged alert,
   * so `metadata.userId` is absent on it.
   */
  actorUserId?: string | null;
  requireCreateAlertsFlag?: boolean;
  /**
   * Metric anomaly EPISODE (spec §12, W02) this promotion is for. Written to
   * the new alert's `context.episodeId` only. Never to `alerts.episode_id`:
   * that column is the monitor breach episode (#5290).
   */
  episodeId?: string | null;
};

function titleForAnomaly(anomaly: MetricAnomalyRow): string {
  const label = anomaly.anomalyType.replace(/_/g, ' ');
  return `Metric anomaly promoted: ${label} on ${anomaly.metricName}`;
}

function severityForAnomaly(anomaly: MetricAnomalyRow): 'critical' | 'high' | 'medium' | 'low' | 'info' {
  if (anomaly.confidence >= 0.95 || anomaly.score >= 10) return 'critical';
  if (anomaly.anomalyType === 'network_egress' || anomaly.anomalyType === 'process_runaway') return 'high';
  if (anomaly.confidence >= 0.75 || anomaly.score >= 5) return 'medium';
  return 'low';
}

function messageForAnomaly(anomaly: MetricAnomalyRow): string {
  // `*_bps` metrics hold bytes per second, despite the name.
  const unit = anomaly.metricName.includes('_bps') ? ' bytes per second' : '';
  const figure = (value: number) => `${Number.isFinite(value) ? value.toFixed(2) : String(value)}${unit}`;
  const observed = figure(anomaly.observedValue);
  const baseline = anomaly.baselineValue == null ? 'no baseline' : figure(anomaly.baselineValue);
  return [
    `${anomaly.metricName} ${anomaly.anomalyType.replace(/_/g, ' ')} was promoted from ML anomaly detection.`,
    `Observed ${observed}; baseline ${baseline}.`,
    `Confidence ${Math.round(anomaly.confidence * 100)}%, score ${Math.round(anomaly.score * 100) / 100}.`,
  ].join(' ');
}

function anomalyIdentityWhere(options: PromoteMetricAnomalyToAlertOptions) {
  return and(
    eq(metricAnomalies.id, options.anomalyId),
    eq(metricAnomalies.orgId, options.orgId),
    eq(metricAnomalies.deviceId, options.deviceId),
  );
}

/**
 * Wave 6 PR 4 (#3828 Task 3) — promotion linkage read. If the canonical
 * incident row (`metric_anomaly_incidents`, collapsing key matches exactly:
 * `org_id, device_id, anomaly_type, bucket_seconds, window_start`) already
 * has `agent_run_id` set — an anomaly-triggered agent run was already
 * dispatched for this incident BEFORE a human promoted it — surface that run
 * on the new alert's context. Informational only: this is a manual-promotion
 * read path (`PATCH /devices/:id/anomalies/:anomalyId/status`), not an
 * admission decision, and the REVERSE cross-dedupe (an agent run created
 * AFTER promotion consulting this alert) is a documented v1 deferral — see
 * the plan's Self-Review Notes. `null` when no incident row exists yet (the
 * anomaly pilot's detector-side upsert is new in this same PR) or the
 * incident hasn't been dispatched to an agent.
 */
async function findIncidentAgentRunId(orgId: string, anomaly: MetricAnomalyRow): Promise<string | null> {
  const [row] = await db
    .select({ agentRunId: metricAnomalyIncidents.agentRunId })
    .from(metricAnomalyIncidents)
    .where(
      and(
        eq(metricAnomalyIncidents.orgId, orgId),
        eq(metricAnomalyIncidents.deviceId, anomaly.deviceId),
        eq(metricAnomalyIncidents.anomalyType, anomaly.anomalyType),
        eq(metricAnomalyIncidents.bucketSeconds, anomaly.bucketSeconds),
        eq(metricAnomalyIncidents.windowStart, anomaly.windowStart),
      ),
    )
    .limit(1);
  return row?.agentRunId ?? null;
}

/**
 * Find anomalies in the same incident group as `anomaly` — same device,
 * anomaly_type, bucket window — but a DIFFERENT metric_name (and a different
 * row). Used to collapse the double-emitted-anomaly case into a single alert.
 */
async function findDedupeSiblings(
  orgId: string,
  anomaly: MetricAnomalyRow,
): Promise<MetricAnomalyRow[]> {
  return db
    .select()
    .from(metricAnomalies)
    .where(
      and(
        eq(metricAnomalies.orgId, orgId),
        eq(metricAnomalies.deviceId, anomaly.deviceId),
        eq(metricAnomalies.anomalyType, anomaly.anomalyType),
        eq(metricAnomalies.bucketSeconds, anomaly.bucketSeconds),
        eq(metricAnomalies.windowStart, anomaly.windowStart),
        ne(metricAnomalies.id, anomaly.id),
      ),
    );
}

export async function promoteMetricAnomalyToAlert(
  options: PromoteMetricAnomalyToAlertOptions,
): Promise<MetricAnomalyPromotionResult> {
  const [anomaly] = await db
    .select()
    .from(metricAnomalies)
    .where(anomalyIdentityWhere(options))
    .limit(1);

  if (!anomaly) {
    return { status: 'not_found' };
  }

  if (anomaly.linkedAlertId) {
    if (anomaly.status === 'promoted') {
      return {
        status: 'promoted',
        anomaly,
        alertId: anomaly.linkedAlertId,
        created: false,
      };
    }

    const now = new Date();
    const [updated] = await db
      .update(metricAnomalies)
      .set({
        status: 'promoted',
        resolvedAt: null,
        updatedAt: now,
      })
      .where(anomalyIdentityWhere(options))
      .returning();

    return {
      status: 'promoted',
      anomaly: updated ?? { ...anomaly, status: 'promoted', resolvedAt: null, updatedAt: now },
      alertId: anomaly.linkedAlertId,
      created: false,
    };
  }

  // Collapse the double-emitted-anomaly case: if a sibling row (same device /
  // anomaly_type / window, different metric_name) already drove an alert, reuse
  // that alert instead of opening a second incident for the same event.
  const siblings = await findDedupeSiblings(anomaly.orgId, anomaly);
  const promotedSibling = siblings.find((s) => s.linkedAlertId);
  if (promotedSibling?.linkedAlertId) {
    const reusedAlertId = promotedSibling.linkedAlertId;
    const now = new Date();
    const [updated] = await db
      .update(metricAnomalies)
      .set({
        status: 'promoted',
        linkedAlertId: reusedAlertId,
        resolvedAt: null,
        updatedAt: now,
      })
      .where(anomalyIdentityWhere(options))
      .returning();

    return {
      status: 'promoted',
      anomaly: updated ?? { ...anomaly, status: 'promoted', linkedAlertId: reusedAlertId, resolvedAt: null, updatedAt: now },
      alertId: reusedAlertId,
      created: false,
    };
  }

  if (
    options.requireCreateAlertsFlag !== false
    && !(await shouldProduceMlOutput(anomaly.orgId, 'ml.anomalies.create_alerts'))
  ) {
    return { status: 'disabled', anomaly };
  }

  // Pick the highest-severity / highest-confidence row in the incident group to
  // drive the single alert, so the de-duped incident keeps the strongest signal.
  let canonical = anomaly;
  for (const sibling of siblings) {
    if (isHigherPriority(sibling, canonical)) {
      canonical = sibling;
    }
  }

  const severity = severityForAnomaly(canonical);
  const title = titleForAnomaly(canonical);
  const message = messageForAnomaly(canonical);
  const now = new Date();
  const incidentAgentRunId = await findIncidentAgentRunId(canonical.orgId, canonical);

  // #11348 — through the shared create path: `alert.triggered` is staged on
  // the row and published after the caller's transaction commits. The inline
  // publish this replaced ran inside the request transaction, so
  // `process-alert` could read before COMMIT and drop the notification, and a
  // rolled-back promotion still announced an alert that never existed. The
  // anomaly's `linkedAlertId` (set below, same transaction) is this
  // producer's dedupe, so a repeat promotion never raises or publishes again.
  const alertId = await createSourcedAlert({
    deviceId: canonical.deviceId,
    orgId: canonical.orgId,
    severity,
    title,
    message,
    context: {
      source: 'metric_anomaly',
      anomalyId: canonical.id,
      metricName: canonical.metricName,
      metricType: canonical.metricType,
      anomalyType: canonical.anomalyType,
      observedValue: canonical.observedValue,
      baselineValue: canonical.baselineValue,
      confidence: canonical.confidence,
      score: canonical.score,
      modelVersion: (canonical.baselineSummary as { modelVersion?: unknown } | null)?.modelVersion ?? null,
      // Wave 6 PR 4 (#3828 Task 3) — informational only; see
      // findIncidentAgentRunId's docstring.
      agentRunId: incidentAgentRunId,
      ...(options.episodeId ? { episodeId: options.episodeId } : {}),
    },
    publisher: 'metric-anomaly-promotion',
    // The anomaly the caller asked to promote; `context.anomalyId` is the
    // canonical row that drives the alert.
    eventPayload: { anomalyId: anomaly.id },
    triggeredAt: now,
    // Never `episodeId`: that writes `alerts.episode_id`, the MONITOR breach
    // episode (#5290). The anomaly episode lives in `context.episodeId` only.
  });

  if (!alertId) {
    throw new Error(`Failed to create alert for metric anomaly ${canonical.id} (org=${canonical.orgId} device=${canonical.deviceId})`);
  }

  const [updated] = await db
    .update(metricAnomalies)
    .set({
      status: 'promoted',
      linkedAlertId: alertId,
      resolvedAt: null,
      updatedAt: now,
    })
    .where(anomalyIdentityWhere(options))
    .returning();

  // Link every sibling to the same alert so a later promotion of any of them is
  // a no-op reuse, not a duplicate incident.
  for (const sibling of siblings) {
    await db
      .update(metricAnomalies)
      .set({
        status: 'promoted',
        linkedAlertId: alertId,
        resolvedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(metricAnomalies.id, sibling.id),
          eq(metricAnomalies.orgId, anomaly.orgId),
          eq(metricAnomalies.deviceId, anomaly.deviceId),
        ),
      );
  }

  return {
    status: 'promoted',
    anomaly: updated ?? {
      ...anomaly,
      status: 'promoted',
      linkedAlertId: alertId,
      resolvedAt: null,
      updatedAt: now,
    },
    alertId,
    created: true,
  };
}

export const __testOnly = {
  severityForAnomaly,
  titleForAnomaly,
  messageForAnomaly,
};
