import './setup';

import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { patchRoutes } from '../../routes/patches/index';
import { createAccessToken } from '../../services/jwt';
import { getTestDb } from './setup';
import { assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions } from './db-utils';

/**
 * GET /patches/jobs and GET /patches/jobs/:id on real Postgres, through the
 * auth middleware: order, pages, search, the state filter, the counts and the
 * restart are of the rows the reader may see.
 */

type Answer = { status: number; body: any };
type Client = (path: string) => Promise<Answer>;

const app = new Hono().route('/patches', patchRoutes);
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

async function client(user: { id: string; email: string }, roleId: string, orgId: string, partnerId: string): Promise<Client> {
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return async (path) => {
    const res = await app.request(`/patches${path}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
}

async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const siteA = (await createSite({ orgId: org.id, name: 'Site A' })).id;
  const siteB = (await createSite({ orgId: org.id, name: 'Site B' })).id;
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: 'devices', action: 'read' }]);
  const person = async () => {
    const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `p-${randomUUID()}@example.com` });
    await assignUserToOrganization(user.id, org.id, role.id);
    return user;
  };
  const everywhere = await person();
  const oneSite = await person();
  await getTestDb().execute(sql`UPDATE organization_users SET site_ids = ARRAY[${siteA}]::uuid[] WHERE user_id = ${oneSite.id} AND org_id = ${org.id}`);
  return {
    orgId: org.id, siteA, siteB,
    all: await client(everywhere, role.id, org.id, partner.id),
    onlyA: await client(oneSite, role.id, org.id, partner.id),
  };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

async function device(t: Tenant, siteId: string, hostname: string, over: { displayName?: string; status?: string; lastSeenAt?: Date; uptime?: number; reportedAt?: Date } = {}): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, display_name, os_type, os_version, architecture, agent_version, status, last_seen_at, uptime_seconds, battery_status)
    VALUES (${id}, ${t.orgId}, ${siteId}, ${`agent-${id}`}, ${hostname}, ${over.displayName ?? null}, 'windows', '11', 'amd64', '2.0.0',
      ${over.status ?? 'online'}, ${over.lastSeenAt?.toISOString() ?? null}::timestamp, ${over.uptime ?? null},
      ${over.reportedAt ? JSON.stringify({ reportedAt: over.reportedAt.toISOString() }) : null}::jsonb)
  `);
  return id;
}

async function job(t: Tenant, name: string, deviceIds: string[], over: { status?: string; createdAt?: Date; scheduledAt?: Date; completedAt?: Date } = {}): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO patch_jobs (id, org_id, name, targets, status, devices_total, created_at, scheduled_at, completed_at)
    VALUES (${id}, ${t.orgId}, ${name}, ${JSON.stringify({ deviceIds })}::jsonb, ${over.status ?? 'completed'}, ${deviceIds.length},
      ${(over.createdAt ?? new Date()).toISOString()}::timestamp, ${over.scheduledAt?.toISOString() ?? null}::timestamp, ${over.completedAt?.toISOString() ?? null}::timestamp)
  `);
  return id;
}

async function result(jobId: string, deviceId: string, over: { patchId?: string; status?: string; completedAt?: Date; reboot?: boolean; hold?: string; createdAt?: Date; error?: string; exitCode?: number } = {}): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO patch_job_results (id, job_id, device_id, patch_id, status, completed_at, reboot_required, restart_hold_reason, created_at, output, error_message, exit_code)
    VALUES (${id}, ${jobId}, ${deviceId}, ${over.patchId ?? null}, ${over.status ?? 'completed'}, ${over.completedAt?.toISOString() ?? null}::timestamp,
      ${over.reboot ?? false}, ${over.hold ?? null}, ${(over.createdAt ?? new Date('2026-12-01T00:00:00Z')).toISOString()}::timestamp, 'log',
      ${over.error ?? null}, ${over.exitCode ?? null})
  `);
  return id;
}

async function patch(title: string): Promise<string> {
  const id = randomUUID();
  await getTestDb().execute(sql`INSERT INTO patches (id, source, external_id, title) VALUES (${id}, 'microsoft', ${`ext-${id}`}, ${title})`);
  return id;
}

