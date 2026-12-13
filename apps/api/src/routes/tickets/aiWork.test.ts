import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  authRef: { current: null as Record<string, unknown> | null },
  permsRef: { current: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }> },
  getScopedTicketOr404: vi.fn(),
  confirmTicketDevice: vi.fn(),
  launchTicketWorkRun: vi.fn(),
  verifyDeviceAccess: vi.fn(),
  listTicketWorkRuns: vi.fn(),
  loadTicketWorkRunForTicket: vi.fn(),
  order: [] as string[],
  contexts: [] as string[],
}));

// The real requireInteractiveSession; scope and permission gates mirror the
// real middleware contract closely enough to prove ordering.
vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<typeof import('../../middleware/auth')>('../../middleware/auth');
  return {
    requireInteractiveSession: actual.requireInteractiveSession,
    dbAccessContextFromAuth: () => ({ scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'] }),
    requireScope: () => async (c: any, next: any) => {
      if (!c.get('auth')) return c.json({ error: 'Not authenticated' }, 401);
      await next();
    },
    requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
      const ok = h.permsRef.current.some((p) => (p.resource === '*' || p.resource === resource) && (p.action === '*' || p.action === action));
      if (!ok) return c.json({ error: 'Permission denied' }, 403);
      await next();
    },
  };
});

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => { h.contexts.push('outside'); return fn(); }),
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => { h.contexts.push('access'); return fn(); }),
}));
vi.mock('./tickets', async () => {
  const actual = await vi.importActual<typeof import('./tickets')>('./tickets');
  return { ...actual, getScopedTicketOr404: h.getScopedTicketOr404 };
});
vi.mock('../../services/ticketDeviceConfirm', () => ({ confirmTicketDevice: h.confirmTicketDevice }));
vi.mock('../../services/aiAgents/ticketWorkLauncher', () => ({ launchTicketWorkRun: h.launchTicketWorkRun }));
vi.mock('../../services/aiTools', () => ({ verifyDeviceAccess: h.verifyDeviceAccess }));
vi.mock('../../services/aiAgents/ticketWorkReads', () => ({
  listTicketWorkRuns: h.listTicketWorkRuns,
  loadTicketWorkRunForTicket: h.loadTicketWorkRunForTicket,
}));

import { ticketAiWorkRoutes } from './aiWork';
import { TicketServiceError } from '../../services/ticketService';

const TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556666';
const DEVICE_ID = '9a8b7c6d-1111-4222-8333-444455556666';

function session(kind: 'user_session' | 'api_key' | 'mcp_oauth') {
  return {
    scope: 'partner',
    principal: { kind },
    user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
    partnerId: 'p-1',
    orgId: null,
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  };
}

function app() {
  const a = new Hono();
  a.use('*', async (c, next) => {
    if (h.authRef.current) c.set('auth', h.authRef.current as never);
    await next();
  });
  a.route('/tickets', ticketAiWorkRoutes);
  return a;
}

