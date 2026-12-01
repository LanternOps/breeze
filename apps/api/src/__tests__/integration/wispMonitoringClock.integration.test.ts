/**
 * #12956 W02 Task 8 (R4) — the clock Wisp verification reads.
 *
 * `service_process_check_results."timestamp"` is `timestamp without time
 * zone DEFAULT now()`: the server's ingestion time, written by the heartbeat
 * route with no explicit timestamp. Every Wisp verification query reads it as
 * `(r."timestamp" AT TIME ZONE 'UTC')` and compares it with `timestamptz`
 * values in SQL. That is only right if the API's database sessions run in UTC;
 * a non-UTC session time zone would store local wall-clock time and shift every
 * boundary by the offset. This suite writes a row the way an agent does —
 * through the route — and fails if the stored value is not UTC.
 */
import './setup';
import { getTestDb } from './setup';

import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { heartbeatRoutes } from '../../routes/agents/heartbeat';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';

describe('the monitoring clock', () => {
  it('check rows are UTC', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    const agentId = await deviceAgentId(device.id);

    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', {
        deviceId: device.id,
        agentId,
        orgId: org.id,
        siteId: site.id,
        partnerId: partner.id,
        role: 'agent',
        isPreAssignment: false,
      } as never);
      await next();
    });
    app.route('/agents', heartbeatRoutes);

    const res = await app.request(`/agents/${agentId}/monitoring-results`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results: [{ name: 'Spooler', watchType: 'service', status: 'running' }] }),
    });
    expect(res.status, await res.clone().text()).toBe(200);

    const rows = (await getTestDb().execute(sql`
      SELECT abs(extract(epoch from ((r."timestamp" AT TIME ZONE 'UTC') - now())))::float8 AS skew
        FROM service_process_check_results r
       WHERE r.device_id = ${device.id} AND r.name = 'Spooler'`)) as unknown as Array<{ skew: number }>;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.skew)).toBeLessThan(5);
  });
});
