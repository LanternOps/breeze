import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const { requirePermissionMock } = vi.hoisted(() => ({
  requirePermissionMock: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    c.set('permissions', {
      permissions: [{ resource, action }],
      allowedSiteIds: c.req.header('x-site-restricted') === 'true' ? ['site-allowed'] : undefined,
    });
    return next();
  }),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
  },
  agentLogs: {
    id: 'agentLogs.id',
    deviceId: 'agentLogs.deviceId',
    timestamp: 'agentLogs.timestamp',
    createdAt: 'agentLogs.createdAt',
    level: 'agentLogs.level',
    component: 'agentLogs.component',
    message: 'agentLogs.message',
    fields: 'agentLogs.fields',
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1' },
      scope: 'organization',
      orgId: 'org-1',
      accessibleOrgIds: ['org-1'],
      canAccessOrg: (orgId: string) => orgId === 'org-1',
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: requirePermissionMock,
}));

import { db } from '../../db';
import { watchdogLogsRoutes } from './watchdogLogs';

const registeredPermissionCalls = [...requirePermissionMock.mock.calls];

describe('watchdog log routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/devices', watchdogLogsRoutes);
  });

  it('requires explicit device read permission', () => {
    expect(registeredPermissionCalls).toContainEqual(['devices', 'read']);
  });

  it('redacts legacy raw secrets before returning watchdog logs', async () => {
    const orderBy = vi.fn().mockReturnValue({
      limit: vi.fn().mockReturnValue({
        offset: vi.fn().mockResolvedValue([{
          id: 'log-1',
          deviceId: '11111111-2222-4333-8444-555555555555',
          component: 'watchdog.service',
          message: 'restart failed token=raw-token',
          fields: { apiKey: 'raw-key', nested: { password: 'raw-password' } },
          timestamp: new Date('2099-05-01T00:00:00.000Z'),
          createdAt: new Date('2026-05-01T00:00:00.000Z'),
        }]),
      }),
    });
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '11111111-2222-4333-8444-555555555555', orgId: 'org-1', siteId: 'site-allowed' }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy,
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ total: 1 }]),
        }),
      } as any);

    const res = await app.request('/devices/11111111-2222-4333-8444-555555555555/watchdog-logs', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.logs[0].message).toBe('restart failed token=[REDACTED]');
    expect(body.logs[0].fields).toEqual({
      apiKey: '[REDACTED]',
      nested: { password: '[REDACTED]' },
    });
    // Receipt time dominates; event time only breaks ties inside one receipt
    // instant (a 100-row ingest batch shares created_at), and the random uuid
    // is last. Assert the sequence, not just membership.
    const orderingDump = JSON.stringify(orderBy.mock.calls);
    expect(orderingDump).toContain('agentLogs.createdAt');
    expect(orderingDump.indexOf('agentLogs.timestamp'))
      .toBeGreaterThan(orderingDump.indexOf('agentLogs.createdAt'));
    expect(orderingDump.indexOf('agentLogs.id'))
      .toBeGreaterThan(orderingDump.indexOf('agentLogs.timestamp'));
  });

  it('asks for the component `watchdog` as well as for the parts under it', async () => {
    const where = vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) }) }),
    });
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '11111111-2222-4333-8444-555555555555', orgId: 'org-1', siteId: 'site-allowed' }]),
          }),
        }),
      } as any)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as any)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ total: 0 }]) }) } as any);

    const res = await app.request('/devices/11111111-2222-4333-8444-555555555555/watchdog-logs', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const { sql: text, params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(text).toMatch(/\(\$\d+ ilike \$\d+ or \$\d+ ilike \$\d+\)/);
    expect(params).toEqual(expect.arrayContaining(['11111111-2222-4333-8444-555555555555', 'watchdog', 'watchdog.%']));
  });

  it('denies watchdog logs when site scope excludes the device', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: '11111111-2222-4333-8444-555555555555', orgId: 'org-1', siteId: 'site-denied' }]),
        }),
      }),
    } as any);

    const res = await app.request('/devices/11111111-2222-4333-8444-555555555555/watchdog-logs', {
      headers: { Authorization: 'Bearer token', 'x-site-restricted': 'true' },
    });

    expect(res.status).toBe(403);
  });
});
