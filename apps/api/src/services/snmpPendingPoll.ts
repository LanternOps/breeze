/**
 * The one SNMP poll the server is waiting on per device.
 *
 * Sending a poll writes its id to `snmp_devices.pending_poll_id` (the poll
 * worker's dispatch stamp). A result is stored only when it carries that id
 * for that device and org, and storing it clears the id in the same
 * conditional UPDATE, so each poll's result is stored at most once and a
 * result for an earlier poll, another device, or no poll at all is refused.
 * The id lives in PostgreSQL, so writing to the job queue cannot create one.
 */
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { Counter } from 'prom-client';
import { db } from '../db';
import { snmpDevices } from '../db/schema';
import { metricsRegistry } from './metricsRegistry';

/** A new, unguessable poll id; also the id of the poll command sent to the agent. */
export function newSnmpPollId(deviceId: string): string {
  return `snmp-${deviceId}-${randomUUID()}`;
}

/**
 * Clear the device's pending poll if it is `pollId`. True when this call
 * cleared it, i.e. the result may be stored. Run inside a DB context.
 */
export async function consumePendingSnmpPoll(input: { deviceId: string; orgId: string; pollId: string }): Promise<boolean> {
  const rows = await db
    .update(snmpDevices)
    .set({ pendingPollId: null })
    .where(and(
      eq(snmpDevices.id, input.deviceId),
      eq(snmpDevices.orgId, input.orgId),
      eq(snmpDevices.pendingPollId, input.pollId),
    ))
    .returning({ id: snmpDevices.id });
  return rows.length > 0;
}

export type RefusedSnmpPollResultReason = 'no_poll_id' | 'device_missing' | 'not_pending';

const REFUSED_METRIC = 'breeze_snmp_poll_results_refused_total';
// `getSingleMetric ?? new` keeps a vi.resetModules() re-import from throwing
// "metric already registered" (same guard as services/clusterCacheMetrics.ts).
const refusedResults: Counter<'reason'> =
  (metricsRegistry.getSingleMetric(REFUSED_METRIC) as Counter<'reason'> | undefined)
  ?? new Counter({
    name: REFUSED_METRIC,
    help: 'SNMP poll results refused because they did not match the poll the server was waiting on',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });

export function countRefusedSnmpPollResult(reason: RefusedSnmpPollResultReason): void {
  refusedResults.inc({ reason });
}
