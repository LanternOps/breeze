import './setup';

import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { backupRoutes } from '../../routes/backup';
import { createAccessToken } from '../../services/jwt';
import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

/**
 * GET /backup/sla/events, page by page, through the real authMiddleware and the
 * request DB context: 130 events of one site, 60 of another and 10 without a
 * device. The SLA worker writes many events with one time, so most share theirs.
 */
const SITE_ONE = 130;
const SITE_TWO = 60;
const NO_DEVICE = 10;

interface Answer {
  data: Array<{ id: string; deviceId: string | null; eventType: string; detectedAt: string }>;
  pagination: { limit: number; offset: number; count: number; total: number };
}
type Read = ((query: string) => Promise<Answer>) & { activeBreaches(): Promise<number> };

interface Fixture {
  deviceOne: string;
  everySite: Read;
  siteOneOnly: Read;
  /** Limited to a site without any device. */
  emptySiteOnly: Read;
}

async function insertDevice(orgId: string, siteId: string): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${id}, ${orgId}, ${siteId}, ${`agent-${id}`}, ${`host-${id.slice(0, 8)}`}, 'windows', '11', 'amd64', '2.0.0')
  `);
  return id;
}

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const siteOne = await createSite({ orgId: org.id, name: 'Site one' });
  const siteTwo = await createSite({ orgId: org.id, name: 'Site two' });
  const deviceOne = await insertDevice(org.id, siteOne.id);
  const deviceTwo = await insertDevice(org.id, siteTwo.id);

  const sla = randomUUID();
  const otherSla = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_sla_configs (id, org_id, name, rpo_target_minutes, rto_target_minutes) VALUES
      (${sla}, ${org.id}, 'SLA', 60, 120),
      (${otherSla}, ${otherOrg.id}, 'Other SLA', 60, 120)
  `);
  // 40 events to one time; every third is of another kind.
  const insertEvents = (orgId: string, configId: string, deviceId: string | null, count: number) => getTestDb().execute(sql`
    INSERT INTO backup_sla_events (org_id, sla_config_id, device_id, event_type, detected_at)
    SELECT ${orgId}::uuid, ${configId}::uuid, ${deviceId}::uuid,
      CASE WHEN n % 3 = 0 THEN 'missed_backup' ELSE 'rpo_breach' END,
      timestamp '2026-04-01 00:00:00' + (n / 40) * interval '1 hour'
    FROM generate_series(0, ${count}::int - 1) AS n
  `);
  await insertEvents(org.id, sla, deviceOne, SITE_ONE);
  await insertEvents(org.id, sla, deviceTwo, SITE_TWO);
  await insertEvents(org.id, sla, null, NO_DEVICE);
  await insertEvents(otherOrg.id, otherSla, null, 5);

  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: 'backup', action: 'read' }]);
  const app = new Hono().route('/backup', backupRoutes);
  const reader = async (siteIds: string[] | null): Promise<Read> => {
    const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `u-${randomUUID()}@example.com` });
    await assignUserToOrganization(user.id, org.id, role.id);
    if (siteIds) {
      await getTestDb().execute(sql`
        UPDATE organization_users SET site_ids = ARRAY[${sql.join(siteIds.map((id) => sql`${id}`), sql`, `)}]::uuid[]
        WHERE user_id = ${user.id} AND org_id = ${org.id}
      `);
    }
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId: org.id, partnerId: partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const get = async <T>(path: string) => {
      const res = await app.request(`/backup/sla${path}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      return await res.json() as T;
    };
    return Object.assign((query: string) => get<Answer>(`/events${query}`), {
      activeBreaches: async () => (await get<{ data: { activeBreaches: number } }>('/dashboard')).data.activeBreaches,
    });
  };
  const emptySite = await createSite({ orgId: org.id, name: 'Site without a device' });
  return {
    deviceOne, everySite: await reader(null), siteOneOnly: await reader([siteOne.id]), emptySiteOnly: await reader([emptySite.id]),
  };
}

async function everyPage(read: Read, limit: number, filters = ''): Promise<{ rows: Answer['data']; totals: number[] }> {
  const rows: Answer['data'] = [];
  const totals: number[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = await read(`?limit=${limit}&offset=${offset}${filters}`);
    totals.push(page.pagination.total);
    rows.push(...page.data);
    if (page.data.length < limit) return { rows, totals };
  }
}

describe('SLA breach events beyond the first 100 (real Postgres)', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await seed();
  });

  it('without a page: the newest 100 and the number of all', async () => {
    const answer = await f.everySite('');
    expect(answer.data).toHaveLength(100);
    expect(answer.pagination).toEqual({ limit: 100, offset: 0, count: 100, total: SITE_ONE + SITE_TWO + NO_DEVICE });
  });

  it('page by page: every event once, newest first', async () => {
    const { rows, totals } = await everyPage(f.everySite, 30);
    expect(new Set(totals)).toEqual(new Set([200]));
    expect(rows).toHaveLength(200);
    expect(new Set(rows.map((row) => row.id)).size).toBe(200);
    // Uuids sort the same as text; so does an ISO time.
    const keys = rows.map((row) => `${row.detectedAt} ${row.id}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it('a reader of one site gets and counts that site and the events without a device', async () => {
    const { rows, totals } = await everyPage(f.siteOneOnly, 50);
    expect(new Set(totals)).toEqual(new Set([SITE_ONE + NO_DEVICE]));
    expect(new Set(rows.map((row) => row.id)).size).toBe(SITE_ONE + NO_DEVICE);
    expect(new Set(rows.map((row) => row.deviceId))).toEqual(new Set([f.deviceOne, null]));
  });

  it('counts what the filters for the kind and the period leave', async () => {
    const kind = await everyPage(f.siteOneOnly, 20, '&eventType=missed_backup');
    // 0, 3, … 129 of the site and 0, 3, 6, 9 without a device.
    expect(new Set(kind.totals)).toEqual(new Set([44 + 4]));
    expect(kind.rows).toHaveLength(48);
    expect(kind.rows.every((row) => row.eventType === 'missed_backup')).toBe(true);

    const period = await everyPage(f.siteOneOnly, 20, '&from=2026-04-01T01:00:00Z&to=2026-04-01T02:00:00Z');
    expect(new Set(period.totals)).toEqual(new Set([80]));
    expect(period.rows).toHaveLength(80);
  });

  it('lists with state=open exactly the events that "Active breaches" counts, for each reader', async () => {
    // Also in the other organization, which nobody here may read.
    await getTestDb().execute(sql`UPDATE backup_sla_events SET resolved_at = now() WHERE event_type = 'missed_backup'`);
    const all = { every: SITE_ONE + SITE_TWO + NO_DEVICE, one: SITE_ONE + NO_DEVICE };
    // Every third of 130, 60 and 10 is resolved.
    const resolved = { every: 44 + 20 + 4, one: 44 + 4 };

    for (const [read, open, closed] of [
      [f.everySite, all.every - resolved.every, resolved.every],
      [f.siteOneOnly, all.one - resolved.one, resolved.one],
    ] as const) {
      const listed = await everyPage(read, 25, '&state=open');
      expect(await read.activeBreaches()).toBe(open);
      expect(new Set(listed.totals)).toEqual(new Set([open]));
      expect(new Set(listed.rows.map((row) => row.id)).size).toBe(open);
      expect(listed.rows.every((row) => row.eventType === 'rpo_breach')).toBe(true);
      expect((await read('?state=resolved')).pagination.total).toBe(closed);
    }

    expect(await f.emptySiteOnly.activeBreaches()).toBe(0);
    expect((await f.emptySiteOnly('?state=open')).pagination.total).toBe(0);
  });
});