/** The device has the install of this job and has not answered yet. */
const atWork = (t: Tenant, jobId: string, deviceId: string) => getTestDb().execute(sql`
  INSERT INTO device_commands (device_id, type, status, payload, executed_at)
  VALUES (${deviceId}, 'install_patches', 'sent', ${JSON.stringify({ patchJobId: jobId })}::jsonb, now())
`);

const ids = (answer: Answer): string[] => answer.body.data.map((row: { id: string }) => row.id);
const resultIds = (answer: Answer): string[] => answer.body.data.results.map((row: { id: string }) => row.id);

let t: Tenant;
beforeEach(async () => { t = await tenant(); });

describe('GET /patches/jobs', () => {
  it('gives every job once over pages of equal names, in both directions, and the order of today without a sort', async () => {
    const at = minutes(-60);
    const all = await Promise.all(Array.from({ length: 7 }, () => job(t, 'Same name', [], { createdAt: at })));
    for (const order of ['asc', 'desc']) {
      const walked: string[] = [];
      for (const page of [1, 2, 3, 4]) walked.push(...ids(await t.all(`/jobs?sort=name&order=${order}&limit=2&page=${page}`)));
      expect(walked).toEqual([...all].sort((a, b) => (order === 'asc' ? 1 : -1) * (a < b ? -1 : 1)));
    }
    const newest = await job(t, 'Newest', []);
    expect(ids(await t.all('/jobs?limit=1'))).toEqual([newest]);
  });

  it('puts jobs without the time last in both directions', async () => {
    const [never, early, late] = [await job(t, 'never', []), await job(t, 'early', [], { scheduledAt: minutes(-90) }), await job(t, 'late', [], { scheduledAt: minutes(-30) })];
    expect(ids(await t.all('/jobs?sort=scheduledAt&order=asc'))).toEqual([early, late, never]);
    expect(ids(await t.all('/jobs?sort=scheduledAt&order=desc'))).toEqual([late, early, never]);
  });

  it('finds a part of the name in any case, and takes % and _ as they are written', async () => {
    const percent = await job(t, 'Wave 50% of Servers', []);
    await job(t, 'Wave 500 of servers', []);
    const under = await job(t, 'ring_one', []);
    await job(t, 'ringXone', []);
    const found = await t.all(`/jobs?search=${encodeURIComponent('50% OF')}`);
    expect(ids(found)).toEqual([percent]);
    expect(found.body.pagination.total).toBe(1);
    expect(ids(await t.all('/jobs?search=ring_one'))).toEqual([under]);
  });

  it.each([
    ['%', 'Wave 50% done', '0% d', 'Wave 50 and done'],
    ['_', 'ring_one', 'g_o', 'ringXone'],
    ['a backslash', 'Share \\\\files\\new', 's\\n', 'Share filesnew'],
  ])('finds only the names that contain %s', async (_character, name, search, other) => {
    const wanted = await job(t, name, []);
    await job(t, other, []);
    const found = await t.all(`/jobs?search=${encodeURIComponent(search)}`);
    expect(ids(found)).toEqual([wanted]);
    expect(found.body.pagination.total).toBe(1);
  });

  it.each(['sort=devices', 'order=up', 'search=%00'])('refuses %s', async (query) => {
    expect((await t.all(`/jobs?${query}`)).status).toBe(400);
  });

  it('a person of one site finds, sorts and counts only the jobs of that site, and nobody those of another organization', async () => {
    const a = await device(t, t.siteA, 'a');
    const b = await device(t, t.siteB, 'b');
    const mine = await job(t, 'Monthly A', [a, b]);
    const theirs = await job(t, 'Monthly B', [b]);
    const other = await tenant();
    await job(other, 'Monthly elsewhere', [await device(other, other.siteA, 'x')]);

    const narrow = await t.onlyA('/jobs?search=monthly&sort=name&order=asc');
    expect(ids(narrow)).toEqual([mine]);
    expect(narrow.body.pagination.total).toBe(1);
    expect(narrow.body.data[0].targets.deviceIds).toEqual([a]);
    const wide = await t.all('/jobs?search=monthly&sort=name&order=asc');
    expect(ids(wide)).toEqual([mine, theirs]);
    expect(wide.body.pagination.total).toBe(2);
  });
});

