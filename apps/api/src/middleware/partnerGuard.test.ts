import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/jwt', () => ({
  verifyToken: vi.fn(),
}));

/** The lane store each system context of the guard was opened under (#8840). */
const contextStores: Array<PoolLaneStore | undefined> = [];
const limitMock = vi.fn();
const updateReturningMock = vi.fn().mockResolvedValue([{ id: 'p-1' }]);
const updateWhereMock = vi.fn(() => ({ returning: updateReturningMock }));
const updateSetMock = vi.fn((_values: Record<string, unknown>) => ({ where: updateWhereMock }));
const updateMock = vi.fn((_table: unknown) => ({ set: updateSetMock }));
vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: limitMock,
        }),
      }),
    }),
    update: (table: unknown) => updateMock(table),
  },
  // Passthrough — production wraps the partner lookup so that RLS doesn't
  // shadow the row under `breeze_app` (the guard fires before authMiddleware
  // sets a request-scoped context). The test exercises the same call shape.
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => {
    contextStores.push(getPoolLaneStore());
    return fn();
  },
}));

vi.mock('../db/schema', () => ({
  partners: {
    id: { name: 'id' },
    status: { name: 'status' },
    trustState: { name: 'trust_state' },
    settings: { name: 'settings' },
    emailVerifiedAt: { name: 'email_verified_at' },
    paymentMethodAttachedAt: { name: 'payment_method_attached_at' },
    deletedAt: { name: 'deleted_at' },
  },
}));

import { Hono } from 'hono';
import { isPartnerGuardExemptPath, partnerGuard, partnerGuardWithExemptions } from './partnerGuard';
import { verifyToken } from '../services/jwt';
import { getPoolLaneStore, type PoolLaneStore } from '../db/poolLane';

function makeApp() {
  const app = new Hono();
  app.use('*', partnerGuard);
  app.get('/protected', (c) => c.json({ ok: true, trustState: c.get('trustState') }));
  return app;
}

describe('partnerGuard — fail closed (SR-005)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes through when there is no Authorization header', async () => {
    const res = await makeApp().request('/protected');
    expect(res.status).toBe(200);
  });

  it('passes through when the token cannot be verified (non-first-party / OAuth token)', async () => {
    vi.mocked(verifyToken).mockRejectedValueOnce(new Error('not a breeze jwt'));
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer oauth-token' },
    });
    expect(res.status).toBe(200);
  });

  it('passes through when the verified token carries no partnerId', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: null } as never);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer org-token' },
    });
    expect(res.status).toBe(200);
  });

  it('returns 503 when the partner DB lookup throws (was failing open)', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockRejectedValueOnce(new Error('connection terminated'));
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_LOOKUP_UNAVAILABLE');
  });

  it('returns 403 when the verified token references a partner that does not exist (was failing open)', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-missing' } as never);
    limitMock.mockResolvedValueOnce([]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_NOT_FOUND');
  });

  it('returns 403 when the partner exists but is not active', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{ status: 'suspended', settings: {} }]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_INACTIVE');
  });

  it('passes through when the partner exists and is active', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{ status: 'active', trustState: 'probation', settings: {} }]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, trustState: 'probation' });
  });
});

