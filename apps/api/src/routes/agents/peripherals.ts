import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  devices,
  organizations,
  peripheralEventTypeEnum,
  peripheralEvents,
  peripheralPolicies
} from '../../db/schema';
import { writeAuditEvent } from '../../services/auditEvents';
import { publishEvent } from '../../services/eventBus';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';
import { getRedis } from '../../services/redis';
import { checkAndConsumeIngestQuota, peekIngestQuota } from '../../services/ingestQuota';
import { envInt } from '../../utils/envInt';

/**
 * Daily per-device budget for peripheral events (services/ingestQuota.ts, the
 * same shape as the change-log, event-log and agent-log ingest routes). The
 * agent reports events only from a peripheral policy sync: one event per
 * detected peripheral it evaluates, so an honest device lands tens to low
 * hundreds of rows a day. The defaults leave two orders of magnitude of
 * headroom (a dock-heavy desk reconnecting all day, a burst of policy changes)
 * while capping what one device credential can append. Rows are kept, not
 * pruned, so this bounds growth per day rather than the table's size.
 */
export const PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY = envInt('PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY', 20_000);
export const PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY = envInt('PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY', 50 * 1024 * 1024);

const submitPeripheralEventsSchema = z.object({
  events: z.array(z.object({
    eventId: z.string().min(1).max(255).optional(),
    policyId: z.string().guid().optional(),
    eventType: z.enum(peripheralEventTypeEnum.enumValues),
    peripheralType: z.string().min(1).max(40),
    vendor: z.string().max(255).optional(),
    product: z.string().max(255).optional(),
    serialNumber: z.string().max(255).optional(),
    details: z.record(z.string(), z.unknown()).optional(),
    occurredAt: z.string().datetime({ offset: true }),
  })).min(1).max(1000)
});

export const peripheralRoutes = new Hono();
// Peripheral-event ingest is the main agent's job; reject watchdog-role tokens
// so a weaker credential can't falsify operator-facing peripheral/USB posture (F8).
peripheralRoutes.use('*', requireAgentRole);

