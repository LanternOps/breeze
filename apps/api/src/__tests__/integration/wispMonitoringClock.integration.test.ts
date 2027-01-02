/**
 * #12956 W02 Task 8 (R4) — the clock Wisp's release check and verification
 * read.
 *
 * `service_process_check_results."timestamp"` is `timestamp without time
 * zone DEFAULT now()`: the server's ingestion time, written by the heartbeat
 * route with no explicit timestamp, so it holds the WRITING session's
 * wall-clock time in that session's `TimeZone`. On a database whose default
 * time zone is not UTC (a self-hoster's external Postgres) that is local time.
 * The API never sets `TimeZone` per session, so the writer and every reader
 * take the same database default, and the Wisp reads compare the column in
 * that frame. These cases run the writer and the reader in non-UTC zones:
 * reading the column as UTC would make a 45-minute-old sample look fresh on a
 * zone east of UTC and a 1-minute-old sample look stale on one west of it.
 * Fixed-offset zones, except the one case about an offset change.
 */
import './setup';
import { getTestDb } from './setup';

import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMonitoringSettings,
  configPolicyMonitors,
  configurationPolicies,
  monitorDefinitions,
} from '../../db/schema';
import { heartbeatRoutes } from '../../routes/agents/heartbeat';
import { decideWispRestartRelease, readNewestServiceSample } from '../../services/wisp/serviceChecks';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';

async function world() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return { partner, org, site, device };
}

/**
 * The route keeps only results for watches the device is configured to watch,
 * so the org gets a policy whose monitors link carries a Spooler service monitor.
 */
async function watchSpooler(orgId: string) {
  await withSystemDbAccessContext(async () => {
    const [policy] = await db
      .insert(configurationPolicies)
      .values({ orgId, name: 'Spooler watch', status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'monitors' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMonitoringSettings).values({ featureLinkId: link!.id, checkIntervalSeconds: 60 });
    const [monitor] = await db
      .insert(monitorDefinitions)
      .values({
        orgId,
        name: 'Spooler stopped',
        kind: 'service',
        condition: { serviceName: 'Spooler', consecutiveFailures: 2 },
        severity: 'high',
      })
      .returning({ id: monitorDefinitions.id });
    await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId: monitor!.id, enabled: true });
    await db.insert(configPolicyAssignments).values({
      configPolicyId: policy!.id,
      level: 'organization',
      targetId: orgId,
      priority: 0,
    });
  });
}

/**
 * A heartbeat's row, written in a session whose time zone is `zone`: the
 * session's wall clock `ageSeconds` ago (negative: ahead of it). Age 0 takes
 * the column's own `DEFAULT now()`.
 */
async function writeInZone(
  zone: string,
  w: { orgId: string; deviceId: string },
  status: 'running' | 'stopped',
  ageSeconds: number,
): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
    if (ageSeconds === 0) {
      await tx.execute(sql`
        INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status)
        VALUES (${w.orgId}, ${w.deviceId}, 'service', 'Spooler', ${status}::check_result_status)`);
      return;
    }
    await tx.execute(sql`
      INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
      VALUES (${w.orgId}, ${w.deviceId}, 'service', 'Spooler', ${status}::check_result_status,
              CAST(now() - make_interval(secs => ${ageSeconds}::double precision) AS timestamp))`);
  });
}

/** The release check, read in a system transaction whose session time zone is `zone`. */
function releaseInZone(zone: string, w: { orgId: string; deviceId: string }) {
  return withSystemDbAccessContext(async () => {
    await db.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
    return decideWispRestartRelease(await readNewestServiceSample({ orgId: w.orgId, deviceId: w.deviceId, serviceName: 'Spooler' }));
  });
}

describe('the monitoring clock', () => {
  it('the route stores the writing session\'s wall clock (it sends no timestamp)', async () => {
    const { partner, org, site, device } = await world();
    const agentId = await deviceAgentId(device.id);
    await watchSpooler(org.id);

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

    // Both pools take the database's default time zone.
    const rows = (await getTestDb().execute(sql`
      SELECT abs(extract(epoch from (r."timestamp" - LOCALTIMESTAMP)))::float8 AS skew
        FROM service_process_check_results r
       WHERE r.device_id = ${device.id} AND r.name = 'Spooler'`)) as unknown as Array<{ skew: number }>;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.skew)).toBeLessThan(5);
  });

  for (const zone of ['Asia/Tokyo', 'Etc/GMT+5']) {
    it(`${zone}: a fresh stopped sample admits, a 45-minute-old one does not`, async () => {
      const fresh = await world();
      await writeInZone(zone, { orgId: fresh.org.id, deviceId: fresh.device.id }, 'stopped', 60);
      expect(await releaseInZone(zone, { orgId: fresh.org.id, deviceId: fresh.device.id })).toEqual({ admit: true });

      const viaDefault = await world();
      await writeInZone(zone, { orgId: viaDefault.org.id, deviceId: viaDefault.device.id }, 'stopped', 0);
      expect(await releaseInZone(zone, { orgId: viaDefault.org.id, deviceId: viaDefault.device.id })).toEqual({ admit: true });

      const stale = await world();
      await writeInZone(zone, { orgId: stale.org.id, deviceId: stale.device.id }, 'stopped', 45 * 60);
      expect(await releaseInZone(zone, { orgId: stale.org.id, deviceId: stale.device.id }))
        .toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
    });
  }

  it('a 70-minute-old stopped sample from before a fall-back half an hour ago is not fresh', async () => {
    // A POSIX zone (UTC+1 in summer, UTC+0 after) whose summer time ended 30
    // minutes ago: the database clock is real, so the zone moves to it. The
    // sample was written at local now - 10 min (UTC+1 then), which on the
    // column's scale lies inside the 30-minute freshness window read now.
    // Its summer time starts half a year away from today, so that the change is
    // the only one near now: with a start on day 0 the sample of a run just
    // after New Year was written before that start, in UTC+0.
    const [at] = (await getTestDb().execute(sql`
      SELECT (extract(doy from s.x) - 1)::int AS day, to_char(s.x, 'HH24:MI:SS') AS clock
        FROM (SELECT (now() AT TIME ZONE 'UTC') + interval '30 minutes' AS x) s`,
    )) as unknown as Array<{ day: number; clock: string }>;
    const zone = `WSA0WSB-1,${(at!.day + 180) % 365}/0,${at!.day}/${at!.clock}`;

    const w = await world();
    await writeInZone(zone, { orgId: w.org.id, deviceId: w.device.id }, 'stopped', 70 * 60);
    expect(await releaseInZone(zone, { orgId: w.org.id, deviceId: w.device.id }))
      .toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });

    // Control: the same row in a zone with no offset change is stale.
    const steady = await world();
    await writeInZone('UTC', { orgId: steady.org.id, deviceId: steady.device.id }, 'stopped', 70 * 60);
    expect(await releaseInZone('UTC', { orgId: steady.org.id, deviceId: steady.device.id }))
      .toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });

  it('a sample stamped in the future beyond the skew is refused', async () => {
    const w = await world();
    await writeInZone('UTC', { orgId: w.org.id, deviceId: w.device.id }, 'stopped', -10 * 60);
    expect(await releaseInZone('UTC', { orgId: w.org.id, deviceId: w.device.id }))
      .toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });
});