// Issue #718 — activation reconciliation for the verify-then-pay ordering.
// A partner that verified email first and then had payment attached (but was
// never flipped to active by breeze-billing) must self-heal to active on the
// next authenticated request rather than being stranded on the billing page.
describe('partnerGuard — activation reconciliation (#718)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateWhereMock.mockReturnValue({ returning: updateReturningMock });
    updateReturningMock.mockResolvedValue([{ id: 'p-1' }]);
  });

  it('reconciles a stranded pending partner (email verified + payment attached) to active and lets the request through', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([
      {
        status: 'pending',
        settings: {},
        emailVerifiedAt: new Date('2026-06-13T00:00:00Z'),
        paymentMethodAttachedAt: new Date('2026-06-13T00:05:00Z'),
        deletedAt: null,
      },
    ]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(200);
    // The activation UPDATE must have been issued.
    expect(updateMock).toHaveBeenCalledOnce();
    const setArg = updateSetMock.mock.calls[0]![0]! as Record<string, unknown>;
    expect(setArg.status).toBe('active');
  });

  it('does NOT reconcile a pending partner with email verified but NO payment attached', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([
      {
        status: 'pending',
        settings: { statusMessage: 'Finish payment' },
        emailVerifiedAt: new Date('2026-06-13T00:00:00Z'),
        paymentMethodAttachedAt: null,
        deletedAt: null,
      },
    ]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string; message?: string };
    expect(body.code).toBe('PARTNER_INACTIVE');
    expect(body.message).toBe('Finish payment');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does NOT reconcile a pending partner with payment attached but email NOT verified (gate holds)', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([
      {
        status: 'pending',
        settings: {},
        emailVerifiedAt: null,
        paymentMethodAttachedAt: new Date('2026-06-13T00:05:00Z'),
        deletedAt: null,
      },
    ]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('never reconciles a suspended partner even with both preconditions met', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([
      {
        status: 'suspended',
        settings: {},
        emailVerifiedAt: new Date('2026-06-13T00:00:00Z'),
        paymentMethodAttachedAt: new Date('2026-06-13T00:05:00Z'),
        deletedAt: null,
      },
    ]);
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('fails closed (403 PARTNER_INACTIVE) when the activation write throws', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([
      {
        status: 'pending',
        settings: {},
        emailVerifiedAt: new Date('2026-06-13T00:00:00Z'),
        paymentMethodAttachedAt: new Date('2026-06-13T00:05:00Z'),
        deletedAt: null,
      },
    ]);
    updateWhereMock.mockRejectedValueOnce(new Error('write failed'));
    const res = await makeApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_INACTIVE');
  });
});

// Regression: the production wrapper in `index.ts` previously did
// `await partnerGuard(c, next);` without returning, which silently discarded
// any Response the guard produced — Hono then threw "Context is not
// finalized" and the request collapsed to 500. This suite exercises the same
// wrapper shape used in `index.ts` to ensure that pattern can't sneak back in.
describe('partnerGuard — wrapper shape (regression for #781 wrapper-discards-Response)', () => {
  function makeWrapperApp() {
    const app = new Hono();
    // Mirrors `api.use('*', async (c, next) => { ...exempt paths...; return partnerGuard(c, next); })`
    // from `apps/api/src/index.ts`. The `return` is the bit under test.
    app.use('*', (c, next) => partnerGuard(c, next));
    app.get('/protected', (c) => c.json({ ok: true }));
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('propagates 403 PARTNER_NOT_FOUND through the wrapper instead of collapsing to 500', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-missing' } as never);
    limitMock.mockResolvedValueOnce([]);
    const res = await makeWrapperApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_NOT_FOUND');
  });

  it('propagates 503 PARTNER_LOOKUP_UNAVAILABLE through the wrapper', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockRejectedValueOnce(new Error('db down'));
    const res = await makeWrapperApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(503);
  });

  it('propagates 403 PARTNER_INACTIVE through the wrapper', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{ status: 'suspended', settings: {} }]);
    const res = await makeWrapperApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('PARTNER_INACTIVE');
  });

  it('lets through valid active-partner traffic and returns 200 from the downstream handler', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{ status: 'active', settings: {} }]);
    const res = await makeWrapperApp().request('/protected', {
      headers: { Authorization: 'Bearer partner-token' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: boolean };
    expect(body.ok).toBe(true);
  });
});