peripheralRoutes.put('/:id/peripherals/events', zValidator('json', submitPeripheralEventsSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  // Self-managed (#13958): agentAuthMiddleware opens no request-long context
  // for this route. The device and org come from the authenticated token, so
  // the policy check and the Redis budget run before the one org context that
  // stores the events, and no two contexts are ever open at once.
  const agent = c.get('agent');

  const rows = data.events.map((event) => ({
    orgId: agent.orgId,
    deviceId: agent.deviceId,
    policyId: event.policyId ?? null,
    sourceEventId: event.eventId ?? null,
    eventType: event.eventType,
    peripheralType: event.peripheralType,
    vendor: event.vendor ?? null,
    product: event.product ?? null,
    serialNumber: event.serialNumber ?? null,
    details: event.details ?? null,
    occurredAt: new Date(event.occurredAt),
  }));

  const policyIds = Array.from(new Set(
    rows
      .map((row) => row.policyId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
  ));

  if (policyIds.length > 0) {
    // A reported policy id is valid if the policy is owned by the device's
    // org OR is a partner-wide policy (org_id NULL, #2131) owned by that
    // org's partner. The check runs in a short system-context block of its
    // own (anchored to the authenticated device's own org — no tenant pivot),
    // mirroring the commands.ts pattern.
    const validPolicies = await withSystemDbAccessContext(async () => {
      const [orgRow] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, agent.orgId))
        .limit(1);

      const ownershipCondition = orgRow?.partnerId
        ? or(
            eq(peripheralPolicies.orgId, agent.orgId),
            and(isNull(peripheralPolicies.orgId), eq(peripheralPolicies.partnerId, orgRow.partnerId))
          )
        : eq(peripheralPolicies.orgId, agent.orgId);

      return db
        .select({ id: peripheralPolicies.id })
        .from(peripheralPolicies)
        .where(
          and(
            ownershipCondition,
            inArray(peripheralPolicies.id, policyIds)
          )
        );
    });

    const validIds = new Set(validPolicies.map((row) => row.id));
    const invalidPolicyIds = policyIds.filter((id) => !validIds.has(id));
    if (invalidPolicyIds.length > 0) {
      return c.json({
        error: 'One or more policy IDs do not belong to this device organization or its partner',
        invalidPolicyIds
      }, 400);
    }
  }

  // Refused once the device has used its daily budget; charged afterwards
  // only for the rows actually stored, so a refused batch or duplicates of
  // events already kept use up nothing. A batch is cut to what the budget
  // has left, in the order sent. Fails open without Redis (ingestQuota.ts).
  const redis = getRedis();
  const deviceQuota = await peekIngestQuota({
    redis,
    prefix: 'peripheral_events',
    scope: 'device',
    id: agent.deviceId,
    maxRows: PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY,
    maxBytes: PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY,
  });
  if (!deviceQuota.allowed) {
    console.warn(
      `[peripherals] Daily peripheral event budget exceeded for device ${agent.deviceId} `
      + `(rows=${deviceQuota.rowsUsed} bytes=${deviceQuota.bytesUsed}); dropping ${rows.length} event(s)`,
    );
    return c.json({ error: 'Daily peripheral event budget exceeded', count: 0, dropped: rows.length }, 429);
  }

  // How many of the batch's events fit in what the budget has left.
  const rowBytes = rows.map((row) => Buffer.byteLength(JSON.stringify(row), 'utf-8'));
  const countFit = (alreadyStored: ReadonlySet<string>) => {
    if (!deviceQuota.checked) return rows.length;
    let rowsLeft = PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY - deviceQuota.rowsUsed;
    let bytesLeft = PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY - deviceQuota.bytesUsed;
    let fit = 0;
    for (const [index, row] of rows.entries()) {
      // A duplicate of an event already kept stores nothing and costs nothing.
      if (row.sourceEventId !== null && alreadyStored.has(row.sourceEventId)) {
        fit += 1;
        continue;
      }
      const size = rowBytes[index] ?? 0;
      if (rowsLeft < 1 || size > bytesLeft) break;
      rowsLeft -= 1;
      bytesLeft -= size;
      fit += 1;
    }
    return fit;
  };
  const fitUnseen = countFit(new Set());

  // One short org context around the device read, the duplicate lookup and the
  // inserts: the batch is stored whole or not at all, and the budget charge,
  // the events and the audit row below follow only a committed batch.
  const result = await withDbAccessContext(agentOrgDbContext(agent), async () => {
    const [device] = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        hostname: devices.hostname
      })
      .from(devices)
      .where(and(eq(devices.agentId, agentId), eq(devices.id, agent.deviceId)))
      .limit(1);

    if (!device) return { outcome: 'device_missing' as const };
    if (device.orgId !== agent.orgId) return { outcome: 'org_mismatch' as const };

    let fit = fitUnseen;
    const cutIds = rows.map((row) => row.sourceEventId).filter((v): v is string => Boolean(v));
    if (fit < rows.length && cutIds.length > 0) {
      // The batch does not fit: look up which of its events are already
      // stored, so a resent duplicate cannot take the room a new event needs.
      const stored = await db
        .select({ sourceEventId: peripheralEvents.sourceEventId })
        .from(peripheralEvents)
        .where(and(
          eq(peripheralEvents.orgId, device.orgId),
          eq(peripheralEvents.deviceId, device.id),
          inArray(peripheralEvents.sourceEventId, [...new Set(cutIds)]),
        ));
      fit = countFit(new Set(stored.map((row) => row.sourceEventId).filter((v): v is string => Boolean(v))));
    }

    const admitted = rows.slice(0, fit);
    let inserted = 0;
    let deduplicated = 0;
    let storedBytes = 0;
    for (let i = 0; i < admitted.length; i += 200) {
      const batch = admitted.slice(i, i + 200);
      const insertedRows = await db
        .insert(peripheralEvents)
        .values(batch)
        .onConflictDoNothing()
        .returning({ id: peripheralEvents.id, sourceEventId: peripheralEvents.sourceEventId });
      inserted += insertedRows.length;
      deduplicated += batch.length - insertedRows.length;
      // Only rows with a source event id can be deduplicated; each stored id
      // is charged once.
      const storedSourceIds = new Set(insertedRows.map((row) => row.sourceEventId).filter((v): v is string => Boolean(v)));
      for (const [offset, row] of batch.entries()) {
        if (row.sourceEventId === null || storedSourceIds.delete(row.sourceEventId)) {
          storedBytes += rowBytes[i + offset] ?? 0;
        }
      }
    }
    return { outcome: 'stored' as const, device, admitted, inserted, deduplicated, storedBytes };
  });

  if (result.outcome === 'device_missing') {
    return c.json({ error: 'Device not found' }, 404);
  }
  if (result.outcome === 'org_mismatch') {
    return c.json({ error: 'Organization mismatch' }, 403);
  }
  const { device, admitted, inserted, deduplicated, storedBytes } = result;

  const overBudget = rows.length - admitted.length;
  if (admitted.length === 0) {
    console.warn(
      `[peripherals] Daily peripheral event budget left for device ${device.id} is smaller than the first event; `
      + `dropping ${rows.length} event(s)`,
    );
    return c.json({ error: 'Daily peripheral event budget exceeded', count: 0, dropped: rows.length }, 429);
  }
  if (overBudget > 0) {
    console.warn(
      `[peripherals] Daily peripheral event budget nearly used for device ${device.id}; `
      + `stored ${admitted.length} and dropped ${overBudget} event(s)`,
    );
  }

  if (inserted > 0) {
    await checkAndConsumeIngestQuota({
      redis,
      prefix: 'peripheral_events',
      scope: 'device',
      id: device.id,
      rows: inserted,
      bytes: storedBytes,
      maxRows: PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY,
      maxBytes: PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY,
    });
  }

  const blockedEvents = admitted.filter((row) => row.eventType === 'blocked');
  let blockedPublishFailures = 0;
  if (blockedEvents.length > 0) {
    const results = await Promise.allSettled(
      blockedEvents.map(async (event) => {
        await publishEvent(
          'peripheral.blocked',
          device.orgId,
          {
            deviceId: device.id,
            policyId: event.policyId,
            peripheralType: event.peripheralType,
            vendor: event.vendor,
            product: event.product,
            serialNumber: event.serialNumber,
            occurredAt: event.occurredAt.toISOString(),
            details: event.details
          },
          'agent-peripheral-events',
          { priority: 'high' }
        );
      })
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        blockedPublishFailures++;
        console.error(
          `[peripherals] Failed to publish peripheral.blocked event for device ${device.id}:`,
          result.reason
        );
      }
    }
  }

  try {
    writeAuditEvent(c, {
      orgId: agent.orgId,
      actorType: 'agent',
      actorId: agent.agentId,
      action: 'agent.peripheral_events.submit',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: {
        submittedCount: data.events.length,
        insertedCount: inserted,
        deduplicatedCount: deduplicated,
        droppedOverBudgetCount: overBudget,
        blockedCount: blockedEvents.length,
        blockedPublishFailures
      },
    });
  } catch (error) {
    console.error(`[peripherals] Failed to write audit event for device ${device.id}:`, error);
  }

  return c.json({
    success: true,
    count: inserted,
    deduplicatedCount: deduplicated,
    blockedCount: blockedEvents.length,
    ...(overBudget > 0 ? { dropped: overBudget } : {}),
    ...(blockedPublishFailures > 0 ? { blockedPublishFailures } : {})
  });
});
