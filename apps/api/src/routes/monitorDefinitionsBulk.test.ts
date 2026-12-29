import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MONITOR_BULK_MAX } from '@breeze/shared';

/**
 * POST /monitor-definitions/bulk (#7947 W7a). The gates are the row routes'
 * (PATCH and DELETE /monitor-definitions/:id), answered once per request; each
 * monitor then goes through the row routes' service calls in its own
 * transaction, and a service refusal becomes that monitor's skip code.
 *
 * The monitor service is mocked (its ownership and validation logic is covered
 * by monitorService.test.ts, its RLS by the integration suite); runBulkItems is
 * real, over a passthrough DB context.
 */

const { gate, setEnabledMock, deleteMock, getMock, auditMock, dbContext } = vi.hoisted(() => ({
  gate: { permitted: true, mfa: true, auth: {} as Record<string, unknown>, permissionRuns: 0, mfaRuns: 0 },
  // Each item's transaction; a test makes it fail after the callback resolved (a commit failure).
  dbContext: { failCommitFor: null as ((call: number) => boolean) | null, calls: 0 },
  setEnabledMock: vi.fn(),
  deleteMock: vi.fn(),
  getMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock('../middleware/auth', () => ({
  requireScope: vi.fn(() => async (c: any, next: any) => {
    c.set('auth', gate.auth);
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    gate.permissionRuns += 1;
    return gate.permitted && resource === 'alerts' && action === 'write'
      ? next()
      : c.json({ error: 'Permission denied' }, 403);
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    gate.mfaRuns += 1;
    return gate.mfa ? next() : c.json({ error: 'MFA required' }, 403);
  }),
  dbAccessContextFromAuth: vi.fn(() => ({ scope: 'organization' })),
}));

vi.mock('../db', () => ({
  withDbAccessContext: async (_ctx: unknown, fn: () => unknown) => {
    const call = ++dbContext.calls;
    const value = await fn();
    if (dbContext.failCommitFor?.(call)) throw new Error('could not serialize access');
    return value;
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAuditAsync: auditMock }));

const { MonitorNotFoundError, MonitorOwnershipError, MonitorValidationError, MonitorHasDependentsError } = vi.hoisted(() => ({
  MonitorNotFoundError: class MonitorNotFoundError extends Error {},
  MonitorOwnershipError: class MonitorOwnershipError extends Error {},
  MonitorValidationError: class MonitorValidationError extends Error {},
  MonitorHasDependentsError: class MonitorHasDependentsError extends Error {},
}));

vi.mock('../services/monitors/monitorService', () => ({
  MonitorNotFoundError,
  MonitorOwnershipError,
  MonitorValidationError,
  MonitorHasDependentsError,
  setMonitorDefinitionEnabled: setEnabledMock,
  deleteMonitorDefinition: deleteMock,
  getMonitorDefinition: getMock,
}));

import { registerMonitorDefinitionBulkRoutes, type MonitorBulkResult } from './monitorDefinitionsBulk';
import { requirePermission } from '../middleware/auth';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { ConfigPolicyCodeAuthoringError } from '../services/configPolicyCodeAuthoring';

const ORG = '11111111-1111-4111-8111-111111111111';
const M1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const M2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const M3 = 'aaaaaaaa-0000-4000-8000-000000000003';

function monitor(id: string, over: Record<string, unknown> = {}) {
  return { id, orgId: ORG, partnerId: null, name: `monitor ${id.slice(-1)}`, enabled: true, ...over };
}

function app(): Hono {
  const instance = new Hono();
  registerMonitorDefinitionBulkRoutes(instance);
  return instance;
}

function post(body: unknown) {
  return app().request('/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function okBody(res: Response): Promise<MonitorBulkResult> {
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as MonitorBulkResult;
}

beforeEach(() => {
  vi.clearAllMocks();
  gate.permitted = true;
  gate.mfa = true;
  gate.permissionRuns = 0;
  gate.mfaRuns = 0;
  dbContext.failCommitFor = null;
  dbContext.calls = 0;
  gate.auth = { scope: 'organization', orgId: ORG, user: { id: 'user-1' } };
  setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => ({
    monitor: monitor(id, { enabled }),
    changed: true,
  }));
  getMock.mockImplementation(async (id: string) => monitor(id));
  deleteMock.mockResolvedValue(undefined);
});

describe('request-level gates, in the row routes\' order, answered once', () => {
  it('without alerts.write: 403 before MFA, the ceiling or the body are looked at', async () => {
    gate.permitted = false;
    gate.mfa = false;
    gate.auth = { scope: 'organization', orgId: ORG, allowedSiteIds: ['site-1'] };

    const res = await post({ action: 'disable', ids: 'not-an-array' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Permission denied' });
    expect(setEnabledMock).not.toHaveBeenCalled();
  });

  it('without an MFA session: 403 before the ceiling and the body', async () => {
    gate.mfa = false;
    gate.auth = { scope: 'organization', orgId: ORG, allowedSiteIds: ['site-1'] };

    const res = await post({ action: 'disable', ids: 'not-an-array' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required' });
  });

  it('a site-restricted caller: the site-ceiling 403 before the body, nothing written', async () => {
    gate.auth = { scope: 'organization', orgId: ORG, allowedSiteIds: ['site-1'] };

    const res = await post({ action: 'disable', ids: 'not-an-array' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });

    const valid = await post({ action: 'delete', ids: [M1] });
    expect(valid.status).toBe(403);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(setEnabledMock).not.toHaveBeenCalled();
  });

  it('an exact-device-limited caller is refused at the same gate', async () => {
    gate.auth = { scope: 'organization', orgId: ORG, allowedDeviceIds: ['device-1'] };

    const res = await post({ action: 'enable', ids: [M1] });
    expect(res.status).toBe(403);
    expect(setEnabledMock).not.toHaveBeenCalled();
  });

  it('the permission and MFA gates run once for a batch of three, each monitor once', async () => {
    const body = await okBody(await post({ action: 'disable', ids: [M1, M2, M3] }));
    expect(body.total).toBe(3);
    expect(vi.mocked(requirePermission).mock.calls).toEqual([['alerts', 'write']]);
    expect(gate.permissionRuns).toBe(1);
    expect(gate.mfaRuns).toBe(1);
    expect(setEnabledMock).toHaveBeenCalledTimes(3);
  });

  it('a body that fails the schema is 400 and nothing is written', async () => {
    for (const bad of [
      undefined,
      {},
      { action: 'archive', ids: [M1] },
      { action: 'enable', ids: [] },
      { action: 'enable', ids: ['not-a-uuid'] },
      { action: 'enable', ids: [M1], extra: true },
    ]) {
      const res = await post(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(setEnabledMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it(`more than ${MONITOR_BULK_MAX} ids is 400; exactly ${MONITOR_BULK_MAX} is accepted`, async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect((await post({ action: 'enable', ids: ids(MONITOR_BULK_MAX + 1) })).status).toBe(400);
    expect(setEnabledMock).not.toHaveBeenCalled();

    const body = await okBody(await post({ action: 'enable', ids: ids(MONITOR_BULK_MAX) }));
    expect(body.total).toBe(MONITOR_BULK_MAX);
  });
});

describe('enable and disable', () => {
  it('a monitor already in the state is unchanged, a changed one succeeded', async () => {
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => ({
      monitor: monitor(id, { enabled }),
      changed: id !== M2,
    }));

    const body = await okBody(await post({ action: 'enable', ids: [M1, M2] }));
    expect(body).toMatchObject({
      total: 2,
      succeeded: 1,
      unchanged: 1,
      skipped: 0,
      failed: 0,
      results: [{ id: M1, outcome: 'succeeded' }, { id: M2, outcome: 'unchanged' }],
    });
    expect(setEnabledMock).toHaveBeenCalledWith(M1, true, gate.auth);
    expect(setEnabledMock).toHaveBeenCalledWith(M2, true, gate.auth);
  });

  it('disable asks for enabled false', async () => {
    await okBody(await post({ action: 'disable', ids: [M1] }));
    expect(setEnabledMock).toHaveBeenCalledWith(M1, false, gate.auth);
  });

  it('each service refusal is that monitor\'s skip code; the others still run', async () => {
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => {
      if (id === M1) throw new MonitorOwnershipError('Managing partner-wide state requires full partner org access');
      if (id === M2) throw new MonitorNotFoundError(id);
      if (id === M3) throw new MonitorValidationError('recurrenceThreshold and recurrenceWindowHours must be set together');
      return { monitor: monitor(id, { enabled }), changed: true };
    });
    const M4 = 'aaaaaaaa-0000-4000-8000-000000000004';

    const body = await okBody(await post({ action: 'disable', ids: [M1, M2, M3, M4] }));
    expect(body).toMatchObject({
      total: 4,
      succeeded: 1,
      unchanged: 0,
      skipped: 3,
      failed: 0,
      skippedReasons: { OWNERSHIP_FORBIDDEN: 1, NOT_FOUND: 1, VALIDATION_FAILED: 1 },
      results: [
        { id: M1, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
        { id: M2, outcome: 'skipped', code: 'NOT_FOUND' },
        { id: M3, outcome: 'skipped', code: 'VALIDATION_FAILED' },
        { id: M4, outcome: 'succeeded' },
      ],
    });
  });

  it('an unexpected error is failed with no code, never success, and the next monitor still runs', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => {
      if (id === M1) throw new Error('connection reset');
      return { monitor: monitor(id, { enabled }), changed: true };
    });

    const body = await okBody(await post({ action: 'enable', ids: [M1, M2] }));
    expect(body).toMatchObject({
      succeeded: 1,
      failed: 1,
      results: [{ id: M1, outcome: 'failed' }, { id: M2, outcome: 'succeeded' }],
    });
    expect(body.results[0]).not.toHaveProperty('code');
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![1]).toMatchObject({ resourceId: M2 });
    spy.mockRestore();
  });

  it('a monitor whose transaction fails to commit is failed and not audited; the next one is', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const action of ['enable', 'delete'] as const) {
      auditMock.mockClear();
      dbContext.calls = 0;
      dbContext.failCommitFor = (call) => call === 1;
      setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => ({ monitor: monitor(id, { enabled }), changed: true }));

      const body = await okBody(await post({ action, ids: [M1, M2] }));
      expect(body.results, action).toEqual([{ id: M1, outcome: 'failed' }, { id: M2, outcome: 'succeeded' }]);
      expect(auditMock, action).toHaveBeenCalledTimes(1);
      expect(auditMock.mock.calls[0]![1], action).toMatchObject({ resourceId: M2 });
    }
    spy.mockRestore();
  });

  it('#14729: each monitor\'s audit is written, and awaited, before the next monitor starts', async () => {
    const order: string[] = [];
    auditMock.mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
      order.push(`audit:${event.resourceId}`);
      // A slow insert: the next monitor must still wait for it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`audited:${event.resourceId}`);
    });
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => {
      order.push(`write:${id}`);
      if (id === M2) throw new Error('connection reset');
      return { monitor: monitor(id, { enabled }), changed: true };
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const body = await okBody(await post({ action: 'disable', ids: [M1, M2] }));
    expect(body.results).toEqual([{ id: M1, outcome: 'succeeded' }, { id: M2, outcome: 'failed' }]);
    expect(order).toEqual([`write:${M1}`, `audit:${M1}`, `audited:${M1}`, `write:${M2}`]);
    spy.mockRestore();
  });

  it('#14729: an audit write that throws is logged and the monitor stays succeeded; the next one still runs and is audited', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    auditMock.mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
      if (event.resourceId === M1) throw new Error('audit insert failed');
    });

    const body = await okBody(await post({ action: 'disable', ids: [M1, M2] }));
    expect(body).toMatchObject({ succeeded: 2, failed: 0 });
    expect(body.results).toEqual([{ id: M1, outcome: 'succeeded' }, { id: M2, outcome: 'succeeded' }]);
    expect(auditMock.mock.calls.map((call) => (call[1] as { resourceId: string }).resourceId)).toEqual([M1, M2]);
    expect(spy).toHaveBeenCalledWith('[runBulkItems] onItemCommitted failed:', expect.objectContaining({ batchId: body.batchId, item: M1 }));
    spy.mockRestore();
  });

  it('one monitor written in two letter cases is one monitor, answered in lower case', async () => {
    const body = await okBody(await post({ action: 'enable', ids: [M1, M1.toUpperCase()] }));
    expect(body.total).toBe(1);
    expect(body.results).toEqual([{ id: M1, outcome: 'succeeded' }]);
    expect(setEnabledMock).toHaveBeenCalledTimes(1);
  });

  it('a duplicated id is one monitor', async () => {
    const body = await okBody(await post({ action: 'enable', ids: [M1, M1, M2] }));
    expect(body.total).toBe(2);
    expect(setEnabledMock).toHaveBeenCalledTimes(2);
  });

  it('one monitor.update audit per changed monitor, all with the response batchId; none for unchanged or skipped', async () => {
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => {
      if (id === M3) throw new MonitorOwnershipError('denied');
      return { monitor: monitor(id, { enabled, orgId: id === M2 ? null : ORG, partnerId: id === M2 ? 'p-1' : null }), changed: true };
    });
    const unchangedId = 'aaaaaaaa-0000-4000-8000-000000000009';
    const inner = setEnabledMock.getMockImplementation()!;
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => (
      id === unchangedId ? { monitor: monitor(id, { enabled }), changed: false } : inner(id, enabled)
    ));

    const body = await okBody(await post({ action: 'disable', ids: [M1, M2, M3, unchangedId] }));
    expect(body.batchId).toEqual(expect.any(String));
    expect(auditMock).toHaveBeenCalledTimes(2);
    expect(auditMock.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        action: 'monitor.update',
        resourceType: 'monitor_definition',
        resourceId: M1,
        orgId: ORG,
        details: { batchId: body.batchId, enabled: false },
      }),
      expect.objectContaining({
        action: 'monitor.update',
        resourceId: M2,
        orgId: undefined,
        details: { batchId: body.batchId, enabled: false },
      }),
    ]);
  });
});

