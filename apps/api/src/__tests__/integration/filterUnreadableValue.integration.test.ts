/**
 * A condition whose value its column cannot read (#14387), against real
 * Postgres: the Devices page's "Site is" chip with no site picked, beside a
 * complete condition. The preview answers 400 naming the field instead of a
 * 500 from Postgres (22P02); the device list and its counts answer complete
 * filters as they did; a group whose stored rule already holds such a value
 * still loads and takes an edit, and evaluates as it did before.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, savedFilters } from '../../db/schema';
import { filterRoutes } from '../../routes/filters';
import { groupRoutes } from '../../routes/groups';
import { deviceRoutes } from '../../routes/devices';
import { GroupEvaluationError, resolveEffectiveGroupMembers } from '../../services/groupMembership';
import { filterValueErrorResponse } from '../../middleware/filterValueErrorResponse';
import { createIntegrationTestClient, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const ONLINE = { field: 'status', operator: 'equals', value: 'online' };

describe('a value its column cannot read (#14387)', () => {
  runDb('preview: 400 naming the field; list and counts: complete filters unchanged; stored rule: loads, edits, evaluates as before', async () => {
    const app = new Hono();
    app.route('/filters', filterRoutes);
    app.route('/groups', groupRoutes);
    app.route('/devices', deviceRoutes);
    // As the API's own error handler (index.ts) answers it.
    app.onError((err, c) => filterValueErrorResponse(err, c) ?? c.json({ error: 'Internal Server Error' }, 500));
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const siteA = await createSite({ orgId });
    const siteB = await createSite({ orgId });
    const [onlineA, offlineA, onlineB] = [randomUUID(), randomUUID(), randomUUID()];
    await withSystemDbAccessContext(() => db.insert(devices).values([
      { id: onlineA, siteId: siteA.id, status: 'online' as const },
      { id: offlineA, siteId: siteA.id, status: 'offline' as const },
      { id: onlineB, siteId: siteB.id, status: 'online' as const },
    ].map((d, i) => ({
      ...d, orgId, agentId: d.id, hostname: `unreadable-${i}`,
      osType: 'windows' as const, osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
    }))));

    // --- The preview: both of its paths ---------------------------------
    const preview = (conditions: unknown, idsOnly = false) =>
      client.post(`/filters/preview?orgId=${orgId}`, { conditions, ...(idsOnly ? { idsOnly: true } : {}) });

    for (const value of ['', 'not-a-site']) {
      const half = where(ONLINE, { field: 'siteId', operator: 'equals', value });
      for (const idsOnly of [false, true]) {
        const res = await preview(half, idsOnly);
        expect(res.status, `${JSON.stringify(value)} idsOnly=${idsOnly}`).toBe(400);
        const body = await res.json() as { error: string; details: string[] };
        expect(body.error).toBe('Invalid filter');
        expect(body.details.join(' ')).toContain('siteId');
      }
    }
    // The other typed columns answer the same way.
    for (const condition of [
      { field: 'uptimeSeconds', operator: 'greaterThan', value: 'lots' },
      { field: 'lastSeenAt', operator: 'before', value: '' },
      { field: 'isHeadless', operator: 'equals', value: 'maybe' },
    ]) {
      const res = await preview(where(ONLINE, condition));
      expect(res.status, condition.field).toBe(400);
      expect(((await res.json()) as { details: string[] }).details.join(' ')).toContain(condition.field);
    }

    // A number column keeps numbers (#14387): a number text no JSON number
    // holds is refused in a request, naming the field.
    for (const condition of [
      { field: 'metrics.cpuPercent', operator: 'greaterThan', value: 'NaN' },
      { field: 'metrics.cpuPercent', operator: 'lessThan', value: 'Infinity' },
      { field: 'daysSinceLastSeen', operator: 'lessThan', value: 'Infinity' },
    ]) {
      const res = await preview(where(ONLINE, condition));
      expect(res.status, condition.field).toBe(400);
      expect(((await res.json()) as { details: string[] }).details.join(' ')).toContain(condition.field);
    }

    // Every other form Postgres reads keeps working against the real columns.
    for (const condition of [
      { field: 'uptimeSeconds', operator: 'greaterThan', value: '1_000' },
      { field: 'metrics.cpuPercent', operator: 'greaterThan', value: '1e2' },
      { field: 'hardware.cpuCores', operator: 'equals', value: '0x1F' },
      { field: 'lastSeenAt', operator: 'after', value: '2026-01-01T10:00:00+05' },
      { field: 'lastSeenAt', operator: 'after', value: '20260101T100000Z' },
      { field: 'enrolledAt', operator: 'before', value: '2026-01-01 10:00 America/New_York' },
      { field: 'isHeadless', operator: 'equals', value: 0 },
      { field: 'siteId', operator: 'equals', value: siteA.id.replace(/-/g, '').toUpperCase() },
    ]) {
      const res = await preview(where(ONLINE, condition));
      expect(res.status, `${condition.field} ${JSON.stringify(condition.value)}: ${await res.clone().text()}`).toBe(200);
    }

    // A complete filter previews as it did.
    const complete = where(ONLINE, { field: 'siteId', operator: 'equals', value: siteA.id });
    const full = await preview(complete);
    expect(full.status).toBe(200);
    expect(((await full.json()) as { data: { totalCount: number } }).data.totalCount).toBe(1);
    const ids = await preview(complete, true);
    expect(ids.status).toBe(200);
    expect(((await ids.json()) as { data: { deviceIds: string[] } }).data.deviceIds).toEqual([onlineA]);

    // --- The device list and its counts ---------------------------------
    const listQuery = (filter: unknown) => ({ scope: { orgIds: [orgId] }, class: 'agent', page: 1, pageSize: 200, filter });
    const list = async (filter: unknown) => {
      const res = await client.post('/devices/query', listQuery(filter));
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json() as { data: Array<{ id: string }>; pagination: { total: number | null } };
      return { ids: body.data.map((row) => row.id).sort(), total: body.pagination.total };
    };
    expect(await list(complete)).toEqual({ ids: [onlineA], total: 1 });
    expect(await list(where(ONLINE))).toEqual({ ids: [onlineA, onlineB].sort(), total: 2 });
    expect(await list(where({ field: 'siteId', operator: 'in', value: [siteA.id, siteB.id] })))
      .toEqual({ ids: [onlineA, offlineA, onlineB].sort(), total: 3 });

    const counts = await client.post('/devices/query/counts', {
      query: listQuery(where(ONLINE)),
      counts: [{ key: 'total' }, { key: 'siteA', filter: where({ field: 'siteId', operator: 'equals', value: siteA.id }) }],
    });
    expect(counts.status, await counts.clone().text()).toBe(200);
    expect(((await counts.json()) as { counts: Record<string, number> }).counts).toEqual({ total: 2, siteA: 1 });

    // The list answers the half-built filter with the same 400, never a 500.
    const listHalf = await client.post('/devices/query', listQuery(where(ONLINE, { field: 'siteId', operator: 'equals', value: '' })));
    expect(listHalf.status).toBe(400);
    expect(await listHalf.text()).toContain('siteId');

    // --- A stored group rule that already holds such a value -------------
    const groupId = randomUUID();
    const storedRule = where(ONLINE, { field: 'siteId', operator: 'equals', value: '' });
    await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      id: groupId, orgId, name: 'Stored half-built rule', type: 'dynamic' as const,
      filterConditions: storedRule, filterFieldsUsed: ['status', 'siteId'],
    }));

    const loaded = await client.get(`/groups/${groupId}`);
    expect(loaded.status, await loaded.clone().text()).toBe(200);

    const renamed = await client.patch(`/groups/${groupId}`, { name: 'Renamed half-built rule' });
    expect(renamed.status, await renamed.clone().text()).toBe(200);

    // A save that sends the rule back evaluates it, which fails on the value:
    // a 400 naming the field, not the evaluation's 500.
    const resent = await client.patch(`/groups/${groupId}`, { name: 'Renamed again', type: 'dynamic', filterConditions: storedRule });
    expect(resent.status, await resent.clone().text()).toBe(400);
    expect(await resent.text()).toContain('siteId');

    // A changed rule holding such a value is checked in full.
    const changed = await client.patch(`/groups/${groupId}`, {
      filterConditions: where({ field: 'siteId', operator: 'equals', value: '' }),
    });
    expect(changed.status, await changed.clone().text()).toBe(400);
    expect(await changed.text()).toContain('siteId');

    const namesSiteId = async (res: Response, label: string) => {
      const text = await res.text();
      expect(res.status, `${label}: ${text}`).toBe(400);
      expect(text, label).toContain('siteId');
    };

    // The group's own preview: 400 naming the field.
    await namesSiteId(await client.post(`/groups/${groupId}/preview`, {}), 'group preview');

    // Routes that evaluate the stored rule without sending it: the same 400
    // from the error handler, never a 500.
    await namesSiteId(await client.patch(`/groups/${groupId}`, { siteId: siteA.id }), 'site change');
    await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({
      groupId, deviceId: onlineA, orgId, addedBy: 'manual' as const, isPinned: true,
    }));
    await namesSiteId(await client.delete(`/groups/${groupId}/devices/${onlineA}/pin`), 'unpin');

    // A static group made dynamic puts its stored rule into effect: checked in full.
    const staticId = randomUUID();
    await withSystemDbAccessContext(() => db.insert(deviceGroups).values({
      id: staticId, orgId, name: 'Static with a half-built rule', type: 'static' as const,
      filterConditions: where({ field: 'siteId', operator: 'equals', value: '' }), filterFieldsUsed: ['siteId'],
    }));
    await namesSiteId(await client.patch(`/groups/${staticId}`, { type: 'dynamic' }), 'static made dynamic');

    // A saved filter holding such a value: a rename that sends the rule back
    // unchanged saves; a changed rule holding it is refused.
    const savedId = randomUUID();
    const savedRule = where(ONLINE, { field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: '2026-02-01' } },
      { field: 'siteId', operator: 'equals', value: '' });
    await withSystemDbAccessContext(() => db.insert(savedFilters).values({ id: savedId, orgId, name: 'Half-built saved filter', conditions: savedRule }));
    const savedRename = await client.patch(`/filters/${savedId}`, { name: 'Renamed saved filter', conditions: savedRule });
    expect(savedRename.status, await savedRename.clone().text()).toBe(200);
    await namesSiteId(await client.patch(`/filters/${savedId}`, { conditions: where({ field: 'siteId', operator: 'equals', value: '' }) }), 'saved filter changed');

    // A saved filter edited from a valid range to 30 February, a different
    // text that a date parser rolls forward to the stored 2 March: a change,
    // checked in full on the text sent, refused, and the stored rule kept.
    const rangeId = randomUUID();
    const validRange = where({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-03-02T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' } });
    await withSystemDbAccessContext(() => db.insert(savedFilters).values({ id: rangeId, orgId, name: 'Valid range', conditions: validRange }));
    const rolled = await client.patch(`/filters/${rangeId}`, {
      conditions: where({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-30', to: '2026-04-01T00:00:00.000Z' } }),
    });
    const rolledText = await rolled.text();
    expect(rolled.status, rolledText).toBe(400);
    expect(rolledText).toContain('2026-02-30');
    const [keptRange] = await withSystemDbAccessContext(() => db.select({ conditions: savedFilters.conditions })
      .from(savedFilters).where(eq(savedFilters.id, rangeId)));
    expect(keptRange?.conditions).toEqual(validRange);
    const rangeRename = await client.patch(`/filters/${rangeId}`, { name: 'Valid range, renamed', conditions: validRange });
    expect(rangeRename.status, await rangeRename.clone().text()).toBe(200);

    // Evaluation fails on the value as it did before (engine_error), now
    // without sending it to Postgres.
    const group = { id: groupId, orgId, partnerId: null, type: 'dynamic' as const, siteId: null, filterConditions: storedRule };
    const evaluation = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers(group, orgId).then(
      () => null,
      (error: unknown) => error,
    ));
    expect(evaluation).toBeInstanceOf(GroupEvaluationError);
    expect((evaluation as GroupEvaluationError).reason).toBe('engine_error');
  });
});
