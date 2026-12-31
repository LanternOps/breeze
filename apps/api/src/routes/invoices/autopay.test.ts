import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({ scope: 'partner', exclude: vi.fn(), select: vi.fn(), collect: vi.fn() }));
vi.mock('../../middleware/auth', () => {
  const pass = () => async (_c: any, next: any) => next();
  return {
    authMiddleware: async (c: any, next: any) => { c.set('auth', { scope: h.scope, user: { id: 'u-1' } }); return next(); },
    requireScope: (...scopes: string[]) => async (c: any, next: any) =>
      scopes.includes(c.get('auth').scope) ? next() : c.json({ error: 'Insufficient permissions' }, 403),
    requirePermission: pass, requireMfa: pass, requireInteractiveSession: pass,
    withAuthDbAccessContext: (_auth: unknown, fn: () => unknown) => fn(),
  };
});
vi.mock('../../db', () => ({ db: { transaction: (fn: (tx: unknown) => unknown) => fn({}), select: h.select } }));
vi.mock('../../services/autopay/autopayGate', () => ({ requireAutopayEnabled: () => async (_c: any, next: any) => next() }));
vi.mock('../../services/autopay/billingGate', () => ({ assertAutopayBillingEnabledForPartner: vi.fn() }));
vi.mock('../../services/autopay/invoiceControls', () => ({ setInvoiceAutopayExcluded: h.exclude }));
vi.mock('../../services/autopay/collectionEngine', () => ({ attemptCollection: h.collect }));
vi.mock('../../services/invoiceService', () => ({ requireInvoiceAccess: vi.fn() }));
vi.mock('../billingStepUp', () => ({ requireBillingStepUp: vi.fn() }));
vi.mock('./invoices', () => ({
  invoiceActorFrom: () => ({ userId: 'u-1' }),
  handleServiceError: (c: any, err: any) => c.json({ code: err.code }, err.status),
}));
import { invoiceAutopayRoutes } from './autopay';

const app = new Hono().route('/invoices', invoiceAutopayRoutes);
const id = '11111111-1111-4111-8111-111111111111';
const send = (method: string, path: string, body?: unknown) => app.request(`/invoices/${id}${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});

describe('invoice autopay routes are for partner and system scope, as the other invoice routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.exclude.mockResolvedValue({ status: 'ok' });
    // No such invoice: the request got past the scope check and stops at the first read.
    h.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
  });

  it('PATCH /:id/autopay', async () => {
    h.scope = 'organization';
    expect((await send('PATCH', '/autopay', { excluded: true })).status).toBe(403);
    expect(h.exclude).not.toHaveBeenCalled();
    for (const scope of ['partner', 'system']) {
      h.scope = scope;
      expect((await send('PATCH', '/autopay', { excluded: true })).status).toBe(200);
    }
  });

  it('POST /:id/autopay/charge-now', async () => {
    h.scope = 'organization';
    expect((await send('POST', '/autopay/charge-now')).status).toBe(403);
    expect(h.select).not.toHaveBeenCalled();
    for (const scope of ['partner', 'system']) {
      h.scope = scope;
      expect((await send('POST', '/autopay/charge-now')).status).toBe(404);
    }
    expect(h.collect).not.toHaveBeenCalled();
  });
});
