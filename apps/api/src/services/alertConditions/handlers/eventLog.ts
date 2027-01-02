import { isAfterCursor, maxEvidence, type EvidenceCursor } from '@breeze/shared';
import { db } from '../../../db';
import { deviceEventLogs } from '../../../db/schema';
import { eq, and, gt, gte, desc, ilike, sql } from 'drizzle-orm';
import type { ConditionHandler } from '../registry';
import type { EventLogCondition, ConditionResult, ConditionEvalContext } from '../types';

function escapeLikePattern(pattern: string): string {
  return pattern.replace(/[%_\\]/g, '\\$&');
}

interface EvidenceRow {
  id: string;
  timestamp: Date;
  createdAt: Date;
  logName: string | null;
  recordId: string | null;
}

function toCursor(row: EvidenceRow): EvidenceCursor {
  const recordId = Number(row.recordId);
  return {
    ts: row.timestamp.toISOString(),
    createdAt: row.createdAt.toISOString(),
    id: row.id,
    ...(typeof row.logName === 'string' && row.logName.length > 0 ? { logName: row.logName } : {}),
    ...(row.recordId != null && Number.isFinite(recordId) ? { recordId } : {}),
  };
}

export const eventLogHandler: ConditionHandler = {
  type: 'event_log',
  evidence: true,

  async evaluate(condition: unknown, deviceId: string, ctx?: ConditionEvalContext): Promise<ConditionResult> {
    const cond = condition as EventLogCondition;
    const windowStart = new Date(Date.now() - cond.windowMinutes * 60 * 1000);

    const conditions: ReturnType<typeof eq>[] = [
      eq(deviceEventLogs.deviceId, deviceId),
      eq(deviceEventLogs.category, cond.category),
      gte(deviceEventLogs.timestamp, windowStart),
    ];

    const levelOrder = ['info', 'warning', 'error', 'critical'];
    const minLevelIdx = levelOrder.indexOf(cond.level);
    if (minLevelIdx >= 0) {
      const matchLevels = levelOrder.slice(minLevelIdx);
      conditions.push(
        sql`${deviceEventLogs.level} = ANY(ARRAY[${sql.raw(matchLevels.map(l => `'${l}'`).join(','))}]::event_log_level[])`
      );
    }

    if (cond.sourcePattern) {
      conditions.push(ilike(deviceEventLogs.source, `%${escapeLikePattern(cond.sourcePattern)}%`));
    }

    if (cond.messagePattern) {
      conditions.push(ilike(deviceEventLogs.message, `%${escapeLikePattern(cond.messagePattern)}%`));
    }

    // #14799 — match the numeric Windows event ID. `details.eventId` is a JSON
    // number written only by the Windows collectors (winEventRecordFor); the
    // `event_id` column is not used because macOS/Linux fill it with
    // "source:pid" / "crash:name" style strings. Text comparison avoids a cast
    // that could fail on a non-numeric value; IDs are bound parameters.
    const eventIds = cond.eventIds?.length ? [...new Set(cond.eventIds)] : [];
    if (eventIds.length > 0) {
      conditions.push(
        sql`jsonb_typeof(${deviceEventLogs.details}->'eventId') = 'number' AND ${deviceEventLogs.details}->>'eventId' = ANY(ARRAY[${sql.join(eventIds.map(id => sql`${String(id)}`), sql`, `)}]::text[])`
      );
    }

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(deviceEventLogs)
      .where(and(...conditions));

    // #5290 — deliberately NO `dataAvailable: false` here. This is a
    // count-over-threshold condition, so zero matching events is a real, healthy
    // observation ("the device logged no errors"), not an absence of data.
    // Flagging it as no-data would make every quiet device report `unknown`
    // forever and no breach episode would ever close. A device that has stopped
    // reporting entirely is covered by the `offline` monitor kind.
    const matchCount = Number(countResult[0]?.count ?? 0);
    const thresholdMet = matchCount >= cond.countThreshold;
    let evidenceWatermark: EvidenceCursor | undefined;
    let someRowAfter = !ctx?.evidenceAfter && !ctx?.legacyIngestedBefore;
    const evidenceColumns = {
      id: deviceEventLogs.id,
      timestamp: deviceEventLogs.timestamp,
      createdAt: deviceEventLogs.createdAt,
      logName: sql<string | null>`${deviceEventLogs.details}->>'logName'`,
      recordId: sql<string | null>`${deviceEventLogs.details}->>'recordId'`,
    };
    const newestFirst = [desc(deviceEventLogs.timestamp), desc(deviceEventLogs.createdAt), desc(deviceEventLogs.id)];

    // The watermark is only consumed when the leaf passes (cursor advance or
    // freeze), so it is read only then: with a cursor the candidate rows
    // already hold the newest row; otherwise one extra newest-row read.
    const readNewest = async () => {
      const [newest] = await db.select(evidenceColumns)
        .from(deviceEventLogs)
        .where(and(...conditions))
        .orderBy(...newestFirst)
        .limit(1);
      if (newest) evidenceWatermark = toCursor(newest);
    };

    if (thresholdMet && ctx?.evidenceAfter) {
      const candidates = await db.select(evidenceColumns)
        .from(deviceEventLogs)
        .where(and(...conditions, gte(deviceEventLogs.timestamp, new Date(Date.parse(ctx.evidenceAfter.ts) - 1000))))
        .orderBy(...newestFirst)
        .limit(50);
      const cursors = candidates.map(toCursor);
      someRowAfter = cursors.some(candidate => isAfterCursor(candidate, ctx.evidenceAfter, ctx.side ?? 'trigger'));
      for (const candidate of cursors) evidenceWatermark = maxEvidence(evidenceWatermark, candidate);
    } else if (thresholdMet && ctx?.legacyIngestedBefore) {
      const rows = await db.select({ exists: sql<number>`1` })
        .from(deviceEventLogs)
        .where(and(...conditions, gt(deviceEventLogs.createdAt, ctx.legacyIngestedBefore)))
        .limit(1);
      someRowAfter = rows.length > 0;
      if (someRowAfter) await readNewest();
    } else if (thresholdMet) {
      await readNewest();
    }
    const passed = thresholdMet && someRowAfter;
    const description = `${cond.category}/${cond.level} events >= ${cond.countThreshold} in ${cond.windowMinutes}min${eventIds.length > 0 ? ` (event IDs ${eventIds.join(', ')})` : ''} (found ${matchCount})${thresholdMet && !someRowAfter ? ' (no new evidence since last episode)' : ''}`;

    return {
      passed,
      description,
      actualValue: matchCount,
      // {{message}} is the description, never the event's own text: that is
      // endpoint-controlled and alert copy reaches email, Slack, PSA tickets
      // and AI context.
      templateValues: {
        count: matchCount,
        category: cond.category,
        windowMinutes: cond.windowMinutes,
        message: description,
      },
      ...(evidenceWatermark ? { evidenceWatermark } : {}),
    };
  },

  validate(condition: unknown, path: string): string[] {
    const errors: string[] = [];
    const c = condition as Record<string, unknown>;

    if (!['security', 'hardware', 'application', 'system'].includes(c.category as string)) {
      errors.push(`${path}.category: Invalid category`);
    }
    if (!['info', 'warning', 'error', 'critical'].includes(c.level as string)) {
      errors.push(`${path}.level: Invalid level`);
    }
    if (c.eventIds !== undefined) {
      const ids = c.eventIds;
      if (
        !Array.isArray(ids) ||
        ids.length > 50 ||
        !ids.every(id => typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= 65535)
      ) {
        errors.push(`${path}.eventIds: Must be at most 50 integers between 0 and 65535`);
      }
    }
    if (typeof c.countThreshold !== 'number' || c.countThreshold < 1) {
      errors.push(`${path}.countThreshold: Must be a positive number`);
    }
    if (typeof c.windowMinutes !== 'number' || c.windowMinutes < 1) {
      errors.push(`${path}.windowMinutes: Must be a positive number`);
    }

    return errors;
  }
};
