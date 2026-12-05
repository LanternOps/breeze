/**
 * PATCH /topology/interfaces/:id/role sets the WAN role used by asset circuits. It belongs to the
 * hidden `asset_circuits` feature (feature maturity registry): 404 unless previewed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  setInterfaceWanRole: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) })),
  },
}));

vi.mock('../../middleware/auth', () => ({
  requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock('../../services/circuits', async () => {
  const { z } = await import('zod');
  class CircuitError extends Error {
    constructor(message: string, readonly code: string, readonly status: number) {
      super(message);
    }
  }
  return {
    CircuitError,
    interfaceRoleBodySchema: z.object({ role: z.enum(['wan']).nullable() }),
    setInterfaceWanRole: mocks.setInterfaceWanRole,
  };
});

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/topology/access', () => ({
  requireTopologySiteAccess: vi.fn(),
  TopologyError: class TopologyError extends Error {},
}));
vi.mock('../sitePermissionScope', () => ({ resolveCallerPermissions: vi.fn(async () => undefined) }));

import { topologyInterfaceRoleRoutes } from './interfaceRole';

const IFACE = '22222222-2222-4222-8222-222222222222';

function app() {
  return new Hono().route('/topology', topologyInterfaceRoleRoutes);
}

function patchRole() {
  return app().request(`/topology/interfaces/${IFACE}/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'wan' }),
  });
}

beforeEach(() => {
  mocks.limit.mockReset().mockResolvedValue([]);
  mocks.setInterfaceWanRole.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PATCH /topology/interfaces/:id/role (asset_circuits)', () => {
  it('answers 404 Not found while asset_circuits is hidden and never reads the interface', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const res = await patchRole();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.setInterfaceWanRole).not.toHaveBeenCalled();
  });

  it('reaches the handler when asset_circuits is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const res = await patchRole();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Interface not found', code: 'INTERFACE_NOT_FOUND' });
    expect(mocks.limit).toHaveBeenCalledTimes(1);
  });
});