describe('delete', () => {
  it('deletes each monitor through the row route\'s service call and audits it with the batchId', async () => {
    const body = await okBody(await post({ action: 'delete', ids: [M1, M2] }));
    expect(body).toMatchObject({ total: 2, succeeded: 2, skipped: 0, failed: 0 });
    expect(deleteMock).toHaveBeenCalledWith(M1, gate.auth);
    expect(deleteMock).toHaveBeenCalledWith(M2, gate.auth);
    expect(auditMock.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({ action: 'monitor.delete', resourceId: M1, resourceName: 'monitor 1', orgId: ORG, details: { batchId: body.batchId } }),
      expect.objectContaining({ action: 'monitor.delete', resourceId: M2, resourceName: 'monitor 2', orgId: ORG, details: { batchId: body.batchId } }),
    ]);
  });

  it('a monitor with dependents is skipped MONITOR_HAS_DEPENDENTS, not audited, and the next one is deleted', async () => {
    deleteMock.mockImplementation(async (id: string) => {
      if (id === M1) throw new MonitorHasDependentsError(id);
    });

    const body = await okBody(await post({ action: 'delete', ids: [M1, M2] }));
    expect(body).toMatchObject({
      succeeded: 1,
      skipped: 1,
      skippedReasons: { MONITOR_HAS_DEPENDENTS: 1 },
      results: [{ id: M1, outcome: 'skipped', code: 'MONITOR_HAS_DEPENDENTS' }, { id: M2, outcome: 'succeeded' }],
    });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![1]).toMatchObject({ resourceId: M2 });
  });

  it('turning on a monitor whose responses the caller may not run is a skip, not a failure', async () => {
    setEnabledMock.mockImplementation(async (id: string, enabled: boolean) => {
      if (id === M1) throw new ConfigPolicyCodeAuthoringError('SCRIPTS_EXECUTE_REQUIRED');
      return { monitor: monitor(id, { enabled }), changed: true };
    });

    const body = await okBody(await post({ action: 'enable', ids: [M1, M2] }));
    expect(body).toMatchObject({
      succeeded: 1, skipped: 1, failed: 0,
      results: [{ id: M1, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' }, { id: M2, outcome: 'succeeded' }],
    });
  });

  it('an id the caller cannot read (missing or out of scope) is NOT_FOUND, and an ownership refusal is OWNERSHIP_FORBIDDEN', async () => {
    getMock.mockImplementation(async (id: string) => (id === M1 ? null : monitor(id)));
    deleteMock.mockImplementation(async (id: string) => {
      if (id === M1) throw new MonitorNotFoundError(id);
      if (id === M2) throw new MonitorOwnershipError('denied');
    });

    const body = await okBody(await post({ action: 'delete', ids: [M1, M2] }));
    expect(body).toMatchObject({
      skipped: 2,
      skippedReasons: { NOT_FOUND: 1, OWNERSHIP_FORBIDDEN: 1 },
      results: [
        { id: M1, outcome: 'skipped', code: 'NOT_FOUND' },
        { id: M2, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
      ],
    });
    expect(auditMock).not.toHaveBeenCalled();
  });
});