describe('GET /patches/jobs/:id', () => {
  it('without the new parameters sends every result, with the device, its site and no pages', async () => {
    const d = await device(t, t.siteA, 'WS-1', { displayName: 'Front desk', status: 'offline', lastSeenAt: minutes(-5) });
    const id = await job(t, 'j', [d]);
    await result(id, d, { patchId: await patch('KB1') });
    await result(id, d, { hold: 'bitlocker_suspend_failed' });
    const { data } = (await t.all(`/jobs/${id}`)).body;
    expect(data.results).toHaveLength(2);
    expect(data.results[0]).toMatchObject({
      deviceHostname: 'WS-1', deviceDisplayName: 'Front desk', deviceStatus: 'offline', deviceLastSeenAt: expect.any(String),
      siteId: t.siteA, siteName: 'Site A', restartedAt: null, output: 'log',
    });
    expect(data).not.toHaveProperty('resultsPagination');
    expect(data).not.toHaveProperty('resultCounts');
  });

  it('gives every result once over pages of equal times, and the total of the whole job', async () => {
    const d = await device(t, t.siteA, 'WS-1');
    const id = await job(t, 'j', [d]);
    const all: string[] = [];
    for (let i = 0; i < 5; i += 1) all.push(await result(id, d, { patchId: await patch(`KB${i}`) }));
    const walked: string[] = [];
    for (const page of [1, 2, 3]) {
      const answer = await t.all(`/jobs/${id}?page=${page}&limit=2`);
      expect(answer.body.data.resultsPagination).toEqual({ page, limit: 2, total: 5 });
      walked.push(...resultIds(answer));
    }
    expect([...walked].sort()).toEqual([...all].sort());
  });

  it('a queued result whose install is at work is found, counted and listed as running, not as queued', async () => {
    const [busy, waiting] = [await device(t, t.siteA, 'busy'), await device(t, t.siteA, 'waiting')];
    const id = await job(t, 'j', [busy, waiting], { status: 'running' });
    const [one, two] = [await result(id, busy, { status: 'queued' }), await result(id, waiting, { status: 'queued' })];
    await atWork(t, id, busy);
    const running = await t.all(`/jobs/${id}?page=1&limit=10&status=running`);
    expect(resultIds(running)).toEqual([one]);
    expect(running.body.data.results[0]).toMatchObject({ status: 'running', state: 'running', startedAt: expect.any(String) });
    expect(running.body.data.resultCounts).toMatchObject({ total: 2, running: 1, queued: 1 });
    expect(running.body.data.resultsPagination.total).toBe(1);
    expect(resultIds(await t.all(`/jobs/${id}?limit=10&status=queued`))).toEqual([two]);
  });

  it('searches the device by both names and the patch by its title, with % as it is written', async () => {
    const [named, plain] = [await device(t, t.siteA, 'WS-1', { displayName: 'Front desk' }), await device(t, t.siteA, 'WS-2')];
    const id = await job(t, 'j', [named, plain]);
    const one = await result(id, named, { patchId: await patch('100% coverage') });
    const two = await result(id, plain, { patchId: await patch('100 other') });
    const find = async (text: string) => resultIds(await t.all(`/jobs/${id}?limit=10&search=${encodeURIComponent(text)}`)).sort();
    expect(await find('front DESK')).toEqual([one]);
    expect(await find('ws-1')).toEqual([one]);
    expect(await find('100%')).toEqual([one]);
    expect(await find('ws-')).toEqual([one, two].sort());
  });

  it('a held restart belongs to the rows of its device, and its own row is listed only for a device without another', async () => {
    const [both, alone] = [await device(t, t.siteA, 'both'), await device(t, t.siteA, 'alone')];
    const id = await job(t, 'j', [both, alone]);
    const failed = await result(id, both, { patchId: await patch('KB1'), status: 'failed' });
    await result(id, both, { hold: 'bitlocker_suspend_failed' });
    const only = await result(id, alone, { hold: 'bitlocker_agent_too_old' });
    const held = await t.all(`/jobs/${id}?limit=10&status=restartHeld&sort=status&order=asc`);
    expect(held.body.data.results.map((r: any) => [r.id, r.state, r.deviceRestartHoldReason])).toEqual([
      [failed, 'failed', 'bitlocker_suspend_failed'], [only, 'restartHeld', 'bitlocker_agent_too_old'],
    ]);
    expect(held.body.data.resultCounts).toMatchObject({ total: 2, failed: 1, restartHeld: 2, completed: 0 });
  });

  it('the rows of a page bring their own error, exit code and output', async () => {
    const d = await device(t, t.siteA, 'a');
    const id = await job(t, 'j', [d]);
    const one = await result(id, d, { patchId: await patch('KB1'), status: 'failed', error: 'disk full', exitCode: 112 });
    const two = await result(id, d, { patchId: await patch('KB2'), status: 'skipped', error: 'not approved' });
    const { results } = (await t.all(`/jobs/${id}?limit=10&sort=patch&order=asc`)).body.data;
    expect(results.map((r: any) => [r.id, r.errorMessage, r.exitCode, r.output])).toEqual([[one, 'disk full', 112, 'log'], [two, 'not approved', null, 'log']]);
  });

  it('a person of one site gets the rows, counts, totals and names of that site only', async () => {
    const [a, b] = [await device(t, t.siteA, 'host-a'), await device(t, t.siteB, 'host-b')];
    const id = await job(t, 'j', [a, b]);
    const mine = await result(id, a, { status: 'failed' });
    await result(id, b, { status: 'failed' });
    await result(id, b, { status: 'skipped', patchId: await patch('KB1') });
    const answer = await t.onlyA(`/jobs/${id}?page=1&limit=1&sort=device&order=desc`);
    expect(resultIds(answer)).toEqual([mine]);
    expect(answer.body.data.resultsPagination.total).toBe(1);
    expect(answer.body.data.resultCounts).toMatchObject({ total: 1, failed: 1, skipped: 0 });
    expect(answer.body.data.targets.deviceIds).toEqual([a]);
    expect(resultIds(await t.onlyA(`/jobs/${id}?limit=10&search=host-b`))).toEqual([]);
    expect(JSON.stringify(answer.body)).not.toMatch(/host-b|Site B/);
    expect(resultIds(await t.onlyA(`/jobs/${id}`))).toEqual([mine]);
  });

  it('a filter that leaves nothing is an empty page, while a job of another site or organization is not found', async () => {
    const b = await device(t, t.siteB, 'host-b');
    const id = await job(t, 'j', [b]);
    await result(id, b);
    const none = await t.all(`/jobs/${id}?limit=10&status=failed`);
    expect(none.status).toBe(200);
    expect(none.body.data).toMatchObject({ results: [], resultsPagination: { total: 0 }, resultCounts: { total: 1 } });
    expect((await t.onlyA(`/jobs/${id}?limit=10`)).status).toBe(404);
    expect((await (await tenant()).all(`/jobs/${id}?limit=10`)).status).toBe(404);
  });

  it.each(['limit=201', 'limit=0', 'page=0', 'status=gone', 'status=failed,gone', 'sort=site', 'search=%00'])('refuses %s', async (query) => {
    const id = await job(t, 'j', []);
    expect((await t.all(`/jobs/${id}?${query}`)).status).toBe(400);
  });
});

