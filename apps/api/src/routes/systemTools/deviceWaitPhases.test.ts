/**
 * The process and file tools hold no database transaction while the device
 * works. Drives the REAL `systemToolsRoutes` router with a model of the request
 * transactions; only the device row, the permission lookup, the dispatch and
 * the audit sink are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  open: [] as unknown[],
  /** [what, the context it ran in] */
  events: [] as Array<[string, unknown]>,
  dispatch: vi.fn(),
  plainDispatch: vi.fn(),
  permissions: vi.fn(),
  deviceRows: [] as unknown[],
}));

const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';

vi.mock('../../db', () => {
  const held = () => h.open.at(-1);
  return {
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => {
        h.events.push(['read device', held()]);
        return h.deviceRows;
      } }) }) }),
    },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    // Joins a context that is already open, as the real one does.
    withDbAccessContext: async (context: unknown, fn: () => Promise<unknown>) => {
      if (held()) return fn();
      h.open.push(context);
      try { return await fn(); } finally { h.open.pop(); }
    },
    withSystemDbAccessContext: async () => { throw new Error('no system context for a request of a user'); },
  };
});

vi.mock('../../middleware/auth', async (importOriginal) => {
  const { withDbAccessContext } = await import('../../db');
  const callerContext = (auth: { orgId: string }) => ({ scope: 'organization', orgId: auth.orgId });
  const pass = () => async (_c: unknown, next: () => Promise<void>) => next();
  return {
    ...(await importOriginal<typeof import('../../middleware/auth')>()),
    authMiddleware: async (c: any, next: () => Promise<void>) => {
      c.set('auth', {
        user: { id: USER_ID, email: 'tech@example.com' },
        scope: 'organization', orgId: ORG_ID, partnerId: null, accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
      });
      await next();
    },
    requireScope: pass,
    requireMfa: pass,
    requirePermission: () => async (c: any, next: () => Promise<void>) => { c.set('permissions', h.permissions()); await next(); },
    dbAccessContextFromAuth: callerContext,
    withAuthDbAccessContext: (auth: { orgId: string }, fn: () => Promise<unknown>) => withDbAccessContext(callerContext(auth) as never, fn),
  };
});

vi.mock('../../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: async () => {
    h.events.push(['read policy', h.open.at(-1)]);
    return { allowed: true };
  },
}));

vi.mock('../../services/commandQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandQueue')>()),
  executeCommand: h.plainDispatch,
  executeCommandWithCallerPrecheck: (deviceId: string, type: string, payload: unknown, context: unknown, options: unknown) => {
    h.events.push(['dispatch', h.open.at(-1)]);
    return h.dispatch({ deviceId, type, context, options });
  },
}));

const audit = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../services/auditService', () => ({ createAuditLog: audit.create, createAuditLogAsync: vi.fn() }));
vi.mock('../../services/sensitiveReadAudit', () => ({ auditSensitiveRead: vi.fn() }));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureException: vi.fn(),
}));

import { systemToolsRoutes } from './index';

const app = new Hono().route('/system-tools', systemToolsRoutes);
const send = (method: string, path: string, body?: object) => app.request(`/system-tools/devices/${DEVICE_ID}/${path}`, {
  method,
  ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
});

const TRASH_ID = '1700000000000-abcdef';
const READS: Array<[string, string, object?]> = [
  ['GET', 'processes'], ['GET', 'processes/4'],
  ['GET', 'files?path=/tmp'], ['GET', 'files/drives'], ['GET', 'files/download?path=/tmp/a'], ['GET', 'files/trash'],
];
const WRITES: Array<[string, string, object?]> = [
  ['POST', 'processes/4/kill'],
  ['POST', 'files/upload', { path: '/tmp/a', content: 'x', encoding: 'text' }],
  ['POST', 'files/copy', { items: [{ sourcePath: '/tmp/a', destPath: '/tmp/b' }] }],
  ['POST', 'files/move', { items: [{ sourcePath: '/tmp/a', destPath: '/tmp/b' }] }],
  ['POST', 'files/mkdir', { path: '/tmp/d' }],
  ['POST', 'files/delete', { paths: ['/tmp/a'] }],
  ['POST', 'files/trash/restore', { trashIds: [TRASH_ID] }],
  ['POST', 'files/trash/purge', { purgeAll: true }],
];

beforeEach(() => {
  vi.clearAllMocks();
  h.open = [];
  h.events = [];
  h.deviceRows = [{ id: DEVICE_ID, orgId: ORG_ID, siteId: SITE_ID, hostname: 'device-1', osType: 'linux' }];
  h.permissions.mockReturnValue({ permissions: [{ resource: '*', action: '*' }] });
  h.dispatch.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ content: 'eA==', purged: 0 }) });
  audit.create.mockResolvedValue(undefined);
});

describe('system tools that wait for the device', () => {
  const caller = { scope: 'organization', orgId: ORG_ID };

  it.each([...READS, ...WRITES])('%s %s checks in the context of the caller and waits in none', async (method, path, body) => {
    const res = await send(method, path, body);
    expect(res.status, await res.clone().text()).toBe(200);
    const checks = h.events.filter(([what]) => what !== 'dispatch');
    expect(checks.map(([what]) => what)).toEqual(['read device', 'read policy', 'read device']);
    for (const [, context] of checks) expect(context).toEqual(caller);
    expect(h.events.at(-1)).toEqual(['dispatch', undefined]);
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: DEVICE_ID,
      context: caller,
      // A device that has left the organization is refused when the command is written.
      options: expect.objectContaining({ userId: USER_ID, expectedOrgId: ORG_ID }),
    }));
    expect(h.plainDispatch).not.toHaveBeenCalled();
  });

  it.each([...READS, ...WRITES])('%s %s sends nothing for a site the caller may not see', async (method, path, body) => {
    h.permissions.mockReturnValue({ permissions: [{ resource: '*', action: '*' }], allowedSiteIds: ['99999999-9999-4999-8999-999999999999'] });
    expect((await send(method, path, body)).status).toBe(403);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([...READS, ...WRITES])('%s %s sends nothing for a device the caller cannot reach', async (method, path, body) => {
    h.deviceRows = [];
    expect((await send(method, path, body)).status).toBe(404);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s %s does not call it failed when the wait ends with an error', async (method, path, body) => {
    h.dispatch.mockRejectedValue(new Error('connection lost'));
    const answer = await (await send(method, path, body)).json();
    expect(answer.unverified ?? answer.results?.[0]?.unverified).toBe(true);
  });

  it.each(WRITES)('%s %s gives the answer of the device when its audit entry cannot be stored', async (method, path, body) => {
    audit.create.mockRejectedValue(new Error('audit down'));
    expect((await send(method, path, body)).status).toBe(200);
  });

  it('keeps the other tools as they are: they join the request transaction', async () => {
    h.plainDispatch.mockResolvedValue({ status: 'completed', stdout: '{}' });
    h.open = ['request transaction'];
    expect((await send('GET', 'services')).status).toBe(200);
    expect(h.events.map(([, context]) => context)).toEqual(Array(3).fill('request transaction'));
    expect(h.plainDispatch).toHaveBeenCalledTimes(1);
  });
});