const post = (body: unknown) => app().request(`/tickets/${TICKET_ID}/ai-work`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /tickets/:id/ai-work (#4176 W04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.order = [];
    h.contexts = [];
    h.permsRef.current = [{ resource: '*', action: '*' }];
    h.authRef.current = session('user_session');
    h.getScopedTicketOr404.mockResolvedValue({ id: TICKET_ID, orgId: 'org-1', deviceId: DEVICE_ID });
    h.confirmTicketDevice.mockImplementation(async () => { h.order.push('confirm'); return {}; });
    h.launchTicketWorkRun.mockImplementation(async () => { h.order.push('launch'); return { launched: true, runId: 'run-1' }; });
    h.verifyDeviceAccess.mockImplementation(async (deviceId: string) => { h.order.push('verify'); return { device: { id: deviceId } }; });
  });

  it('confirms the device link in its own context, then launches as the technician: 202', async () => {
    const res = await post({ goal: '  Spooler stops  ' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ data: { runId: 'run-1' } });
    expect(h.order).toEqual(['verify', 'confirm', 'launch']);
    expect(h.confirmTicketDevice).toHaveBeenCalledWith(TICKET_ID, { deviceId: DEVICE_ID }, expect.objectContaining({ kind: 'user', userId: 'u-1' }));
    expect(h.contexts.slice(0, 2)).toEqual(['outside', 'access']);
    expect(h.launchTicketWorkRun).toHaveBeenCalledWith({
      orgId: 'org-1', ticketId: TICKET_ID, trigger: { kind: 'technician', userId: 'u-1', goal: 'Spooler stops' },
    });
  });

  it('with no device it skips the confirm and the launcher refuses no_device: 409', async () => {
    h.getScopedTicketOr404.mockResolvedValue({ id: TICKET_ID, orgId: 'org-1', deviceId: null });
    h.launchTicketWorkRun.mockResolvedValue({ launched: false, reason: 'no_device' });
    const res = await post({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TICKET_WORK_REFUSED', reason: 'no_device' });
    expect(h.confirmTicketDevice).not.toHaveBeenCalled();
    expect(h.verifyDeviceAccess).not.toHaveBeenCalled();
  });

  it('maps a refusal to 409 TICKET_WORK_REFUSED with the reason', async () => {
    h.launchTicketWorkRun.mockResolvedValue({ launched: false, reason: 'ticket_work_ceiling' });
    const res = await post({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TICKET_WORK_REFUSED', reason: 'ticket_work_ceiling' });
  });

  it('a device changed under the confirm is 409 TICKET_DEVICE_CHANGED, and nothing launches', async () => {
    h.confirmTicketDevice.mockRejectedValue(new TicketServiceError('The ticket device changed', 409, 'TICKET_DEVICE_CHANGED'));
    const res = await post({});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TICKET_DEVICE_CHANGED' });
    expect(h.launchTicketWorkRun).not.toHaveBeenCalled();
  });

  it('rejects an isPublic or recipient field (.strict), and a goal outside 5..500', async () => {
    expect((await post({ goal: 'Spooler stops', to: 'a@b.example' })).status).toBe(400);
    expect((await post({ isPublic: true })).status).toBe(400);
    expect((await post({ goal: 'abc' })).status).toBe(400);
    expect(h.launchTicketWorkRun).not.toHaveBeenCalled();
  });

  it('404 for a ticket the caller cannot see', async () => {
    h.getScopedTicketOr404.mockResolvedValue(null);
    expect((await post({})).status).toBe(404);
    expect(h.confirmTicketDevice).not.toHaveBeenCalled();
  });

  it.each(['api_key', 'mcp_oauth'] as const)('refuses a %s principal before any lookup', async (kind) => {
    h.authRef.current = session(kind);
    expect((await post({})).status).toBe(403);
    expect(h.getScopedTicketOr404).not.toHaveBeenCalled();
  });

  it('refuses without tickets:write', async () => {
    h.permsRef.current = [{ resource: 'tickets', action: 'read' }];
    expect((await post({})).status).toBe(403);
  });

  // The run reads the linked device and writes its findings onto the ticket,
  // so the press needs the caller's own device read, not just ticket write.
  it('refuses tickets:write without devices:read: 403, no confirm and no run', async () => {
    h.permsRef.current = [{ resource: 'tickets', action: 'write' }];
    expect((await post({})).status).toBe(403);
    expect(h.confirmTicketDevice).not.toHaveBeenCalled();
    expect(h.launchTicketWorkRun).not.toHaveBeenCalled();
  });

  it('refuses a device outside the caller\'s device scope (e.g. its site): 403, no confirm and no run', async () => {
    h.permsRef.current = [{ resource: 'tickets', action: 'write' }, { resource: 'devices', action: 'read' }];
    h.verifyDeviceAccess.mockResolvedValue({ error: 'Device not found or access denied' });
    const res = await post({});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
    expect(h.verifyDeviceAccess).toHaveBeenCalledWith(DEVICE_ID, h.authRef.current);
    expect(h.confirmTicketDevice).not.toHaveBeenCalled();
    expect(h.launchTicketWorkRun).not.toHaveBeenCalled();
  });

  it('with tickets:write and devices:read on an in-scope device it checks the device, then confirms and launches: 202', async () => {
    h.permsRef.current = [{ resource: 'tickets', action: 'write' }, { resource: 'devices', action: 'read' }];
    const res = await post({});
    expect(res.status).toBe(202);
    expect(h.verifyDeviceAccess).toHaveBeenCalledWith(DEVICE_ID, h.authRef.current);
    expect(h.order).toEqual(['verify', 'confirm', 'launch']);
  });
});

describe('GET /tickets/:id/ai-work and /ai-work/runs/:runId (#4176 W05)', () => {
  const RUN_ID = '7b6a5c4d-1111-4222-8333-444455556666';
  const FOREIGN_RUN = '7b6a5c4d-9999-4222-8333-444455556666';
  const get = (path: string) => app().request(path);

  beforeEach(() => {
    vi.clearAllMocks();
    h.permsRef.current = [{ resource: 'tickets', action: 'read' }];
    h.authRef.current = session('user_session');
    h.getScopedTicketOr404.mockResolvedValue({ id: TICKET_ID, orgId: 'org-1', deviceId: DEVICE_ID });
    h.listTicketWorkRuns.mockResolvedValue([{ id: RUN_ID, status: 'completed' }]);
    h.loadTicketWorkRunForTicket.mockResolvedValue({ id: RUN_ID, status: 'awaiting_approval', intents: [{ id: 'i-1', approvalRequestId: 'ar-1' }] });
  });

  it('lists the ticket\'s runs for a tickets:read caller (no ai_agents:read needed)', async () => {
    const res = await get(`/tickets/${TICKET_ID}/ai-work`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ id: RUN_ID, status: 'completed' }] });
    expect(h.listTicketWorkRuns).toHaveBeenCalledWith({
      orgId: 'org-1', ticketId: TICKET_ID, caller: { allowedSiteIds: undefined, allowedDeviceIds: undefined },
    });
  });

  // Strix r4813639379: the ticket's CURRENT device is not the device a run
  // worked on, so both reads (the list and the run card's poll) take the
  // caller's site and exact-device axes to apply to each run's own device.
  it('passes the caller\'s site and device axes to the list and the polled run read', async () => {
    h.authRef.current = { ...session('user_session'), scope: 'organization', orgId: 'org-1', allowedSiteIds: ['site-2'], allowedDeviceIds: ['dev-2'] };
    expect((await get(`/tickets/${TICKET_ID}/ai-work`)).status).toBe(200);
    expect(h.listTicketWorkRuns).toHaveBeenCalledWith(expect.objectContaining({
      caller: { allowedSiteIds: ['site-2'], allowedDeviceIds: ['dev-2'] },
    }));
    expect((await get(`/tickets/${TICKET_ID}/ai-work/runs/${RUN_ID}`)).status).toBe(200);
    expect(h.loadTicketWorkRunForTicket).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID, caller: { allowedSiteIds: ['site-2'], allowedDeviceIds: ['dev-2'] },
    }));
  });

  it('an API key may read too (reads need no interactive session)', async () => {
    h.authRef.current = session('api_key');
    expect((await get(`/tickets/${TICKET_ID}/ai-work`)).status).toBe(200);
  });

  it('without tickets:read: 403, nothing read', async () => {
    h.permsRef.current = [{ resource: 'devices', action: 'read' }];
    expect((await get(`/tickets/${TICKET_ID}/ai-work`)).status).toBe(403);
    expect((await get(`/tickets/${TICKET_ID}/ai-work/runs/${RUN_ID}`)).status).toBe(403);
    expect(h.listTicketWorkRuns).not.toHaveBeenCalled();
    expect(h.loadTicketWorkRunForTicket).not.toHaveBeenCalled();
  });

  it('a ticket the caller cannot see: 404, nothing read', async () => {
    h.getScopedTicketOr404.mockResolvedValue(null);
    expect((await get(`/tickets/${TICKET_ID}/ai-work`)).status).toBe(404);
    expect((await get(`/tickets/${TICKET_ID}/ai-work/runs/${RUN_ID}`)).status).toBe(404);
    expect(h.listTicketWorkRuns).not.toHaveBeenCalled();
    expect(h.loadTicketWorkRunForTicket).not.toHaveBeenCalled();
  });

  it('returns the run with the caller\'s own approval row, pinned to the ticket and its org', async () => {
    const res = await get(`/tickets/${TICKET_ID}/ai-work/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { id: RUN_ID, status: 'awaiting_approval', intents: [{ id: 'i-1', approvalRequestId: 'ar-1' }] } });
    expect(h.loadTicketWorkRunForTicket).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org-1', ticketId: TICKET_ID, runId: RUN_ID, userId: 'u-1',
    }));
  });

  it('404s a run of another ticket or another org with no fields', async () => {
    h.loadTicketWorkRunForTicket.mockResolvedValue(null);
    const res = await get(`/tickets/${TICKET_ID}/ai-work/runs/${FOREIGN_RUN}`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['code', 'error']);
    expect(h.loadTicketWorkRunForTicket).toHaveBeenCalledWith(expect.objectContaining({ runId: FOREIGN_RUN, ticketId: TICKET_ID, orgId: 'org-1' }));
  });

  it('rejects a malformed run id before any read', async () => {
    expect((await get(`/tickets/${TICKET_ID}/ai-work/runs/not-a-uuid`)).status).toBe(400);
    expect(h.loadTicketWorkRunForTicket).not.toHaveBeenCalled();
  });
});