describe('whether a device restarted since its result', () => {
  const DONE = minutes(-120);
  const boot = (deviceId: string, at: Date) => getTestDb().execute(sql`
    INSERT INTO device_boot_metrics (device_id, org_id, boot_timestamp, total_boot_seconds, startup_item_count, startup_items)
    VALUES (${deviceId}, ${t.orgId}, ${at.toISOString()}::timestamp, 30, 0, '[]'::jsonb)
  `);
  const after = (n: number) => new Date(DONE.getTime() + n * 60_000);
  /** One result that needs a restart, read back. */
  async function read(d: string) {
    const id = await job(t, 'j', [d]);
    await result(id, d, { patchId: await patch('KB1'), completedAt: DONE, reboot: true });
    const { data } = (await t.all(`/jobs/${id}?limit=10`)).body;
    return { restartedAt: data.results[0].restartedAt, state: data.results[0].state, waiting: data.resultCounts.restartNeeded };
  }
  const WAITS = { restartedAt: null, state: 'restartNeeded', waiting: 1 };
  const restarted = (at: Date) => ({ restartedAt: at.toISOString(), state: 'completed', waiting: 0 });

  it('is the newest start after it', async () => {
    const d = await device(t, t.siteA, 'a');
    for (const n of [-60, 10, 30]) await boot(d, after(n));
    expect(await read(d)).toEqual(restarted(after(30)));
  });

  it.each([['before it', -60], ['within 5 minutes of it', 4]])('is not a start %s', async (_name, n) => {
    // The uptime would say otherwise; without the time of its heartbeat the reported start counts.
    const d = await device(t, t.siteA, 'a', { lastSeenAt: minutes(-1), uptime: 60 });
    await boot(d, after(n));
    expect(await read(d)).toEqual(WAITS);
  });

  it('is not a start in the future, which only a wrong clock gives', async () => {
    const d = await device(t, t.siteA, 'a');
    await boot(d, minutes(60 * 24));
    expect(await read(d)).toEqual(WAITS);
  });

  /** A device whose last heartbeat, 100 minutes after the result, says that it started that many minutes after it. */
  const heard = (startedAfter: number) => device(t, t.siteA, 'a', { lastSeenAt: after(100), uptime: (100 - startedAfter) * 60, reportedAt: after(100) });

  it('two minutes after it counts by the heartbeat, with and without a reported start, and 30 seconds after does not', async () => {
    expect(await read(await heard(2))).toEqual(restarted(after(2)));
    const both = await heard(2);
    await boot(both, after(1.5));
    expect(await read(both)).toEqual(restarted(after(1.5)));
    expect(await read(await heard(0.5))).toEqual(WAITS);
    expect(await read(await heard(-200))).toEqual(WAITS);
  });

  it('two minutes after it does not count by a reported start alone, and six minutes after does', async () => {
    const [two, six] = [await device(t, t.siteA, 'two'), await device(t, t.siteA, 'six')];
    await boot(two, after(2));
    await boot(six, after(6));
    expect(await read(two)).toEqual(WAITS);
    expect(await read(six)).toEqual(restarted(after(6)));
  });

  it('is not known from an uptime without the time of its heartbeat', async () => {
    expect(await read(await device(t, t.siteA, 'a', { lastSeenAt: after(100), uptime: 40 * 60 }))).toEqual(WAITS);
    expect(await read(await device(t, t.siteA, 'b'))).toEqual(WAITS);
  });

  it('comes from the uptime of the last heartbeat when the reported starts miss it or their clock is wrong', async () => {
    const seen = { lastSeenAt: after(100), uptime: 40 * 60, reportedAt: after(100) };
    const missed = await device(t, t.siteA, 'missed', seen);
    await boot(missed, after(-6000));
    expect(await read(missed)).toEqual(restarted(after(60)));
    const wrongClock = await device(t, t.siteA, 'wrong', { ...seen, uptime: 130 * 60 });
    await boot(wrongClock, after(30));
    expect(await read(wrongClock)).toEqual(WAITS);
  });

  it('ends the held restart of the device', async () => {
    const d = await device(t, t.siteA, 'a');
    await boot(d, after(30));
    const id = await job(t, 'j', [d]);
    await result(id, d, { completedAt: DONE, hold: 'bitlocker_suspend_failed' });
    const { results, resultCounts } = (await t.all(`/jobs/${id}?limit=10`)).body.data;
    expect(results[0]).toMatchObject({ state: 'completed', deviceRestartHoldReason: null, restartHoldReason: 'bitlocker_suspend_failed', restartedAt: after(30).toISOString() });
    expect(resultCounts).toMatchObject({ total: 1, restartHeld: 0, completed: 1 });
  });

  it('is not claimed by an uptime from before the device came back', async () => {
    // It said "up for 60 minutes" 10 minutes before the result ended; the contact after that brought no uptime.
    const d = await device(t, t.siteA, 'a', { lastSeenAt: after(100), uptime: 3600, reportedAt: after(-10) });
    expect(await read(d)).toEqual(WAITS);
  });
});
