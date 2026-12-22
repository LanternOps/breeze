import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { authRef, permsRef, getScopedTicketOr404Mock, confirmTicketDeviceMock } = vi.hoisted(() => ({
  authRef: { current: null as Record<string, unknown> | null },
  permsRef: { current: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }> },
  getScopedTicketOr404Mock: vi.fn(),
  confirmTicketDeviceMock: vi.fn(),
}));

// The real requireInteractiveSession; scope and permission gates mirror the
// real middleware contract closely enough to prove ordering.
vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<typeof import('../../middleware/auth')>('../../middleware/auth');
  return {
    requireInteractiveSession: actual.requireInteractiveSession,
    requireScope: () => async (c: any, next: any) => {
      if (!c.get('auth')) return c.json({ error: 'Not authenticated' }, 401);
      await next();
    },
    requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
      const ok = permsRef.current.some((p) => (p.resource === '*' || p.resource === resource) && (p.action === '*' || p.action === action));
      if (!ok) return c.json({ error: 'Permission denied' }, 403);
      await next();
    },
  };
});

vi.mock('./tickets', async () => {
  const actual = await vi.importActual<typeof import('./tickets')>('./tickets');
  return { ...actual, getScopedTicketOr404: getScopedTicketOr404Mock };
});

vi.mock('../../services/ticketDeviceConfirm', () => ({ confirmTicketDevice: confirmTicketDeviceMock }));
vi.mock('../../services/aiTicketProposal', () => ({ getLatestTicketProposal: vi.fn() }));

import { ticketDeviceLinkRoutes } from './deviceLink';
import { TicketServiceError } from '../../services/ticketService';
import { TicketMergedError } from '../../services/ticketMerge/errors';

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
    if (authRef.current) c.set('auth', authRef.current as never);
    await next();
  });
  a.route('/tickets', ticketDeviceLinkRoutes);
  return a;
}

const post = (body: unknown) => app().request(`/tickets/${TICKET_ID}/device/confirm`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /tickets/:id/device/confirm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permsRef.current = [{ resource: '*', action: '*' }];
    authRef.current = session('user_session');
    getScopedTicketOr404Mock.mockResolvedValue({ id: TICKET_ID, orgId: 'org-1', deviceId: DEVICE_ID });
    confirmTicketDeviceMock.mockResolvedValue({ id: TICKET_ID, deviceId: DEVICE_ID, deviceLinkConfirmedBy: 'u-1', deviceLinkConfirmedAt: new Date() });
  });

  it('an interactive session gets 200 and confirms the device it saw', async () => {
    const res = await post({ deviceId: DEVICE_ID });
    expect(res.status).toBe(200);
    expect(confirmTicketDeviceMock).toHaveBeenCalledWith(TICKET_ID, { deviceId: DEVICE_ID }, expect.objectContaining({ kind: 'user', userId: 'u-1' }));
  });

  it.each(['api_key', 'mcp_oauth'] as const)('a %s principal gets 403 before any lookup', async (kind) => {
    authRef.current = session(kind);
    const res = await post({ deviceId: DEVICE_ID });
    expect(res.status).toBe(403);
    expect(getScopedTicketOr404Mock).not.toHaveBeenCalled();
    expect(confirmTicketDeviceMock).not.toHaveBeenCalled();
  });

  it('a caller without tickets:write gets 403', async () => {
    permsRef.current = [{ resource: 'tickets', action: 'read' }];
    const res = await post({ deviceId: DEVICE_ID });
    expect(res.status).toBe(403);
    expect(confirmTicketDeviceMock).not.toHaveBeenCalled();
  });

  it('a ticket outside the caller scope is 404', async () => {
    getScopedTicketOr404Mock.mockResolvedValueOnce(null);
    const res = await post({ deviceId: DEVICE_ID });
    expect(res.status).toBe(404);
    expect(confirmTicketDeviceMock).not.toHaveBeenCalled();
  });

  it('TICKET_DEVICE_CHANGED maps to 409, and a tombstone to 409 TICKET_MERGED', async () => {
    confirmTicketDeviceMock.mockRejectedValueOnce(new TicketServiceError('The ticket device changed', 409, 'TICKET_DEVICE_CHANGED'));
    const changed = await post({ deviceId: DEVICE_ID });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ code: 'TICKET_DEVICE_CHANGED' });

    confirmTicketDeviceMock.mockRejectedValueOnce(new TicketMergedError(TICKET_ID, '00000000-0000-4000-8000-000000000999'));
    const merged = await post({ deviceId: DEVICE_ID });
    expect(merged.status).toBe(409);
    expect(await merged.json()).toMatchObject({ code: 'TICKET_MERGED' });
  });

  it('a body with extra keys or no device id is 400', async () => {
    expect((await post({ deviceId: DEVICE_ID, deviceLinkSource: 'technician' })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect(confirmTicketDeviceMock).not.toHaveBeenCalled();
  });
});
