import { findPartnerOwnedGroupIds } from '../../services/deviceGroupOwnership';
vi.mock('../../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/deviceGroupOwnership')>()),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
vi.mock('../../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
import { Hono } from 'hono';
import { slaRoutes } from './sla';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONFIG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const GROUP_ID = '88888888-8888-4888-8888-888888888888';
const OTHER_DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const OTHER_SITE_GROUP_ID = '77777777-7777-4777-8777-777777777777';
const ORG_WIDE_GROUP_ID = '66666666-6666-4666-8666-666666666666';
const UNKNOWN_GROUP_ID = '55555555-5555-4555-8555-555555555555';

vi.mock('../../services', () => ({}));

const attachNamesMock = vi.hoisted(() => vi.fn(async (_orgId: string, rows: unknown[]) => rows));
vi.mock('./deviceNames', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deviceNames')>()),
  attachDeviceNames: (...args: [string, unknown[]]) => attachNamesMock(...args),
}));

const writeRouteAuditMock = vi.fn();

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'orderBy', 'limit', 'returning', 'values', 'set', 'offset']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const deleteMock = vi.fn(() => chainMock([]));
let authState: {
  user: { id: string; email: string; name: string };
  scope: 'organization' | 'partner' | 'system';
  partnerId: string | null;
  orgId: string | null;
  token: { sub: string };
  accessibleOrgIds?: string[];
  allowedSiteIds?: string[];
  allowedDeviceIds?: string[];
} = {
  user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
  scope: 'organization',
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: 'user-123' },
};
let permissionsState: any;

vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
  or: (...conditions: unknown[]) => ({ op: 'or', conditions }),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  gte: (column: unknown, value: unknown) => ({ op: 'gte', column, value }),
  lte: (column: unknown, value: unknown) => ({ op: 'lte', column, value }),
  isNull: (column: unknown) => ({ op: 'isNull', column }),
  isNotNull: (column: unknown) => ({ op: 'isNotNull', column }),
  inArray: (column: unknown, values: unknown[]) => ({ op: 'inArray', column, values }),
  desc: (value: unknown) => ({ op: 'desc', value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings, values }),
}));

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    selectDistinct: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupSlaConfigs: {
    id: 'backup_sla_configs.id',
    orgId: 'backup_sla_configs.org_id',
    name: 'backup_sla_configs.name',
    createdAt: 'backup_sla_configs.created_at',
    isActive: 'backup_sla_configs.is_active',
  },
  backupSlaEvents: {
    id: 'backup_sla_events.id',
    orgId: 'backup_sla_events.org_id',
    slaConfigId: 'backup_sla_events.sla_config_id',
    deviceId: 'backup_sla_events.device_id',
    detectedAt: 'backup_sla_events.detected_at',
    resolvedAt: 'backup_sla_events.resolved_at',
    eventType: 'backup_sla_events.event_type',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
  },
  deviceGroups: {
    id: 'device_groups.id',
    orgId: 'device_groups.org_id',
    siteId: 'device_groups.site_id',
  },
  backupJobs: {
    id: 'backup_jobs.id',
  },
  recoveryReadiness: {
    orgId: 'recovery_readiness.org_id',
    deviceId: 'recovery_readiness.device_id',
    estimatedRpoMinutes: 'recovery_readiness.estimated_rpo_minutes',
    estimatedRtoMinutes: 'recovery_readiness.estimated_rto_minutes',
  },
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...(args as [])),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    if (permissionsState) {
      c.set('permissions', permissionsState);
    }
    return next();
  }),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
}));

import { authMiddleware } from '../../middleware/auth';

