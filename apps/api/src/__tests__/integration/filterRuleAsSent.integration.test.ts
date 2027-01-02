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
 * through the saved-filter routes (preview, create, update) and the device
 * group routes (create, update, and the group preview of the stored rule).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices, savedFilters } from '../../db/schema';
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
  runDb('saved filters and device groups: number ranges keep numbers, an impossible date is refused, valid ranges are stored as sent and evaluate', async () => {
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

    const savedRule = async (id: string) => (await withSystemDbAccessContext(() => db.select({ conditions: savedFilters.conditions })
      .from(savedFilters).where(eq(savedFilters.id, id))))[0]?.conditions;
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

    // --- Saved filters ------------------------------------------------------
    // Preview and create refuse 30 February before any coercion.
    await refusedNaming(await client.post(`/filters/preview?orgId=${orgId}`, { conditions: IMPOSSIBLE }), '2026-02-30', 'preview');
    await refusedNaming(await client.post(`/filters?orgId=${orgId}`, { name: 'Impossible', conditions: IMPOSSIBLE }), '2026-02-30', 'create');
    const impossibleRows = await withSystemDbAccessContext(() => db.select({ id: savedFilters.id }).from(savedFilters)
      .where(eq(savedFilters.name, 'Impossible')));
    expect(impossibleRows).toEqual([]);

    // A valid date range is stored as sent and evaluates.
    const dates = lastSeenBetween('2026-03-02', '2026-04-01T00:00:00.000Z');
    const created = await client.post(`/filters?orgId=${orgId}`, { name: 'March', conditions: dates });
    expect(created.status, await created.clone().text()).toBe(201);
    const savedId = ((await created.json()) as { data: { id: string } }).data.id;
    expect(await savedRule(savedId)).toEqual(dates);
    expect(await previewIds(dates)).toEqual([short]);

    // PATCH to a numeric range sent as text: stored as numbers, not dates.
    const patched = await client.patch(`/filters/${savedId}`, { conditions: uptimeBetween('10', '90') });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect(await savedRule(savedId)).toEqual(uptimeBetween(10, 90));
    // The stored rule evaluates as numbers, and so does the same rule previewed.
    const savedPreview = await client.post(`/filters/${savedId}/preview`, {});
    expect(savedPreview.status, await savedPreview.clone().text()).toBe(200);
    expect(((await savedPreview.json()) as { data: { totalCount: number } }).data.totalCount).toBe(1);
    expect(await previewIds(uptimeBetween('10', '90'))).toEqual([short]);
    expect(await previewIds(uptimeBetween(10, 1000))).toEqual([long, short].sort());

    // PATCH to 30 February: 400, and the stored rule is unchanged.
    await refusedNaming(await client.patch(`/filters/${savedId}`, { conditions: IMPOSSIBLE }), '2026-02-30', 'saved filter patch');
    expect(await savedRule(savedId)).toEqual(uptimeBetween(10, 90));
    // A number text no JSON number holds: 400, the stored rule unchanged.
    await refusedNaming(await client.patch(`/filters/${savedId}`, { conditions: uptimeBetween('10', 'Infinity') }), 'uptimeSeconds', 'saved filter infinity');
    expect(await savedRule(savedId)).toEqual(uptimeBetween(10, 90));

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