describe('partnerGuard — pool lane (#8840)', () => {
  const lanes = () => contextStores.map((store) => store && { lane: store.lane, unauthenticated: store.unauthenticated });
  let downstream: PoolLaneStore | undefined;
  const request = () => {
    const app = new Hono();
    app.use('*', partnerGuard);
    app.get('/protected', (c) => {
      downstream = getPoolLaneStore();
      return c.json({ ok: true });
    });
    return app.request('/protected', { headers: { Authorization: 'Bearer some-token' } });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    contextStores.length = 0;
    downstream = undefined;
  });

  it('looks the partner up on the interactive lane once the token is verified, and lends that lane to nobody downstream', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{ status: 'active', settings: {} }]);
    expect((await request()).status).toBe(200);
    expect(lanes()).toEqual([{ lane: 'interactive', unauthenticated: false }]);
    expect(downstream).toBeUndefined();
  });

  it('runs the activation reconciliation on the interactive lane too', async () => {
    vi.mocked(verifyToken).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValueOnce([{
      status: 'pending', settings: {}, emailVerifiedAt: new Date(), paymentMethodAttachedAt: new Date(), deletedAt: null,
    }]);
    updateReturningMock.mockResolvedValueOnce([{ id: 'p-1' }]);
    expect((await request()).status).toBe(200);
    expect(lanes()).toEqual([
      { lane: 'interactive', unauthenticated: false },
      { lane: 'interactive', unauthenticated: false },
    ]);
  });

  it('an unverified token (forged, or an agent token) opens no context and is on no lane', async () => {
    const seen: Array<PoolLaneStore | undefined> = [];
    vi.mocked(verifyToken).mockImplementationOnce(async () => {
      seen.push(getPoolLaneStore());
      return null;
    });
    expect((await request()).status).toBe(200);
    expect(seen).toEqual([undefined]);
    expect(contextStores).toEqual([]);
    expect(downstream).toBeUndefined();
  });
});

