/**
 * An open `disk_runway` alert's dated message follows the nightly forecast
 * (disk space over time, #13090 W13, #13177).
 *
 * The alert opens with "as of {{computedFor}} ... fill around
 * {{projectedFullOn}}" and later nights dedupe against it, so without this the
 * text would keep the day it opened with for as long as it stays open. On the
 * nightly pass, for each open alert of the rule on the device whose volume
 * still fires (`breaching`) or holds (`unknown`) WITH a projected date, and
 * whose stored `forecast_computed_for` or `projected_full_on` differs from what
 * the alert's context recorded, the message is rendered again from the same
 * template and those two context fields are updated. Only those two: every
 * other template value (`ruleName`, `mountPoint`, `deviceName`, `withinDays`)
 * stays as the alert opened with, matching its title; the `disk_runway`
 * template references no other forecast value.
 *
 * Text only. No new row, no status, severity, title, `triggered_at`,
 * acknowledgement, suppression or episode change, and nothing outbound: no
 * event, notification, escalation, webhook, ticket or automation. Like the
 * re-arm cursor update (`alertLifecycle/cursor.ts`), the context is merged in
 * SQL (`context || jsonb_build_object(...)`), never written back whole, so a
 * staged `_subjectDispatch` envelope the outbox is draining is never
 * resurrected or dropped. The compare sits in the UPDATE's WHERE too, so a
 * re-run of the same night writes nothing. `alerts` has no `updated_at`.
 *
 * The caller holds the rule's transaction (the subject branch of
 * `evaluateRuleForDevice`); a failure here fails that rule, which fails the
 * device for the org's job, so the job's retry repeats the refresh.
 */
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { interpolateAlertTemplate } from '@breeze/shared';
import { db } from '../../../db';
import { alerts } from '../../../db/schema';
import { RESOLVABLE_ALERT_STATUSES } from '../../alertService';
import type { SubjectEvidence } from '../../alertConditions/types';

export interface DiskRunwayMessageRefresh {
  /** YYYY-MM-DD, the stored `forecast_computed_for` */
  computedFor: string;
  /** YYYY-MM-DD, the stored `projected_full_on` */
  projectedFullOn: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The values to refresh an open alert's message with, or `null` to leave it as
 * it is. Pure: one volume's evidence from this pass and the alert's context.
 */
export function diskRunwayMessageRefresh(subject: SubjectEvidence, alertContext: unknown): DiskRunwayMessageRefresh | null {
  if (subject.status !== 'breaching' && subject.status !== 'unknown') return null;
  if (!isRecord(alertContext) || alertContext.source !== 'disk_runway') return null;
  const computedFor = subject.context?.computedFor;
  const projectedFullOn = subject.context?.projectedFullOn;
  if (typeof computedFor !== 'string' || typeof projectedFullOn !== 'string') return null;
  if (alertContext.computedFor === computedFor && alertContext.projectedFullOn === projectedFullOn) return null;
  return { computedFor, projectedFullOn };
}

/**
 * Refresh the message of each open alert of `ruleId` on `deviceId` whose
 * volume's forecast moved. `subjects` is this pass's evidence before the
 * maintenance filter, so a maintenance window does not block the refresh (it
 * rewrites text only and opens nothing). Returns the ids of the alerts it
 * rewrote; a lost compare (resolved or already refreshed since the read) is
 * not one. The caller holds a context.
 */
export async function refreshOpenDiskRunwayAlertMessages(input: {
  ruleId: string;
  deviceId: string;
  messageTemplate: string;
  subjects: SubjectEvidence[];
}): Promise<string[]> {
  const bySubject = new Map(input.subjects
    .filter((s) => s.status === 'breaching' || s.status === 'unknown')
    .map((s) => [s.subjectKey, s]));
  if (bySubject.size === 0) return [];

  const open = await db.select({ id: alerts.id, subjectKey: alerts.subjectKey, context: alerts.context })
    .from(alerts)
    .where(and(
      eq(alerts.ruleId, input.ruleId),
      eq(alerts.deviceId, input.deviceId),
      isNotNull(alerts.subjectKey),
      inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]),
    ));

  const refreshed: string[] = [];
  for (const alert of open) {
    const subject = alert.subjectKey === null ? undefined : bySubject.get(alert.subjectKey);
    if (!subject) continue;
    const next = diskRunwayMessageRefresh(subject, alert.context);
    if (!next) continue;

    const message = interpolateAlertTemplate(input.messageTemplate, { ...(alert.context as Record<string, unknown>), ...next });
    const updated = await db.update(alerts)
      .set({
        message,
        context: sql`${alerts.context} || jsonb_build_object('computedFor', ${next.computedFor}::text, 'projectedFullOn', ${next.projectedFullOn}::text)`,
      })
      .where(and(
        eq(alerts.id, alert.id),
        inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]),
        sql`(${alerts.context}->>'computedFor' IS DISTINCT FROM ${next.computedFor}::text
          OR ${alerts.context}->>'projectedFullOn' IS DISTINCT FROM ${next.projectedFullOn}::text)`,
      ))
      .returning({ id: alerts.id });
    if (updated.length > 0) refreshed.push(alert.id);
  }
  return refreshed;
}
