/**
 * #12931: a warranty vendor that rejects this deployment's credentials is one
 * fault of the deployment. Real Postgres and Redis, the real worker job and
 * providers; only the vendor's HTTP answers and the alert channel are stubbed.
 */
import './setup';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const sendOpsAlert = vi.hoisted(() => vi.fn(async (_message: { title: string; body: string }) => true));
vi.mock('../../services/opsAlerts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/opsAlerts')>()),
  sendOpsAlert,
}));

import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { getRedis } from '../../services/redis';
import { getCredentialRejections } from '../../services/warrantyProviders';
import { processWarrantyJob } from '../../services/warrantyWorker';

const SECRET = 'dell-secret-value';
const vendor = { token: 200, lookup: 200 };
const calls = { token: 0, lookup: 0 };
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  Object.assign(vendor, { token: 200, lookup: 200 });
  Object.assign(calls, { token: 0, lookup: 0 });
  sendOpsAlert.mockReset().mockResolvedValue(true);
  vi.stubEnv('DELL_CLIENT_ID', 'dell-id');
  vi.stubEnv('DELL_CLIENT_SECRET', SECRET);
  vi.stubEnv('LENOVO_API_KEY', '');
  vi.stubEnv('LENOVO_WARRANTY_ENABLED', '');
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token')) {
      calls.token += 1;
      // Ends at once, so that no lookup finds the token of an earlier one.
      return json({ access_token: 't', expires_in: 0 }, vendor.token);
    }
    calls.lookup += 1;
    if (vendor.lookup !== 200) return json({}, vendor.lookup);
    return json([{
      serviceTag: url.searchParams.get('servicetags'),
      entitlements: [{ startDate: '2026-01-01', endDate: '2099-01-01' }],
    }], 200);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await clearRedis('state', 'probe', 'alert');
});

const clearRedis = (...what: string[]) =>
  getRedis()!.del(...what.map((part) => `warranty:credentials:dell:${part}`));
/** The hour between two tries has passed. */
const anHourLater = () => clearRedis('probe');

async function seed(manufacturers: string[]) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const ids: string[] = [];
  for (const [i, manufacturer] of manufacturers.entries()) {
    const tag = `${Date.now()}-${i}`;
    const [row] = (await getTestDb().execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      VALUES (${org.id}, ${site.id}, ${`agent-${tag}`}, ${`host-${tag}`}, 'windows', '11', 'amd64', '1.0.0')
      RETURNING id`)) as unknown as Array<{ id: string }>;
    await getTestDb().execute(sql`
      INSERT INTO device_hardware (device_id, org_id, manufacturer, serial_number)
      VALUES (${row!.id}, ${org.id}, ${manufacturer}, ${`SN${i}`})`);
    ids.push(row!.id);
  }
  return ids;
}
const rows = async () => (await getTestDb().execute(sql`
  SELECT device_id::text AS id, status, last_sync_error AS error FROM device_warranty`)) as unknown as Array<{ id: string; status: string; error: string | null }>;
const makeAllDue = () => getTestDb().execute(sql`UPDATE device_warranty SET next_sync_at = now() - interval '1 day'`);

it('alerts once, pauses the vendor, and says when it answers again', async () => {
  const ids = await seed(['Dell Inc.', 'Dell Inc.', 'Dell Inc.', 'Acme Whitebox']);
  vendor.token = 401;

  await processWarrantyJob({ type: 'sync-batch' });
  expect(calls.token, 'one refused request, not one per device').toBe(1);
  expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  const alert = sendOpsAlert.mock.calls[0]![0];
  expect(alert.title).toContain('Dell');
  expect(alert.body).toContain('HTTP status: 401');
  expect(alert.title + alert.body).not.toContain(SECRET);
  expect((await getCredentialRejections()).get('dell')?.status).toBe(401);

  // The next sweep: one try for Dell, the other vendors' devices as always.
  await makeAllDue();
  await anHourLater();
  const synced = await processWarrantyJob({ type: 'sync-batch' });
  expect(calls.token).toBe(2);
  expect(synced, 'the page holds only the device of another make').toMatchObject({ synced: 1 });
  expect(sendOpsAlert).toHaveBeenCalledTimes(1);

  // A single refresh within the hour does not ask the vendor either.
  await processWarrantyJob({ type: 'sync-single', deviceId: ids[0]!, force: true });
  expect(calls.token).toBe(2);
  expect((await rows()).find((r) => r.id === ids[0])?.error).toContain('paused');

  vendor.token = 200;
  await makeAllDue();
  await anHourLater();
  await processWarrantyJob({ type: 'sync-batch' });
  expect(sendOpsAlert).toHaveBeenCalledTimes(2);
  expect(sendOpsAlert.mock.calls[1]![0].title).toContain('again');
  expect((await getCredentialRejections()).size).toBe(0);
  const after = await rows();
  for (const id of ids.slice(0, 3)) expect(after.find((r) => r.id === id)).toMatchObject({ status: 'active', error: null });
});

it('a token that is given while the lookup is refused does not count as accepted', async () => {
  await seed(['Dell Inc.']);
  vendor.lookup = 403;
  for (let sweep = 0; sweep < 3; sweep++) {
    await processWarrantyJob({ type: 'sync-batch' });
    await makeAllDue();
    await anHourLater();
  }
  expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  expect(sendOpsAlert.mock.calls[0]![0].body).toContain('HTTP status: 403');
});

it('an outage of the vendor is no credential fault', async () => {
  await seed(['Dell Inc.']);
  vendor.token = 503;
  await processWarrantyJob({ type: 'sync-batch' });
  expect(sendOpsAlert).not.toHaveBeenCalled();
  expect((await getCredentialRejections()).size).toBe(0);
});

it('tries an alert again that could not be delivered', async () => {
  await seed(['Dell Inc.']);
  vendor.token = 401;
  sendOpsAlert.mockResolvedValueOnce(false);
  await processWarrantyJob({ type: 'sync-batch' });
  await makeAllDue();
  await processWarrantyJob({ type: 'sync-batch' });
  await processWarrantyJob({ type: 'sync-batch' });
  expect(sendOpsAlert).toHaveBeenCalledTimes(2);
});

it('raises nothing without a configured vendor, and forgets removed credentials', async () => {
  await seed(['Dell Inc.']);
  vendor.token = 401;
  await processWarrantyJob({ type: 'sync-batch' });
  vi.stubEnv('DELL_CLIENT_SECRET', '');
  await makeAllDue();
  await processWarrantyJob({ type: 'sync-batch' });
  expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  expect(await getRedis()!.keys('warranty:credentials:dell:*')).toEqual([]);
});