describe('isPartnerGuardExemptPath — exempt list (table-driven)', () => {
  const cases: Array<[string, boolean]> = [
    // signature-authenticated webhooks (Xero W05 quorum finding 10; QuickBooks #7296) — exact match only
    ['/api/v1/webhooks/xero', true],
    ['/api/v1/webhooks/quickbooks', true],
    ['/api/v1/webhooks/xero/', false],
    ['/api/v1/webhooks/quickbooks/', false],
    ['/api/v1/webhooks/quickbooks/extra', false],
    ['/api/v1/webhooks/quickbooksx', false],
    ['/api/v1/webhooks', false],          // the CRUD webhook router stays guarded
    ['/api/v1/webhooks/stripe', false],   // unchanged
    ['/api/v1/webhooks/tickets', false],  // unchanged
    // EDR push webhook (W03 PR-B): exact /webhooks/edr/<uuid> only
    ['/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e', true],
    ['/api/v1/webhooks/edr/7D2B1C4E-0A3F-4B5C-9D6E-1F2A3B4C5D6E', true],
    ['/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/', false],
    ['/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/extra', false],
    ['/api/v1/webhooks/edr/not-a-uuid', false],
    ['/api/v1/webhooks/edr/------------------------------------', false],
    ['/api/v1/webhooks/edr', false],
    // Portal SCIM (W9 #11386, plan D9): authenticated by the router's SCIM token only
    ['/api/v1/scim/portal/v2/Users', true],
    ['/api/v1/scim/portal/v2/Users/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e', true],
    ['/api/v1/scim/portal/v2', true],
    ['/api/v1/scim/portal/v2/', true],
    ['/api/v1/scim/portal/v2x', false],
    ['/api/v1/scim/portal/v2x/Users', false],
    ['/api/v1/scim/portal', false],
    ['/api/v1/scim', false],
    ['/api/v1/scim/', false],
    ['/api/v1/scim/other/v2/Users', false],
    ['/api/v1/scimother', false],
    ['/api/v1/scimx', false],
    ['/api/v1/webhooks/edr/', false],
    ['/api/v1/edr/connections', false],
    // flow webhook ingress (W05): exact /webhooks/flows/<uuid> only
    ['/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e', true],
    ['/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/extra', false],
    ['/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/', false],
    ['/api/v1/webhooks/flows/not-a-uuid', false],
    ['/api/v1/webhooks/flows', false],
    ['/api/v1/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e/webhook-secret', false],
    // pre-existing exemptions, unchanged
    ['/api/v1/auth/login', true],
    ['/api/v1/config', true],
    ['/api/v1/users/me', true],
    ['/api/v1/partner/me', true],
    ['/api/v1/agents/abc', true],
    ['/api/v1/internal/synthetic/x', true],
    // feed publisher export (#14138): exact path only
    ['/api/v1/internal/patch-advisories/export', true],
    ['/api/v1/internal/patch-advisories/export/x', false],
    ['/api/v1/internal/patch-advisories', false],
    // public trust pages (spec trust-center §13): GETs must never trigger staff account activation
    ['/api/v1/trust/card/nw/acme', true],
    ['/api/v1/trust/card/nw', true],
    ['/api/v1/trust/public/nw/acme', true],
    ['/api/v1/trust/public/preview/tok', true],
    ['/api/v1/trust/public/nw/acme/documents/x', true],
    ['/api/v1/trust/attestation/jwks.json', true],
    ['/api/v1/trust/attestation/nw/acme', true],
    ['/api/v1/trust/attestation/nw', true],
    ['/api/v1/trust/attestationx/nw', false],
    ['/api/v1/trust', false],
    ['/api/v1/trust/cardx', false],
    ['/api/v1/partner/trust/x', false],
    // ordinary guarded paths
    ['/api/v1/devices', false],
    ['/api/v1/accounting/quickbooks', false],
  ];
  it.each(cases)('%s -> %s', (path, expected) => {
    expect(isPartnerGuardExemptPath(path)).toBe(expected);
  });

  it('a bearer token on the QuickBooks webhook path never reaches the partners read or verifyToken (mounted middleware)', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    // The exact middleware index.ts mounts globally.
    app.use('*', partnerGuardWithExemptions);
    app.post('/api/v1/webhooks/quickbooks', (c) => c.json({ ok: true }));
    app.post('/api/v1/devices', (c) => c.json({ ok: true }));
    const headers = { Authorization: 'Bearer valid-breeze-token' };

    vi.mocked(verifyToken).mockResolvedValue({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValue([{ status: 'active', settings: {} }]);

    const qbo = await app.request('/api/v1/webhooks/quickbooks', { method: 'POST', headers });
    expect(qbo.status).toBe(200);
    expect(verifyToken).not.toHaveBeenCalled();
    expect(limitMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();

    // Control: a guarded path with the same token DOES hit the guard.
    const other = await app.request('/api/v1/devices', { method: 'POST', headers });
    expect(other.status).toBe(200);
    expect(verifyToken).toHaveBeenCalledTimes(1);
    expect(limitMock).toHaveBeenCalledTimes(1);
  });

  it('a bearer-shaped Authorization on the EDR push webhook never reaches verifyToken or the partners read', async () => {
    vi.clearAllMocks();
    const app = new Hono();
    app.use('*', partnerGuardWithExemptions);
    app.post('/api/v1/webhooks/edr/:id', (c) => c.json({ ok: true }));
    vi.mocked(verifyToken).mockResolvedValue({ partnerId: 'p-1' } as never);
    limitMock.mockResolvedValue([{ status: 'active', settings: {} }]);
    const res = await app.request('/api/v1/webhooks/edr/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e', {
      method: 'POST', headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig' },
    });
    expect(res.status).toBe(200);
    expect(verifyToken).not.toHaveBeenCalled();
    expect(limitMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });
});
it.each([
 ['/api/v1/autopay/public/token',true],['/api/v1/autopay/public/token/stop',true],
 ['/api/v1/autopay/public/token/setup-session',true],['/api/v1/autopay/public/setup-return',true],
 ['/api/v1/autopay/public/token/admin',false],['/api/v1/autopay/public/token/stop/extra',false],
 ['/api/v1/autopay/publicity',false],['/api/v1/autopay/requests',false],
] as const)('autopay guard exempts only exact public routes: %s', (path,allowed)=>{
 expect(isPartnerGuardExemptPath(path)).toBe(allowed);
});
