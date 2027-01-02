import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn()
  }
}));

vi.mock('../../db/schema', () => ({
  scriptExecutions: {
    id: 'id',
    scriptId: 'scriptId',
    status: 'status',
    exitCode: 'exitCode',
    stdout: 'stdout',
    stderr: 'stderr',
    errorMessage: 'errorMessage',
    parameters: 'parameters',
    startedAt: 'startedAt',
    completedAt: 'completedAt',
    createdAt: 'createdAt',
    deviceId: 'deviceId',
    aiInitiatorKind: 'aiInitiatorKind',
    aiSessionId: 'aiSessionId',
    aiAgentRunId: 'aiAgentRunId',
    outputPurgedAt: 'outputPurgedAt'
  },
  deviceCommands: {
    id: 'deviceCommands.id',
    deviceId: 'deviceCommands.deviceId',
    type: 'deviceCommands.type',
    status: 'deviceCommands.status',
    payload: 'deviceCommands.payload',
    deliverBy: 'deviceCommands.deliverBy'
  },
  scripts: {
    id: 'id',
    name: 'name',
    isSystem: 'scripts.isSystem',
    orgId: 'scripts.orgId',
    partnerId: 'scripts.partnerId'
  }
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: 'org-123',
      partnerId: null,
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123'
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (resource === 'scripts' && action === 'read' && c.req.header('x-deny-scripts-read') === 'true') {
      return c.json({ error: 'Permission denied' }, 403);
    }
    // Production `requirePermission` ALWAYS populates `permissions`; the
    // canAccessDeviceSite helper fails closed when it is absent (T10), so the
    // mock must mirror that — set an unrestricted context by default, and add
    // a site restriction only when the test asks for one.
    c.set('permissions', {
      permissions: [{ resource, action }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-123',
      scope: 'organization',
      ...(c.req.header('x-site-restricted') === 'true'
        ? { allowedSiteIds: ['site-allowed'] }
        : {}),
    });
    return next();
  })
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getDeviceWithOrgCheck: vi.fn()
}));

import { outputExcerpt } from '@breeze/shared';
import { scriptsRoutes } from './scripts';
import { db } from '../../db';
import { getDeviceWithOrgCheck } from './helpers';