describe('sla routes', () => {
  it.each(['POST', 'PATCH'])('refuses partner group SLA targets without persisting (%s)', async (method) => {
    const groupId = '77777777-7777-4777-8777-777777777777';
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([groupId]);

    const res = await app.request(method === 'POST' ? '/backup/sla/configs' : `/backup/sla/configs/${CONFIG_ID}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({name:'SLA',rpoTargetMinutes:60,rtoTargetMinutes:120,targetGroups:[groupId]}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [groupId] });
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([groupId]);
  });

  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    insertMock.mockReset();
    insertMock.mockImplementation(() => chainMock([]));
    updateMock.mockReset();
    updateMock.mockImplementation(() => chainMock([]));
    deleteMock.mockReset();
    deleteMock.mockImplementation(() => chainMock([]));
    authState = {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    permissionsState = undefined;
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup/sla', slaRoutes);
  });

  it('returns an empty SLA config list', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/sla/configs', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
  });

  // #13578 — a config is org-wide governance and stays readable, but its device
  // targets name devices in other sites: a site-restricted reader sees only the
  // targets inside its own sites. (Such a caller cannot write a config that
  // covers other sites, so a narrowed list never round-trips into a save.)
  // The same holds for device-group targets, under the rule the group read
  // routes apply (groupSiteAllowed): a site-restricted reader sees a group id
  // only when the group is bound to one of its sites. An org-wide group (no
  // site) and an id with no group row fail closed.
  it('narrows SLA config device and group targets to the allowed sites for a site-restricted reader', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([
        {
          id: CONFIG_ID,
          orgId: ORG_ID,
          name: 'Tier 1',
          targetDevices: [DEVICE_ID, OTHER_DEVICE_ID],
          targetGroups: [GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID, UNKNOWN_GROUP_ID],
        },
        { id: 'config-2', orgId: ORG_ID, name: 'Tier 2', targetDevices: [], targetGroups: [OTHER_SITE_GROUP_ID] },
      ]))
      .mockReturnValueOnce(chainMock([
        { id: DEVICE_ID, siteId: SITE_A },
        { id: OTHER_DEVICE_ID, siteId: SITE_B },
      ]));
    const groupQuery = chainMock([
      { id: GROUP_ID, siteId: SITE_A },
      { id: OTHER_SITE_GROUP_ID, siteId: SITE_B },
      { id: ORG_WIDE_GROUP_ID, siteId: null },
    ]);
    selectMock.mockReturnValueOnce(groupQuery);

    const res = await app.request('/backup/sla/configs', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    const [row, row2] = (await res.json()).data;
    expect(row.targetDevices).toEqual([DEVICE_ID]);
    expect(row.targetGroups).toEqual([GROUP_ID]);
    expect(row2.targetGroups).toEqual([]);
    // One lookup of every targeted group id, each once.
    expect(groupQuery.where).toHaveBeenCalledWith({
      op: 'inArray',
      column: 'device_groups.id',
      values: [GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID, UNKNOWN_GROUP_ID],
    });
  });

  it('says whether the caller may change SLA rules', async () => {
    const read = async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      return (await app.request('/backup/sla/configs', { headers: { Authorization: 'Bearer token' } })).json();
    };
    expect((await read()).canWrite).toBe(true);
    authState = { ...authState, allowedSiteIds: [SITE_A] };
    expect((await read()).canWrite).toBe(false);
  });

  it('skips the group lookup for a site-restricted reader when no config targets a group', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([
        { id: CONFIG_ID, orgId: ORG_ID, name: 'Tier 1', targetDevices: [DEVICE_ID], targetGroups: [] },
      ]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, siteId: SITE_A }]));

    const res = await app.request('/backup/sla/configs', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    expect((await res.json()).data[0].targetGroups).toEqual([]);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('keeps every SLA config device and group target for an unrestricted reader', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      { id: CONFIG_ID, orgId: ORG_ID, name: 'Tier 1', targetDevices: [DEVICE_ID, OTHER_DEVICE_ID], targetGroups: [GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID] },
    ]));

    const res = await app.request('/backup/sla/configs', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    const [row] = (await res.json()).data;
    expect(row.targetDevices).toEqual([DEVICE_ID, OTHER_DEVICE_ID]);
    expect(row.targetGroups).toEqual([GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID]);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('keeps every SLA config group target for a partner-scope reader', async () => {
    authState = { ...authState, scope: 'partner', partnerId: 'pppppppp', orgId: null };
    permissionsState = { permissions: [{ resource: 'organizations', action: 'read' }] };
    selectMock.mockReturnValueOnce(chainMock([
      { id: CONFIG_ID, orgId: ORG_ID, name: 'Tier 1', targetDevices: [DEVICE_ID, OTHER_DEVICE_ID], targetGroups: [GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID] },
    ]));

    const res = await app.request(`/backup/sla/configs?orgId=${ORG_ID}`, { method: 'GET', headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    const [row] = (await res.json()).data;
    expect(row.targetDevices).toEqual([DEVICE_ID, OTHER_DEVICE_ID]);
    expect(row.targetGroups).toEqual([GROUP_ID, OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID]);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  describe('seed overdue grace', () => {
    const send = (method: 'POST' | 'PATCH', body: Record<string, unknown>) =>
      app.request(method === 'POST' ? '/backup/sla/configs' : `/backup/sla/configs/${CONFIG_ID}`, {
        method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(method === 'POST'
          ? { name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetDevices: [DEVICE_ID], ...body }
          : body),
      });

    it.each([0, 366, 1.5, '7', null])('rejects %j on create and update', async (seedOverdueGraceDays) => {
      expect((await send('POST', { seedOverdueGraceDays })).status).toBe(400);
      expect((await send('PATCH', { seedOverdueGraceDays })).status).toBe(400);
      expect(insertMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
    });

    it.each([1, 365])('writes and audits %i days on create and update', async (seedOverdueGraceDays) => {
      const row = { id: CONFIG_ID, targetDevices: [DEVICE_ID], targetGroups: [], seedOverdueGraceDays };
      const insert = chainMock([row]);
      const update = chainMock([row]);
      insertMock.mockReturnValueOnce(insert);
      selectMock.mockReturnValueOnce(chainMock([row]));
      updateMock.mockReturnValueOnce(update);
      const grace = { seedOverdueGraceDays };
      expect((await send('POST', grace)).status).toBe(201);
      expect(insert.values).toHaveBeenCalledWith(expect.objectContaining(grace));
      expect(writeRouteAuditMock).toHaveBeenLastCalledWith(expect.anything(),
        expect.objectContaining({ details: expect.objectContaining(grace) }));
      expect((await send('PATCH', grace)).status).toBe(200);
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining(grace));
      expect(writeRouteAuditMock).toHaveBeenLastCalledWith(expect.anything(),
        expect.objectContaining({ details: grace }));
    });

    it('leaves the database default and existing value alone when omitted', async () => {
      const row = { id: CONFIG_ID, targetDevices: [DEVICE_ID], targetGroups: [], seedOverdueGraceDays: 14 };
      const insert = chainMock([row]);
      const update = chainMock([row]);
      insertMock.mockReturnValueOnce(insert);
      selectMock.mockReturnValueOnce(chainMock([row]));
      updateMock.mockReturnValueOnce(update);
      expect((await send('POST', {})).status).toBe(201);
      expect(insert.values.mock.calls[0][0]).not.toHaveProperty('seedOverdueGraceDays');
      expect((await send('PATCH', { name: 'renamed' })).status).toBe(200);
      expect(update.set.mock.calls[0][0]).not.toHaveProperty('seedOverdueGraceDays');
    });
  });

  it('creates an SLA config', async () => {
    insertMock.mockReturnValueOnce(chainMock([{
      id: CONFIG_ID,
      orgId: ORG_ID,
      name: 'Tier 1 Servers',
      rpoTargetMinutes: 15,
      rtoTargetMinutes: 60,
      targetDevices: [DEVICE_ID],
      targetGroups: [],
      alertOnBreach: true,
      isActive: true,
      createdAt: new Date('2026-03-29T00:00:00.000Z'),
      updatedAt: new Date('2026-03-29T00:00:00.000Z'),
    }]));

    const res = await app.request('/backup/sla/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'Tier 1 Servers',
        rpoTargetMinutes: 15,
        rtoTargetMinutes: 60,
        targetDevices: [DEVICE_ID],
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.id).toBe(CONFIG_ID);
  });

  it('returns an empty SLA event list', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/sla/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
  });

  it('denies an explicit out-of-scope SLA event device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([
      { id: DEVICE_ID, siteId: SITE_A },
    ]));

    const res = await app.request(`/backup/sla/events?deviceId=${OTHER_DEVICE_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('narrows SLA event lists to allowed device sites while retaining unattributed events', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const eventsChain = chainMock([
      makeSlaEvent({ deviceId: DEVICE_ID }),
      makeSlaEvent({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: null }),
    ]);
    selectMock
      .mockReturnValueOnce(chainMock([
        { id: DEVICE_ID, siteId: SITE_A },
        { id: OTHER_DEVICE_ID, siteId: SITE_B },
      ]))
      .mockReturnValueOnce(eventsChain);

    const res = await app.request('/backup/sla/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    expect(eventsChain.where).toHaveBeenCalledWith(expect.objectContaining({
      conditions: expect.arrayContaining([
        expect.objectContaining({
          op: 'or',
          conditions: expect.arrayContaining([
            expect.objectContaining({ op: 'isNull', column: 'backup_sla_events.device_id' }),
            expect.objectContaining({ op: 'inArray', column: 'backup_sla_events.device_id', values: [DEVICE_ID] }),
          ]),
        }),
      ]),
    }));
  });

  it('keeps unrestricted SLA event list behavior unchanged', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSlaEvent({ deviceId: DEVICE_ID }),
      makeSlaEvent({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: OTHER_DEVICE_ID }),
    ]));

    const res = await app.request('/backup/sla/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    // The page and the count, and no read of the sites.
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  describe('SLA event pages', () => {
    const events = (query = '') => app.request(`/backup/sla/events${query}`, { headers: { Authorization: 'Bearer token' } });

    it('returns the newest 100 without a page asked for, and says how many there are', async () => {
      const rows = chainMock([makeSlaEvent({ deviceId: DEVICE_ID })]);
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 230 }]));

      const res = await events();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        data: [{ deviceId: DEVICE_ID }],
        pagination: { limit: 100, offset: 0, count: 1, total: 230 },
      });
      expect(rows.limit).toHaveBeenCalledWith(100);
      expect(rows.offset).toHaveBeenCalledWith(0);
    });

    it('reads the page asked for, in an order that is the same for every page', async () => {
      const rows = chainMock([]);
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 230 }]));

      const res = await events('?limit=25&offset=50');

      expect((await res.json()).pagination).toEqual({ limit: 25, offset: 50, count: 0, total: 230 });
      expect(rows.limit).toHaveBeenCalledWith(25);
      expect(rows.offset).toHaveBeenCalledWith(50);
      expect(rows.orderBy).toHaveBeenCalledWith(
        { op: 'desc', value: 'backup_sla_events.detected_at' },
        { op: 'desc', value: 'backup_sla_events.id' },
      );
    });

    it('counts with the conditions of the page: filters and the sites of the reader', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      const rows = chainMock([]);
      const counted = chainMock([{ total: 7 }]);
      selectMock
        .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, siteId: SITE_A }, { id: OTHER_DEVICE_ID, siteId: SITE_B }]))
        .mockReturnValueOnce(rows)
        .mockReturnValueOnce(counted);

      const res = await events('?eventType=rpo_breach&from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z');

      expect((await res.json()).pagination.total).toBe(7);
      const where = counted.where.mock.calls[0]?.[0];
      expect(where).toEqual(rows.where.mock.calls[0]?.[0]);
      expect(where.conditions).toEqual([
        { op: 'eq', column: 'backup_sla_events.org_id', value: ORG_ID },
        {
          op: 'or',
          conditions: [
            { op: 'isNull', column: 'backup_sla_events.device_id' },
            { op: 'inArray', column: 'backup_sla_events.device_id', values: [DEVICE_ID] },
          ],
        },
        { op: 'eq', column: 'backup_sla_events.event_type', value: 'rpo_breach' },
        { op: 'gte', column: 'backup_sla_events.detected_at', value: new Date('2026-01-01T00:00:00Z') },
        { op: 'lte', column: 'backup_sla_events.detected_at', value: new Date('2026-02-01T00:00:00Z') },
      ]);
    });

    it.each([
      ['?limit=500', 200],
      ['?limit=501', 400],
      ['?limit=0', 400],
      ['?offset=-1', 400],
      ['?offset=x', 400],
    ])('answers %s with %i', async (query, status) => {
      expect((await events(query)).status).toBe(status);
      if (status === 400) expect(selectMock).not.toHaveBeenCalled();
    });
  });

  describe('the events that the tile "Active breaches" counts (state)', () => {
    const OTHER_ORG_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const read = (path: string) => app.request(`/backup/sla${path}`, { headers: { Authorization: 'Bearer token' } });
    const whereOf = (chain: any) => chain.where.mock.calls[0][0] as { conditions: unknown[] };
    const defined = (where: { conditions: unknown[] }) => where.conditions.filter(Boolean);

    it.each([
      ['open', { op: 'isNull', column: 'backup_sla_events.resolved_at' }],
      ['resolved', { op: 'isNotNull', column: 'backup_sla_events.resolved_at' }],
    ])('lists and counts only the %s events', async (state, condition) => {
      const rows = chainMock([]);
      const total = chainMock([{ total: 0 }]);
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(total);

      const res = await read(`/events?state=${state}`);
      expect(res.status).toBe(200);
      // The sign for the page that this server knows the filter.
      expect((await res.json()).state).toBe(state);

      expect(whereOf(rows).conditions).toContainEqual(condition);
      expect(whereOf(total)).toEqual(whereOf(rows));
    });

    it('lists both without a state', async () => {
      const rows = chainMock([]);
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 0 }]));
      const answer = await (await read('/events')).json();
      // An answer to a question without a state stays as it was.
      expect(Object.keys(answer)).toEqual(['data', 'pagination']);
      expect(JSON.stringify(whereOf(rows))).not.toContain('resolved_at');
    });

    it.each(['closed', '', 'open,resolved'])('refuses the state "%s"', async (state) => {
      expect((await read(`/events?state=${state}`)).status).toBe(400);
      expect(selectMock).not.toHaveBeenCalled();
    });

    // The tile and its list, asked by the same person, must ask the database the same question.
    it.each([
      ['a person who sees every site', undefined],
      ['a person limited to one site', [SITE_A]],
    ])('asks with the conditions of the tile for %s', async (_who, sites) => {
      if (sites) {
        authState.allowedSiteIds = sites;
        permissionsState = { allowedSiteIds: sites };
      }
      const siteRows = () => chainMock([{ id: DEVICE_ID, siteId: SITE_A }, { id: OTHER_DEVICE_ID, siteId: SITE_B }]);
      const tile = chainMock([{ count: 3 }]);
      if (sites) selectMock.mockReturnValueOnce(siteRows());
      selectMock.mockReturnValueOnce(chainMock([])).mockReturnValueOnce(tile);
      expect((await (await read('/dashboard')).json()).data.activeBreaches).toBe(3);

      selectMock.mockReset();
      selectMock.mockImplementation(() => chainMock([]));
      const rows = chainMock([]);
      if (sites) selectMock.mockReturnValueOnce(siteRows());
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 3 }]));
      expect((await (await read('/events?state=open')).json()).pagination.total).toBe(3);

      const asked = defined(whereOf(rows));
      const counted = defined(whereOf(tile));
      expect(asked).toHaveLength(counted.length);
      expect(asked).toEqual(expect.arrayContaining(counted));
    });

    it.each([
      ['no site', [], []],
      ['a site without a device', [SITE_A], [{ id: OTHER_DEVICE_ID, siteId: SITE_B }]],
    ])('lists nothing open for a person with %s, where the tile says 0', async (_what, sites, orgDevices) => {
      authState.allowedSiteIds = sites;
      permissionsState = { allowedSiteIds: sites };
      selectMock.mockImplementation(() => chainMock(orgDevices));
      expect((await (await read('/dashboard')).json()).data.activeBreaches).toBe(0);

      const res = await read('/events?state=open&limit=10');
      expect(await res.json()).toEqual({ data: [], pagination: { limit: 10, offset: 0, count: 0, total: 0 }, state: 'open' });
    });

    it('takes the sites of the sign-in before those of the role', async () => {
      authState.allowedSiteIds = [SITE_A];
      permissionsState = { allowedSiteIds: [SITE_A, SITE_B] };
      const rows = chainMock([]);
      selectMock
        .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, siteId: SITE_A }, { id: OTHER_DEVICE_ID, siteId: SITE_B }]))
        .mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 0 }]));
      await read('/events?state=open');
      const asked = JSON.stringify(whereOf(rows));
      expect(asked).toContain(DEVICE_ID);
      expect(asked).not.toContain(OTHER_DEVICE_ID);
    });

    it('reads the organization of the person, and refuses a foreign one', async () => {
      authState.accessibleOrgIds = [ORG_ID];
      const rows = chainMock([]);
      selectMock.mockReturnValueOnce(rows).mockReturnValueOnce(chainMock([{ total: 0 }]));
      await read('/events?state=open');
      expect(whereOf(rows).conditions).toContainEqual({ op: 'eq', column: 'backup_sla_events.org_id', value: ORG_ID });

      selectMock.mockClear();
      expect((await read(`/events?state=open&orgId=${OTHER_ORG_ID}`)).status).toBe(400);
      expect(selectMock).not.toHaveBeenCalled();
    });
  });

  it('names the device on each SLA event (#13447)', async () => {
    attachNamesMock.mockImplementationOnce(async (_orgId, rows) =>
      (rows as Array<{ deviceId: string | null }>).map((r) => ({ ...r, deviceName: r.deviceId ? 'FRONT-DESK-01' : null })));
    selectMock.mockReturnValueOnce(chainMock([makeSlaEvent({ deviceId: DEVICE_ID })]));

    const res = await app.request('/backup/sla/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data[0].deviceName).toBe('FRONT-DESK-01');
    expect(attachNamesMock).toHaveBeenCalledWith(ORG_ID, expect.any(Array));
  });

  it('returns an SLA dashboard summary', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([cfg('c1'), cfg('c2'), cfg('c3')]))
      .mockReturnValueOnce(chainMock([{ count: 1 }]))
      .mockReturnValueOnce(chainMock([{ count: 4 }]))
      .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
      .mockReturnValueOnce(chainMock([{ slaConfigId: 'c1' }]));

    const res = await app.request('/backup/sla/dashboard', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.activeConfigs).toBe(3);
    expect(body.data.measuredConfigs).toBe(3);
    expect(body.data.unscopedConfigs).toBe(0);
    expect(body.data.compliantConfigs).toBe(2);
    expect(body.data.compliancePercent).toBe(67);
    expect(body.data.avgRpoMinutes).toBe(15);
    expect(body.data.avgRtoMinutes).toBe(45);
  });

  it('reports null (not 100 / 0) when the org has no SLA configs at all (#12095)', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      .mockReturnValueOnce(chainMock([{ avgRpo: 0, avgRto: 0 }]))
      .mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.compliancePercent).toBeNull();
    expect(data.avgRpoMinutes).toBeNull();
    expect(data.avgRtoMinutes).toBeNull();
    expect(data.activeConfigs).toBe(0);
    expect(data.unscopedConfigs).toBe(0);
  });

  it('does not count a config that targets nothing as compliant, and surfaces it (#12335)', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([cfg('empty', [], [])]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      // Readiness rows exist for other devices; they must not be presented as this SLA's measurement.
      .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
      .mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    const { data } = await res.json();
    expect(data.activeConfigs).toBe(1);
    expect(data.measuredConfigs).toBe(0);
    expect(data.unscopedConfigs).toBe(1);
    expect(data.compliantConfigs).toBe(0);
    expect(data.compliancePercent).toBeNull();
    expect(data.avgRpoMinutes).toBeNull();
    expect(data.avgRtoMinutes).toBeNull();
  });

  it('does not read a targeted config that was never evaluated as 100% compliant', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([cfg('fresh', [DEVICE_ID], [], null)]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      .mockReturnValueOnce(chainMock([{ count: 0 }]))
      .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
      .mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    const { data } = await res.json();
    expect(data).toMatchObject({
      activeConfigs: 1, measuredConfigs: 0, unscopedConfigs: 0, unevaluatedConfigs: 1,
      compliantConfigs: 0, compliancePercent: null, avgRpoMinutes: null, avgRtoMinutes: null,
    });
  });

  it('measures only targeted configs when targeted and empty-scope configs are mixed', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([cfg('ok'), cfg('bad', [], [GROUP_ID]), cfg('empty', [], [])]))
      .mockReturnValueOnce(chainMock([{ count: 1 }]))
      .mockReturnValueOnce(chainMock([{ count: 1 }]))
      .mockReturnValueOnce(chainMock([{ avgRpo: 30, avgRto: 90 }]))
      .mockReturnValueOnce(chainMock([{ slaConfigId: 'bad' }]));

    const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

    const { data } = await res.json();
    expect(data).toMatchObject({
      activeConfigs: 3, measuredConfigs: 2, unscopedConfigs: 1,
      compliantConfigs: 1, compliancePercent: 50, avgRpoMinutes: 30, avgRtoMinutes: 90,
    });
  });

  it('narrows the SLA dashboard to allowed device sites (same rule as /backup/health)', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const breachesChain = chainMock([{ count: 1 }]);
    const eventsChain = chainMock([{ count: 4 }]);
    const readinessChain = chainMock([{ avgRpo: 15, avgRto: 45 }]);
    selectMock
      // 1. resolveSiteAllowedDeviceIds
      .mockReturnValueOnce(chainMock([
        { id: DEVICE_ID, siteId: SITE_A },
        { id: OTHER_DEVICE_ID, siteId: SITE_B },
      ]))
      .mockReturnValueOnce(chainMock([cfg('c1'), cfg('c2'), cfg('c3')]))
      .mockReturnValueOnce(breachesChain)
      .mockReturnValueOnce(eventsChain)
      .mockReturnValueOnce(readinessChain)
      .mockReturnValueOnce(chainMock([{ slaConfigId: 'c1' }]));

    const res = await app.request('/backup/sla/dashboard', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    // Events keep unattributed rows (device_id NULL), matching GET /events.
    const eventScoped = expect.objectContaining({
      op: 'or',
      conditions: expect.arrayContaining([
        expect.objectContaining({ op: 'isNull', column: 'backup_sla_events.device_id' }),
        expect.objectContaining({ op: 'inArray', column: 'backup_sla_events.device_id', values: [DEVICE_ID] }),
      ]),
    });
    for (const chain of [breachesChain, eventsChain]) {
      expect(chain.where).toHaveBeenCalledWith(expect.objectContaining({
        op: 'and',
        conditions: expect.arrayContaining([eventScoped]),
      }));
    }
    // recovery_readiness is always per-device: plain membership, no NULL arm.
    expect(readinessChain.where).toHaveBeenCalledWith(expect.objectContaining({
      op: 'and',
      conditions: expect.arrayContaining([
        expect.objectContaining({ op: 'inArray', column: 'recovery_readiness.device_id', values: [DEVICE_ID] }),
      ]),
    }));
  });

  describe('SLA dashboard config counts follow the viewer sites (#13643)', () => {
    // mixed: in-site compliant device + out-of-site breached device.
    // outside: out-of-site device, out-of-site group, org-wide group and a
    // group id with no row (the last two fail closed), breached.
    // inGroup: an in-site group only, never evaluated.
    // empty: targets nothing at all, so it stays visible as unscoped.
    const configs = () => [
      cfg('mixed', [DEVICE_ID, OTHER_DEVICE_ID]),
      cfg('outside', [OTHER_DEVICE_ID], [OTHER_SITE_GROUP_ID, ORG_WIDE_GROUP_ID, UNKNOWN_GROUP_ID]),
      cfg('inGroup', [], [GROUP_ID], null),
      cfg('empty', [], []),
    ];
    const groups = [
      { id: GROUP_ID, siteId: SITE_A },
      { id: OTHER_SITE_GROUP_ID, siteId: SITE_B },
      { id: ORG_WIDE_GROUP_ID, siteId: null },
    ];

    it('counts only configs with an in-site target, judged on in-site devices', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      selectMock
        .mockReturnValueOnce(chainMock([
          { id: DEVICE_ID, siteId: SITE_A },
          { id: OTHER_DEVICE_ID, siteId: SITE_B },
        ]))
        .mockReturnValueOnce(chainMock(configs()))
        .mockReturnValueOnce(chainMock([{ count: 0 }]))
        .mockReturnValueOnce(chainMock([{ count: 0 }]))
        .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
        // Breach rows are site-filtered in SQL: the out-of-site breaches are gone.
        .mockReturnValueOnce(chainMock([]))
        .mockReturnValueOnce(chainMock(groups));

      const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject({
        activeConfigs: 3, measuredConfigs: 1, unscopedConfigs: 1, unevaluatedConfigs: 1,
        compliantConfigs: 1, compliancePercent: 100,
      });
    });

    it('keeps the not-measured state when no in-site config has been evaluated', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      selectMock
        .mockReturnValueOnce(chainMock([
          { id: DEVICE_ID, siteId: SITE_A },
          { id: OTHER_DEVICE_ID, siteId: SITE_B },
        ]))
        .mockReturnValueOnce(chainMock([cfg('outside', [OTHER_DEVICE_ID]), cfg('inGroup', [], [GROUP_ID], null)]))
        .mockReturnValueOnce(chainMock([{ count: 0 }]))
        .mockReturnValueOnce(chainMock([{ count: 0 }]))
        .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
        .mockReturnValueOnce(chainMock([]))
        .mockReturnValueOnce(chainMock(groups));

      const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect((await res.json()).data).toMatchObject({
        activeConfigs: 1, measuredConfigs: 0, unevaluatedConfigs: 1,
        compliancePercent: null, avgRpoMinutes: null, avgRtoMinutes: null,
      });
    });

    it('counts every config org-wide for an unrestricted reader on the same data', async () => {
      selectMock
        .mockReturnValueOnce(chainMock(configs()))
        .mockReturnValueOnce(chainMock([{ count: 2 }]))
        .mockReturnValueOnce(chainMock([{ count: 2 }]))
        .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
        .mockReturnValueOnce(chainMock([{ slaConfigId: 'mixed' }, { slaConfigId: 'outside' }]));

      const res = await app.request('/backup/sla/dashboard', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect((await res.json()).data).toMatchObject({
        activeConfigs: 4, measuredConfigs: 2, unscopedConfigs: 1, unevaluatedConfigs: 1,
        compliantConfigs: 0, compliancePercent: 0,
      });
      expect(selectMock).toHaveBeenCalledTimes(5);
    });
  });

  it('fails the SLA dashboard closed for an empty site ceiling', async () => {
    permissionsState = { allowedSiteIds: [] };

    const res = await app.request('/backup/sla/dashboard', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: {
        activeConfigs: 0,
        measuredConfigs: 0,
        unscopedConfigs: 0,
        unevaluatedConfigs: 0,
        compliancePercent: null,
        compliantConfigs: 0,
        activeBreaches: 0,
        totalEventsLast30d: 0,
        avgRpoMinutes: null,
        avgRtoMinutes: null,
      },
    });
    // No aggregate ran: nothing was queried at all.
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('keeps unrestricted SLA dashboard behavior unchanged', async () => {
    const breachesChain = chainMock([{ count: 1 }]);
    selectMock
      .mockReturnValueOnce(chainMock([cfg('c1'), cfg('c2'), cfg('c3')]))
      .mockReturnValueOnce(breachesChain)
      .mockReturnValueOnce(chainMock([{ count: 4 }]))
      .mockReturnValueOnce(chainMock([{ avgRpo: 15, avgRto: 45 }]))
      .mockReturnValueOnce(chainMock([{ slaConfigId: 'c1' }]));

    const res = await app.request('/backup/sla/dashboard', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    // No device resolution query, and no device predicate on the aggregates.
    expect(selectMock).toHaveBeenCalledTimes(5);
    expect(breachesChain.where).toHaveBeenCalledWith(expect.objectContaining({
      op: 'and',
      conditions: expect.not.arrayContaining([expect.objectContaining({ op: 'inArray' })]),
    }));
  });

  describe('site-ceiling write gate on SLA configs (org-wide governance)', () => {
    const CEILING_DENIED = 'Site-restricted users cannot modify organization-wide settings. Ask an unrestricted administrator.';
    const send = (method: 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>) => app.request(
      method === 'POST' ? '/backup/sla/configs' : `/backup/sla/configs/${CONFIG_ID}`,
      {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    const expectNothingTouched = () => {
      expect(selectMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
      expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    };

    it('refuses a site-restricted create that targets a device outside the allowlist', async () => {
      authState.allowedSiteIds = [SITE_A];
      const res = await send('POST', { name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetDevices: [OTHER_DEVICE_ID] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CEILING_DENIED });
      expectNothingTouched();
    });

    it('refuses a site-restricted create that targets a device group', async () => {
      authState.allowedSiteIds = [SITE_A];
      const res = await send('POST', { name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetGroups: [GROUP_ID] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CEILING_DENIED });
      expectNothingTouched();
    });

    it('refuses a site-restricted update of an existing config that covers other sites', async () => {
      authState.allowedSiteIds = [SITE_A];
      selectMock.mockReturnValueOnce(chainMock([
        { id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID, OTHER_DEVICE_ID], targetGroups: [] },
      ]));
      const res = await send('PATCH', { targetDevices: [DEVICE_ID] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CEILING_DENIED });
      expectNothingTouched();
    });

    it('refuses a site-restricted update that re-points the config at a device group', async () => {
      authState.allowedSiteIds = [SITE_A];
      const res = await send('PATCH', { targetGroups: [GROUP_ID] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CEILING_DENIED });
      expectNothingTouched();
    });

    it('refuses a site-restricted update that only retunes RPO/RTO', async () => {
      authState.allowedSiteIds = [SITE_A];
      const res = await send('PATCH', { rpoTargetMinutes: 1440 });
      expect(res.status).toBe(403);
      expectNothingTouched();
    });

    it('refuses a site-restricted delete', async () => {
      authState.allowedSiteIds = [SITE_A];
      selectMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID }]));
      const res = await send('DELETE');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: CEILING_DENIED });
      expectNothingTouched();
    });

    it.each(['POST', 'PATCH', 'DELETE'] as const)('refuses an empty site ceiling (%s)', async (method) => {
      authState.allowedSiteIds = [];
      const res = await send(method, method === 'DELETE' ? undefined : { name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetDevices: [DEVICE_ID] });
      expect(res.status).toBe(403);
      expectNothingTouched();
    });

    it.each(['POST', 'PATCH', 'DELETE'] as const)('refuses an exact-device ceiling (%s)', async (method) => {
      authState.allowedDeviceIds = [DEVICE_ID];
      const res = await send(method, method === 'DELETE' ? undefined : { name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetDevices: [DEVICE_ID] });
      expect(res.status).toBe(403);
      expectNothingTouched();
    });

    it('lets an unrestricted caller update a config that covers several sites', async () => {
      selectMock.mockReturnValueOnce(chainMock([
        { id: CONFIG_ID, orgId: ORG_ID, targetDevices: [DEVICE_ID, OTHER_DEVICE_ID], targetGroups: [] },
      ]));
      updateMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID }]));
      const res = await send('PATCH', { targetDevices: [DEVICE_ID], targetGroups: [GROUP_ID] });
      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
    });

    it('lets an unrestricted caller delete a config', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID }]));
      const res = await send('DELETE');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(deleteMock).toHaveBeenCalledTimes(2);
    });

    it('does not treat a partner-scope caller as site-restricted', async () => {
      authState = { ...authState, scope: 'partner', partnerId: 'pppppppp', allowedSiteIds: [SITE_A] };
      insertMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID, orgId: ORG_ID, name: 'SLA' }]));
      const res = await app.request(`/backup/sla/configs?orgId=${ORG_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, targetDevices: [DEVICE_ID] }),
      });
      expect(res.status).toBe(201);
    });
  });

  describe('empty scope validation (#12335)', () => {
    const post = (body: Record<string, unknown>) => app.request('/backup/sla/configs', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ name: 'SLA', rpoTargetMinutes: 60, rtoTargetMinutes: 120, ...body }),
    });
    const patch = (body: Record<string, unknown>) => app.request(`/backup/sla/configs/${CONFIG_ID}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });
    const existingRow = (devs: string[], groups: string[]) =>
      selectMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID, orgId: ORG_ID, targetDevices: devs, targetGroups: groups }]));

    it.each([
      ['both arrays empty', { targetDevices: [], targetGroups: [] }],
      ['neither key sent', {}],
      ['only an empty devices array', { targetDevices: [] }],
    ])('rejects create with an empty scope: %s', async (_label, scope) => {
      const res = await post(scope);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/at least one device or device group/i);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('accepts create with only a group target', async () => {
      insertMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID, orgId: ORG_ID, name: 'SLA' }]));
      const res = await post({ targetGroups: [GROUP_ID] });
      expect(res.status).toBe(201);
    });

    it('rejects an update that would leave the config with no target', async () => {
      existingRow([DEVICE_ID], []);
      const res = await patch({ targetDevices: [] });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(/at least one device or device group/i);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('allows clearing devices when a group target remains (merged with the stored scope)', async () => {
      existingRow([DEVICE_ID], [GROUP_ID]);
      updateMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID }]));
      const res = await patch({ targetDevices: [] });
      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
    });

    it('lets a legacy empty-scope row be renamed or deactivated (rows are not mutated or locked)', async () => {
      existingRow([], []);
      updateMock.mockReturnValueOnce(chainMock([{ id: CONFIG_ID }]));
      const res = await patch({ isActive: false });
      expect(res.status).toBe(200);
    });
  });
});

function makeSlaEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    orgId: ORG_ID,
    slaConfigId: CONFIG_ID,
    deviceId: DEVICE_ID,
    eventType: 'rpo_breach',
    details: {},
    detectedAt: new Date('2026-03-29T00:00:00.000Z'),
    resolvedAt: null,
    ...overrides,
  };
}

/** A stored SLA config row as the dashboard reads it; defaults to a device-targeted one. */
function cfg(id: string, devs: string[] = [DEVICE_ID], groups: string[] = [], lastEvaluatedAt: Date | null = new Date('2026-12-08T00:00:00Z')) {
  return { id, targetDevices: devs, targetGroups: groups, lastEvaluatedAt };
}
