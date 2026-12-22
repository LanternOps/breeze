/**
 * A rule from a request is checked as sent and stored or evaluated in the
 * form the check returns, never another (#14387), against real Postgres and
 * reading each saved row back:
 *
 * - a number column keeps numbers: a numeric range sent as text is stored
 *   as numbers (it was stored as dates in 2001 and 1990);
 * - a date column keeps dates: an impossible date (30 February) is refused
 *   before anything reads it as a date (it was stored as 2 March);
 * - valid ranges of each kind are stored as sent and still evaluate;
 *
 * through the filter preview and the device group routes (create, update, and
 * the group preview of the stored rule).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices } from '../../db/schema';
import { filterRoutes } from '../../routes/filters';
import { groupRoutes } from '../../routes/groups';
import { filterValueErrorResponse } from '../../middleware/filterValueErrorResponse';
import { createIntegrationTestClient, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const uptimeBetween = (from: unknown, to: unknown) => where({ field: 'uptimeSeconds', operator: 'between', value: { from, to } });
const lastSeenBetween = (from: string, to: string) => where({ field: 'lastSeenAt', operator: 'between', value: { from, to } });
const IMPOSSIBLE = lastSeenBetween('2026-02-30', '2026-04-01T00:00:00.000Z');

describe('a rule from a request is stored and evaluated as checked (#14387)', () => {
  runDb('filter preview and device groups: number ranges keep numbers, an impossible date is refused, valid ranges are stored as sent and evaluate', async () => {
    const app = new Hono();
    app.route('/filters', filterRoutes);
    app.route('/groups', groupRoutes);
    app.onError((err, c) => filterValueErrorResponse(err, c) ?? c.json({ error: 'Internal Server Error' }, 500));
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const site = await createSite({ orgId });
    const [short, long] = [randomUUID(), randomUUID()];
    await withSystemDbAccessContext(() => db.insert(devices).values([
      { id: short, uptimeSeconds: 50, lastSeenAt: new Date('2026-03-15T12:00:00.000Z') },
      { id: long, uptimeSeconds: 500, lastSeenAt: new Date('2026-05-15T12:00:00.000Z') },
    ].map((d, i) => ({
      ...d, orgId, siteId: site.id, agentId: d.id, hostname: `as-sent-${i}`, status: 'online' as const,
      osType: 'windows' as const, osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
    }))));

    const groupRule = async (id: string) => (await withSystemDbAccessContext(() => db.select({ filterConditions: deviceGroups.filterConditions })
      .from(deviceGroups).where(eq(deviceGroups.id, id))))[0]?.filterConditions;
    const refusedNaming = async (res: Response, text: string, label: string) => {
      const body = await res.text();
      expect(res.status, `${label}: ${body}`).toBe(400);
      expect(body, label).toContain(text);
    };
    const previewIds = async (conditions: unknown) => {
      const res = await client.post(`/filters/preview?orgId=${orgId}`, { conditions, idsOnly: true });
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { data: { deviceIds: string[] } }).data.deviceIds.sort();
    };

    // --- Filter preview -----------------------------------------------------
    // 30 February is refused before any coercion.
    await refusedNaming(await client.post(`/filters/preview?orgId=${orgId}`, { conditions: IMPOSSIBLE }), '2026-02-30', 'preview');
    // A number text no JSON number holds is refused too.
    await refusedNaming(await client.post(`/filters/preview?orgId=${orgId}`, { conditions: uptimeBetween('10', 'Infinity') }), 'uptimeSeconds', 'preview infinity');
    // A valid date range evaluates, and a numeric range sent as text as numbers.
    const dates = lastSeenBetween('2026-03-02', '2026-04-01T00:00:00.000Z');
    expect(await previewIds(dates)).toEqual([short]);
    expect(await previewIds(uptimeBetween('10', '90'))).toEqual([short]);
    expect(await previewIds(uptimeBetween(10, 1000))).toEqual([long, short].sort());

    // --- Device groups (organization) ---------------------------------------
    await refusedNaming(await client.post('/groups', { orgId, name: 'Impossible group', type: 'dynamic', filterConditions: IMPOSSIBLE }), '2026-02-30', 'group create');
    const createdGroup = await client.post('/groups', { orgId, name: 'Short uptime', type: 'dynamic', filterConditions: uptimeBetween('10', '90') });
    expect(createdGroup.status, await createdGroup.clone().text()).toBe(201);
    const groupId = ((await createdGroup.json()) as { data: { id: string } }).data.id;
    expect(await groupRule(groupId)).toEqual(uptimeBetween(10, 90));
    const groupPreview = async () => {
      const res = await client.post(`/groups/${groupId}/preview`, {});
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { data: { devices: Array<{ id: string }> } }).data.devices.map((d) => d.id).sort();
    };
    expect(await groupPreview()).toEqual([short]);

    // Update to 30 February: 400, the stored rule unchanged.
    await refusedNaming(await client.patch(`/groups/${groupId}`, { filterConditions: IMPOSSIBLE }), '2026-02-30', 'group update');
    expect(await groupRule(groupId)).toEqual(uptimeBetween(10, 90));

    // Update to a valid date range: stored as sent, evaluates.
    const updatedGroup = await client.patch(`/groups/${groupId}`, { filterConditions: dates });
    expect(updatedGroup.status, await updatedGroup.clone().text()).toBe(200);
    expect(await groupRule(groupId)).toEqual(dates);
    expect(await groupPreview()).toEqual([short]);

    // Update back to a numeric range sent as numbers: stored as sent.
    const numeric = await client.patch(`/groups/${groupId}`, { filterConditions: uptimeBetween(100, 1000) });
    expect(numeric.status, await numeric.clone().text()).toBe(200);
    expect(await groupRule(groupId)).toEqual(uptimeBetween(100, 1000));
    expect(await groupPreview()).toEqual([long]);
  });
});
