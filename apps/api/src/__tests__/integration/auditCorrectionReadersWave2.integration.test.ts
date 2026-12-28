/**
 * #14783: after a request that did not save its changes, the reports, the
 * change history of the device and the assistant's two tools show it. The pair
 * comes from a real request that fails at COMMIT; the readers run as breeze_app.
 *
 * Run: pnpm test-stack up; cd apps/api && npx vitest run --config
 * vitest.integration.config.ts src/__tests__/integration/auditCorrectionReadersWave2.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext } from '../../db';
import { auditLogs, devices, sites } from '../../db/schema';
import { authMiddleware, type AuthContext } from '../../middleware/auth';
import { auditLogRoutes } from '../../routes/auditLogs';
import { eventsRoutes } from '../../routes/devices/events';
import { executeTool } from '../../services/aiTools';
import { correctionIdFor, waitForRunningCorrections } from '../../services/auditCorrections';
import { writeRouteAudit } from '../../services/auditEvents';
import { awaitAuditRows } from './auditWait';
import { setupTestEnvironment } from './db-utils';
import { failItemAtCommit } from './helpers/bulkAuditTiming';
import { getTestDb } from './setup';

type Entry = Record<string, any>;
type Env = Awaited<ReturnType<typeof setupTestEnvironment>>;

const ACTIONS = ['device.update', 'policy.update'];
let env: Env;
let device: typeof devices.$inferSelect;
/** Ids by action: written by the request that failed, and by the one that was saved. */
let lost: Record<string, string>;
let saved: Record<string, string>;

const get = async (path: string): Promise<Entry> => {
  const app = new Hono().route('/audit-logs', auditLogRoutes).route('/devices', eventsRoutes);
  const res = await app.request(path, { headers: { Authorization: `Bearer ${env.token}` } });
  expect(res.status, path).toBe(200);
  return await res.json() as Entry;
};