describe('device scripts routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/devices', scriptsRoutes);
  });

  it('requires scripts.read before returning script output history', async () => {
    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token', 'x-deny-scripts-read': 'true' }
    });

    expect(res.status).toBe(403);
    expect(getDeviceWithOrgCheck).not.toHaveBeenCalled();
  });

  it('returns script execution history for an accessible device', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1'
    } as never);

    const executionRows = [
      {
        id: 'exec-1',
        scriptId: 'script-1',
        scriptName: 'Collect Inventory',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        errorMessage: null,
        startedAt: new Date('2026-02-08T00:00:00.000Z'),
        completedAt: new Date('2026-02-08T00:00:03.000Z'),
        createdAt: new Date('2026-02-08T00:00:00.000Z')
      }
    ];

    const limit = vi.fn().mockResolvedValue(executionRows);
    const orderBy = vi.fn().mockReturnValue({ limit });
    const where = vi.fn().mockReturnValue({ orderBy });
    const leftJoin = vi.fn().mockReturnValue({ where });
    const from = vi.fn().mockReturnValue({ leftJoin });

    vi.mocked(db.select).mockReturnValueOnce({ from } as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: 'exec-1',
      scriptId: 'script-1',
      scriptName: 'Collect Inventory',
      status: 'completed',
      exitCode: 0
    });
    expect(body.data[0].startedAt).toBe('2026-02-08T00:00:00.000Z');
    expect(body.data[0].completedAt).toBe('2026-02-08T00:00:03.000Z');
    expect(getDeviceWithOrgCheck).toHaveBeenCalledWith('device-1', expect.any(Object));
    expect(limit).toHaveBeenCalledWith(50);
  });

  it('includes the run parameters so the web UI can offer "Run again" (#4885)', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1'
    } as never);

    const executionRows = [
      {
        id: 'exec-1',
        scriptId: 'script-1',
        scriptName: 'Collect Inventory',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        errorMessage: null,
        parameters: { target: 'C:\\Temp' },
        startedAt: new Date('2026-02-08T00:00:00.000Z'),
        completedAt: new Date('2026-02-08T00:00:03.000Z'),
        createdAt: new Date('2026-02-08T00:00:00.000Z')
      }
    ];

    const limit = vi.fn().mockResolvedValue(executionRows);
    const orderBy = vi.fn().mockReturnValue({ limit });
    const where = vi.fn().mockReturnValue({ orderBy });
    const leftJoin = vi.fn().mockReturnValue({ where });
    const from = vi.fn().mockReturnValue({ leftJoin });

    vi.mocked(db.select).mockReturnValueOnce({ from } as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].parameters).toEqual({ target: 'C:\\Temp' });

    // The real assertion: the route must actually SELECT the parameters
    // column, not merely pass through whatever the mock returns. db.select
    // is mocked here (real Drizzle needs a live DB), so the only way to prove
    // the production query changed is to inspect what it was called with.
    const selectArg = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selectArg.parameters).toBe('parameters');
  });

  it('projects the script ownership so the tab can tell a catalog script from its imported copy (#9935)', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1'
    } as never);

    const limit = vi.fn().mockResolvedValue([]);
    const orderBy = vi.fn().mockReturnValue({ limit });
    const where = vi.fn().mockReturnValue({ orderBy });
    const leftJoin = vi.fn().mockReturnValue({ where });
    const from = vi.fn().mockReturnValue({ leftJoin });
    vi.mocked(db.select).mockReturnValueOnce({ from } as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(200);

    const selectArg = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selectArg.scriptIsSystem).toBe('scripts.isSystem');
    expect(selectArg.scriptOrgId).toBe('scripts.orgId');
    expect(selectArg.scriptPartnerId).toBe('scripts.partnerId');
  });

  it('projects outputPurgedAt so the tab can say the output was removed by retention (#4342 W2)', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1'
    } as never);

    const limit = vi.fn().mockResolvedValue([{ id: 'exec-1', stdout: null, stderr: null, outputPurgedAt: '2026-01-01T00:00:00.000Z' }]);
    const orderBy = vi.fn().mockReturnValue({ limit });
    const where = vi.fn().mockReturnValue({ orderBy });
    const leftJoin = vi.fn().mockReturnValue({ where });
    const from = vi.fn().mockReturnValue({ leftJoin });
    vi.mocked(db.select).mockReturnValueOnce({ from } as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(200);

    const selectArg = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(selectArg.outputPurgedAt).toBe('outputPurgedAt');
    const body = await res.json();
    expect(body.data[0].outputPurgedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('returns 404 when the device is not accessible', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce(null as never);

    const res = await app.request('/devices/device-missing/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(404);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('denies script execution history when the device is outside the caller site restriction', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1',
      siteId: 'site-denied'
    } as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token', 'x-site-restricted': 'true' }
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  // #5022 W02 — AI initiator projection. OD-9 A: the raw session/run ids are
  // deliberately not selectable here; disclosure only happens through the
  // authorized GET /devices/:id/ai-origin endpoint (Task 2).
  describe('AI initiator projection (#5022 W02)', () => {
    it('projects the AI initiator kind and an origin-presence flag', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-1',
        orgId: 'org-123',
        hostname: 'host-1'
      } as never);

      const executionRows = [
        {
          id: 'exec-1',
          scriptId: 'script-1',
          scriptName: 'Collect Inventory',
          status: 'completed',
          aiInitiatorKind: 'ai_assistant',
          hasAiOrigin: true,
          startedAt: new Date('2026-02-08T00:00:00.000Z'),
          completedAt: new Date('2026-02-08T00:00:03.000Z'),
          createdAt: new Date('2026-02-08T00:00:00.000Z')
        }
      ];

      const limit = vi.fn().mockResolvedValue(executionRows);
      const orderBy = vi.fn().mockReturnValue({ limit });
      const where = vi.fn().mockReturnValue({ orderBy });
      const leftJoin = vi.fn().mockReturnValue({ where });
      const from = vi.fn().mockReturnValue({ leftJoin });

      vi.mocked(db.select).mockReturnValueOnce({ from } as never);

      const res = await app.request('/devices/device-1/scripts', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0]).toMatchObject({ aiInitiatorKind: 'ai_assistant', hasAiOrigin: true });

      // The load-bearing assertion: the route's SELECT literal actually asks
      // for these columns — a real Postgres select() can't return a column it
      // didn't request, so a mocked row alone would only prove the test
      // rigged the output.
      const selectArg = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
      expect(selectArg.aiInitiatorKind).toBe('aiInitiatorKind');
      expect(selectArg).toHaveProperty('hasAiOrigin');
    });

    it('never REQUESTS the raw session or run id columns in the list projection', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-1',
        orgId: 'org-123',
        hostname: 'host-1'
      } as never);

      const limit = vi.fn().mockResolvedValue([
        { id: 'exec-1', scriptId: 'script-1', scriptName: 'x', status: 'completed', aiInitiatorKind: 'ai_agent', hasAiOrigin: true }
      ]);
      const orderBy = vi.fn().mockReturnValue({ limit });
      const where = vi.fn().mockReturnValue({ orderBy });
      const leftJoin = vi.fn().mockReturnValue({ where });
      const from = vi.fn().mockReturnValue({ leftJoin });
      vi.mocked(db.select).mockReturnValueOnce({ from } as never);

      const body = await (
        await app.request('/devices/device-1/scripts', { headers: { Authorization: 'Bearer token' } })
      ).json();

      const selectArg = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
      expect(selectArg).not.toHaveProperty('aiSessionId');
      expect(selectArg).not.toHaveProperty('aiAgentRunId');
      expect(JSON.stringify(body)).not.toContain('sess-');
      expect(JSON.stringify(body)).not.toContain('run-');
    });

    it('reports an unmarked row as null, never as a human attribution', async () => {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
        id: 'device-1',
        orgId: 'org-123',
        hostname: 'host-1'
      } as never);

      const limit = vi.fn().mockResolvedValue([
        { id: 'exec-1', scriptId: 'script-1', scriptName: 'x', status: 'completed', aiInitiatorKind: null, hasAiOrigin: false }
      ]);
      const orderBy = vi.fn().mockReturnValue({ limit });
      const where = vi.fn().mockReturnValue({ orderBy });
      const leftJoin = vi.fn().mockReturnValue({ where });
      const from = vi.fn().mockReturnValue({ leftJoin });
      vi.mocked(db.select).mockReturnValueOnce({ from } as never);

      const body = await (
        await app.request('/devices/device-1/scripts', { headers: { Authorization: 'Bearer token' } })
      ).json();

      expect(body.data[0].aiInitiatorKind).toBeNull();
      expect(body.data[0].hasAiOrigin).toBe(false);
    });
  });

  it('selects the queued command delivery deadline in the same query as deliverBy (#13116)', async () => {
    vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({
      id: 'device-1',
      orgId: 'org-123',
      hostname: 'host-1'
    } as never);

    const limit = vi.fn().mockResolvedValue([
      { id: 'exec-q', status: 'queued', deliverBy: '2026-12-18T00:00:00.000Z', createdAt: new Date('2026-12-11T00:00:00.000Z') }
    ]);
    const orderBy = vi.fn().mockReturnValue({ limit });
    const where = vi.fn().mockReturnValue({ orderBy });
    const leftJoin = vi.fn().mockReturnValue({ where });
    const from = vi.fn().mockReturnValue({ leftJoin });
    const select = vi.fn().mockReturnValue({ from });
    vi.mocked(db.select).mockImplementationOnce(select as never);

    const res = await app.request('/devices/device-1/scripts', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].deliverBy).toBe('2026-12-18T00:00:00.000Z');
    // One query for the whole page, not one per row: the projection carries it.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]![0]).toHaveProperty('deliverBy');
  });

  describe('?output=excerpt', () => {
    const runs = [
      { id: 'json', stdout: `a\n{"k":"${'x'.repeat(9000)}"}`, stderr: '', errorMessage: null },
      { id: 'blanks', stdout: `a\nlast${'\n'.repeat(9000)}`, stderr: '', errorMessage: null },
      { id: 'crlf', stdout: 'a\r\nlast\r\n\r\n', stderr: '', errorMessage: null },
      { id: 'stderr', stdout: null, stderr: 'e1\ne2\n', errorMessage: null },
      { id: 'message', stdout: '', stderr: 'e1', errorMessage: ' boom ' },
      { id: 'empty', stdout: '', stderr: '', errorMessage: null },
      { id: 'purged', stdout: null, stderr: null, errorMessage: null, outputPurgedAt: '2026-01-01T00:00:00.000Z' }
    ];

    async function list(query: string) {
      vi.mocked(getDeviceWithOrgCheck).mockResolvedValueOnce({ id: 'device-1', orgId: 'org-123' } as never);
      const limit = vi.fn().mockResolvedValue(runs);
      const orderBy = vi.fn().mockReturnValue({ limit });
      const where = vi.fn().mockReturnValue({ orderBy });
      const leftJoin = vi.fn().mockReturnValue({ where });
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ leftJoin }) } as never);
      const res = await app.request(`/devices/device-1/scripts${query}`, { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      return res.json();
    }

    it('sends the excerpt of each run in place of its stdout and stderr', async () => {
      const { data } = await list('?output=excerpt');
      expect(data).toEqual(runs.map(({ stdout, stderr, ...run }) => ({
        ...run,
        excerpt: outputExcerpt({ stdout, stderr, errorMessage: run.errorMessage })
      })));
      expect(data.map((run: { excerpt: string }) => run.excerpt)).toEqual([
        `{"k":"${'x'.repeat(133)}…`, 'last', 'last', 'e2', 'boom', '', ''
      ]);
    });

    it.each(['', '?output=full'])('leaves the response as it was for "%s"', async (query) => {
      expect(await list(query)).toEqual({ data: runs });
    });
  });
});