/** One request that renames the site and records both actions. */
async function change(): Promise<Response> {
  const app = new Hono();
  app.onError((_err, c) => c.json({ error: 'internal' }, 500));
  app.post('/probe', authMiddleware, async (c) => {
    await db.update(sites).set({ name: 'renamed' }).where(eq(sites.id, env.site.id));
    for (const action of ACTIONS) {
      writeRouteAudit(c as never, {
        orgId: env.organization.id, action, resourceType: 'device', resourceId: device.id, resourceName: device.hostname,
      });
    }
    return c.json({ ok: true });
  });
  return app.request('/probe', { method: 'POST', headers: { Authorization: `Bearer ${env.token}` } });
}
const rowsOfCaller = () => getTestDb().select().from(auditLogs).where(eq(auditLogs.actorId, env.user.id));
const mark = (action: string) => ({ id: correctionIdFor(lost[action]!), outcome: 'not_saved', part: 'request' });
const link = (action: string) => ({ id: lost[action], action, outcome: 'not_saved' });

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  env = await setupTestEnvironment({ scope: 'organization' });
  const suffix = randomUUID().slice(0, 8);
  [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id, siteId: env.site.id, agentId: `readers-${suffix}`, hostname: `readers-${suffix}`, osType: 'linux',
    osVersion: '24.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning() as [typeof devices.$inferSelect];

  const failed = await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, change);
  expect(failed.status).toBe(500);
  await waitForRunningCorrections(10_000);
  const pair = await awaitAuditRows(rowsOfCaller, 4);
  expect(pair).toHaveLength(4);
  const isFirst = (row: { action: string }) => row.action !== 'audit.entry.corrected';
  lost = Object.fromEntries(pair.filter(isFirst).map((row) => [row.action, row.id]));

  expect((await change()).status).toBe(200);
  const all = await awaitAuditRows(rowsOfCaller, 6);
  expect(all).toHaveLength(6);
  const before = new Set(pair.map((row) => row.id));
  saved = Object.fromEntries(all.filter((row) => !before.has(row.id)).map((row) => [row.action, row.id]));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('readers after a request whose change was not saved (real Postgres)', () => {
  it('the reports and the stats count both actions and say how many were corrected', async () => {
    const activity = await get('/audit-logs/reports/user-activity');
    expect(activity).toMatchObject({ totalUsers: 1, totalEvents: 4, corrected: 2 });
    expect(activity.actionsPerUser).toMatchObject([{ userId: env.user.id, actionCount: 4, corrected: 2 }]);
    const recent = new Map(activity.recentActivity.map((entry: Entry) => [entry.id, entry.correction]));
    expect(recent).toEqual(new Map(ACTIONS.flatMap((action) => [[lost[action], mark(action)], [saved[action], null]] as const)));

    expect(await get('/audit-logs/reports/security-events')).toMatchObject({
      totalEvents: 2, corrected: 1, loginAttempts: 0, loginAttemptsCorrected: 0,
      byAction: [{ action: 'policy.update', count: 2, corrected: 1 }],
    });
    // `device.update` is no action of the compliance report.
    expect(await get('/audit-logs/reports/compliance')).toMatchObject({
      totalEvents: 2, corrected: 1, dataChanges: 2, dataChangesCorrected: 1, dataAccess: 0, dataAccessCorrected: 0,
      byAction: [{ action: 'policy.update', count: 2, corrected: 1 }],
    });

    const stats = await get('/audit-logs/stats');
    expect(stats).toMatchObject({ totalEvents: 4, corrected: 2, byUser: [{ userId: env.user.id, actionCount: 4, corrected: 2 }] });
    expect(stats.byCategory.sort((a: Entry, b: Entry) => a.category.localeCompare(b.category))).toEqual([
      { category: 'device', count: 2, corrected: 1 }, { category: 'policy', count: 2, corrected: 1 },
    ]);
  });

  it('the device history shows the pair in every view that shows the first entry', async () => {
    const events = async (query: string) => (await get(`/devices/${device.id}/events${query}`));
    const ids = (body: Entry) => body.data.map((entry: Entry) => entry.id).sort();
    const pairOf = (action: string) => [lost[action], correctionIdFor(lost[action]!), saved[action]].sort();

    for (const query of ['?category=device', '?actions=device.', '?search=device.update', '?category=device&withTotal=true']) {
      const body = await events(query);
      expect(ids(body), query).toEqual(pairOf('device.update'));
      if (query.includes('withTotal')) expect(body.pagination.total).toBe(3);
      const byId = new Map<string, Entry>(body.data.map((entry: Entry) => [entry.id, entry]));
      expect(byId.get(lost['device.update']!)).toMatchObject({
        message: `Device updated — ${device.hostname} (request not saved)`, correction: mark('device.update'), corrects: null,
      });
      expect(byId.get(correctionIdFor(lost['device.update']!)!)).toMatchObject({
        message: `Correction of an earlier entry — ${device.hostname}`, category: 'device', correction: null, corrects: link('device.update'),
      });
      expect(byId.get(saved['device.update']!)).toMatchObject({
        message: `Device updated — ${device.hostname}`, correction: null, corrects: null,
      });
    }
    expect(ids(await events('?category=policy'))).toEqual(pairOf('policy.update'));
    expect(ids(await events('?category=alert'))).toEqual([]);
    expect(ids(await events(''))).toEqual([...pairOf('device.update'), ...pairOf('policy.update')].sort());
  });

  it('get_device_events and query_audit_log carry the mark', async () => {
    const orgId = env.organization.id;
    const auth = {
      principal: { kind: 'user_session' }, user: { id: env.user.id, email: env.user.email, name: 'Op', isPlatformAdmin: false },
      token: { mfa: true }, partnerId: env.partner.id, orgId, scope: 'organization', accessibleOrgIds: [orgId],
      orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, orgId), canAccessOrg: (id: string) => id === orgId,
      canAccessSite: () => true,
    } as unknown as AuthContext;
    const run = async (tool: string, input: Entry): Promise<Entry> => JSON.parse(await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] }, () => executeTool(tool, input, auth)));

    const { events } = await run('get_device_events', { deviceId: device.id, category: 'device' });
    const event = new Map<string, Entry>(events.map((entry: Entry) => [entry.id, entry]));
    expect(event.size).toBe(3);
    expect(event.get(lost['device.update']!)).toMatchObject({ correction: mark('device.update'), corrects: null });
    expect(event.get(correctionIdFor(lost['device.update']!)!)).toMatchObject({ correction: null, corrects: { id: lost['device.update'] } });
    expect(event.get(saved['device.update']!)).toMatchObject({ correction: null, corrects: null });

    const { entries } = await run('query_audit_log', { resourceType: 'device', resourceId: device.id });
    const entry = new Map<string, Entry>(entries.map((row: Entry) => [row.id, row]));
    expect(entry.size).toBe(6);
    for (const action of ACTIONS) {
      expect(entry.get(lost[action]!)!.correction).toEqual(mark(action));
      expect(entry.get(correctionIdFor(lost[action]!)!)!.corrects).toEqual(link(action));
      expect(entry.get(saved[action]!)).not.toHaveProperty('correction');
      expect(entry.get(saved[action]!)).not.toHaveProperty('corrects');
    }
  });
});
