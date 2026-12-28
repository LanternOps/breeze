import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const selectQueue: unknown[][] = [];
  const selectCalls: Array<{ joins: string[]; where?: unknown }> = [];
  function chain(result: unknown[], call: { joins: string[]; where?: unknown }) {
    const c: Record<string, unknown> = {
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej)
    };
    for (const m of ['from', 'limit', 'orderBy']) c[m] = () => c;
    c.where = (w: unknown) => { call.where = w; return c; };
    c.innerJoin = () => { call.joins.push('inner'); return c; };
    c.leftJoin = () => { call.joins.push('left'); return c; };
    return c;
  }
  return {
    selectQueue,
    selectCalls,
    chain,
    enable: vi.fn(),
    disable: vi.fn(),
    writeRouteAudit: vi.fn(),
    captureException: vi.fn()
  };
});

vi.mock('../../services/sentry', () => ({ captureException: h.captureException }));

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  // The real list ships empty; these tests need one previewable key.
  const previewable = Object.freeze(['asset_circuits'] as const);
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: previewable,
    isPartnerPreviewable: (v: unknown) => actual.isHiddenFeatureKey(v) && (previewable as readonly string[]).includes(v)
  };
});

vi.mock('../../services/partnerFeaturePreviews', () => ({
  enablePartnerFeaturePreview: h.enable,
  disablePartnerFeaturePreview: h.disable
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: h.writeRouteAudit }));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => {
      if (h.selectQueue.length === 0) throw new Error('unexpected db.select');
      const call = { joins: [] as string[] };
      h.selectCalls.push(call);
      return h.chain(h.selectQueue.shift()!, call);
    })
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn())
}));

vi.mock('../../middleware/auth', () => ({
  requireMfa: vi.fn(() => async (c: any, next: () => Promise<void>) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'Not authenticated' }, 401);
    if (auth.token?.mfa === false) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    await next();
  })
}));

import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { HIDDEN_FEATURE_KEYS } from '@breeze/shared';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { previewFeaturesAdminRoutes } from './previewFeatures';

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const PARTNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REASON = 'lab tenant trial, ticket 4411';
const T0 = new Date('2026-12-08T10:00:00.000Z');

const auth = {
  user: { id: ADMIN_ID, email: 'admin@breeze.test', isPlatformAdmin: true },
  partnerId: PARTNER_A,
  scope: 'partner',
  token: { mfa: true }
};

function buildApp(authToInject: Record<string, unknown> = auth) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', authToInject as never);
    await next();
  });
  app.route('/admin', previewFeaturesAdminRoutes);
  return app;
}

const render = (fragment: unknown) => new PgDialect().sqlToQuery(fragment as never).sql;

const url = (partnerId = PARTNER_B, key = 'asset_circuits') => `/admin/partners/${partnerId}/preview-features/${key}`;
const json = (method: string, body: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

const grantRow = (featureKey: string, extra: Record<string, unknown> = {}) => ({
  featureKey, reason: REASON, enabledAt: T0, enabledBy: ADMIN_ID, userName: 'A. Admin', userEmail: 'admin@breeze.test', ...extra
});
const grant = (key: string, extra: Record<string, unknown> = {}) => ({ key, reason: REASON, enabledBy: ADMIN_ID, enabledAt: T0, ...extra });

let savedEnv: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  h.selectQueue.length = 0;
  h.selectCalls.length = 0;
  h.enable.mockResolvedValue({ before: null });
  h.disable.mockResolvedValue({ before: null });
  savedEnv = process.env.BREEZE_PREVIEW_FEATURES;
  process.env.BREEZE_PREVIEW_FEATURES = 'session_recording';
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.BREEZE_PREVIEW_FEATURES;
  else process.env.BREEZE_PREVIEW_FEATURES = savedEnv;
});

describe('GET /admin/preview-features', () => {
  it('GET /preview-features lists every hidden key in registry order with name, previewable, serverWide and the partners that have it', async () => {
    h.selectQueue.push([
      { featureKey: 'asset_circuits', partnerId: PARTNER_A, partnerName: 'Alpha MSP' },
      { featureKey: 'asset_circuits', partnerId: PARTNER_B, partnerName: 'Bravo IT' },
      { featureKey: 'device_compare', partnerId: PARTNER_B, partnerName: 'Bravo IT' },
      { featureKey: 'retired_feature', partnerId: PARTNER_A, partnerName: 'Alpha MSP' }
    ]);
    const res = await buildApp().request('/admin/preview-features');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((r: { key: string }) => r.key)).toEqual([...HIDDEN_FEATURE_KEYS]);
    const byKey = Object.fromEntries(body.data.map((r: { key: string }) => [r.key, r]));
    expect(byKey.asset_circuits).toEqual({
      key: 'asset_circuits',
      name: 'Asset circuits',
      description: 'WAN circuits on devices and network assets, with provider and served sites.',
      partnerPreviewable: true,
      serverWide: false,
      partners: [{ id: PARTNER_A, name: 'Alpha MSP' }, { id: PARTNER_B, name: 'Bravo IT' }]
    });
    expect(byKey.device_compare).toMatchObject({ partnerPreviewable: false, serverWide: false, partners: [{ id: PARTNER_B, name: 'Bravo IT' }] });
    expect(byKey.session_recording).toMatchObject({ partnerPreviewable: false, serverWide: true, partners: [] });
    // One system-context read joined to partners.
    expect(h.selectCalls.map((call) => call.joins)).toEqual([['inner']]);
    expect(runOutsideDbContext).toHaveBeenCalled();
    expect(withSystemDbAccessContext).toHaveBeenCalled();
  });

  it('a stored grant and an env entry for a feature that became generally available (remote_multi_monitor) are left out (#15033)', async () => {
    process.env.BREEZE_PREVIEW_FEATURES = 'remote_multi_monitor,session_recording';
    h.selectQueue.push([
      { featureKey: 'remote_multi_monitor', partnerId: PARTNER_A, partnerName: 'Alpha MSP' },
      { featureKey: 'asset_circuits', partnerId: PARTNER_A, partnerName: 'Alpha MSP' }
    ]);
    const res = await buildApp().request('/admin/preview-features');
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.map((r: { key: string }) => r.key)).toEqual([...HIDDEN_FEATURE_KEYS]);
    expect(data.map((r: { key: string }) => r.key)).not.toContain('remote_multi_monitor');
    expect(data.filter((r: { serverWide: boolean }) => r.serverWide).map((r: { key: string }) => r.key)).toEqual(['session_recording']);
    expect(data.find((r: { key: string }) => r.key === 'asset_circuits').partners).toEqual([{ id: PARTNER_A, name: 'Alpha MSP' }]);
  });
});

describe('GET /admin/partners/:partnerId/preview-features', () => {
  it('GET per partner answers 404 for an unknown partner', async () => {
    h.selectQueue.push([]);
    const res = await buildApp().request(`/admin/partners/${PARTNER_B}/preview-features`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Partner not found' });
    // A deleted partner is looked up as not found.
    expect(render(h.selectCalls[0]!.where)).toContain('"partners"."deleted_at" is null');
  });

  it('GET per partner reports who, when and why for each enabled key', async () => {
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], [grantRow('asset_circuits')]);
    const res = await buildApp().request(`/admin/partners/${PARTNER_B}/preview-features`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.partner).toEqual({ id: PARTNER_B, name: 'Bravo IT' });
    expect(body.data.map((r: { key: string }) => r.key)).toEqual([...HIDDEN_FEATURE_KEYS]);
    const byKey = Object.fromEntries(body.data.map((r: { key: string }) => [r.key, r]));
    expect(byKey.asset_circuits).toEqual({
      key: 'asset_circuits',
      partnerPreviewable: true,
      serverWide: false,
      enabled: true,
      enabledAt: T0.toISOString(),
      reason: REASON,
      enabledBy: { id: ADMIN_ID, name: 'A. Admin', email: 'admin@breeze.test' }
    });
    expect(byKey.device_compare).toEqual({
      key: 'device_compare', partnerPreviewable: false, serverWide: false, enabled: false,
      enabledAt: null, reason: null, enabledBy: null
    });
    expect(byKey.session_recording).toMatchObject({ serverWide: true, enabled: false });
    // The grants read joins users for who switched it on.
    expect(h.selectCalls[1]!.joins).toEqual(['left']);
  });

  it('GET per partner leaves out a stored grant for a feature that became generally available (#15033)', async () => {
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], [grantRow('remote_multi_monitor'), grantRow('asset_circuits')]);
    const res = await buildApp().request(`/admin/partners/${PARTNER_B}/preview-features`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.map((r: { key: string }) => r.key)).toEqual([...HIDDEN_FEATURE_KEYS]);
    expect(data.filter((r: { enabled: boolean }) => r.enabled).map((r: { key: string }) => r.key)).toEqual(['asset_circuits']);
  });

  it('GET per partner answers enabledBy null when the user who switched it on was deleted', async () => {
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], [grantRow('asset_circuits', { enabledBy: null, userName: null, userEmail: null })]);
    const body = await (await buildApp().request(`/admin/partners/${PARTNER_B}/preview-features`)).json();
    expect(body.data.find((r: { key: string }) => r.key === 'asset_circuits')).toMatchObject({ enabled: true, enabledBy: null });
  });
});

describe('PUT and DELETE /admin/partners/:partnerId/preview-features/:key', () => {
  it.each(['linux_agent', 'devices', 'remote_multi_monitor', 'nope', 'toString'])(
    'PUT refuses a beta, GA or unknown key with 400 unknown_preview_feature and writes nothing (%s)',
    async (key) => {
      const res = await buildApp().request(url(PARTNER_B, key), json('PUT', { reason: REASON }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'unknown_preview_feature' });
      expect(h.enable).not.toHaveBeenCalled();
      expect(h.writeRouteAudit).not.toHaveBeenCalled();
    }
  );

  it('PUT refuses a hidden key that is not partner-previewable with 400 not_partner_previewable', async () => {
    const res = await buildApp().request(url(PARTNER_B, 'device_compare'), json('PUT', { reason: REASON }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'not_partner_previewable' });
    expect(h.enable).not.toHaveBeenCalled();
    expect(h.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('PUT and DELETE answer 403 MFA_REQUIRED without MFA', async () => {
    const app = buildApp({ ...auth, token: { mfa: false } });
    for (const method of ['PUT', 'DELETE']) {
      const res = await app.request(url(), json(method, { reason: REASON }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    }
    expect(h.enable).not.toHaveBeenCalled();
    expect(h.disable).not.toHaveBeenCalled();
  });

  it('PUT rejects a reason under 10 characters and a body with extra fields', async () => {
    for (const body of [{ reason: 'too short' }, { reason: '    padded    ' }, { reason: REASON, partnerId: PARTNER_A }, {}, { reason: 'x'.repeat(501) }]) {
      const res = await buildApp().request(url(), json('PUT', body));
      expect(res.status).toBe(400);
    }
    expect(h.enable).not.toHaveBeenCalled();
  });

  it('PUT answers 404 for an unknown or deleted partner and writes nothing', async () => {
    h.selectQueue.push([]);
    const res = await buildApp().request(url(), json('PUT', { reason: REASON }));
    expect(res.status).toBe(404);
    expect(h.enable).not.toHaveBeenCalled();
    expect(render(h.selectCalls[0]!.where)).toContain('"partners"."deleted_at" is null');
  });

  it('PUT for partner B by an administrator whose session is partner A writes and audits partner B only', async () => {
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], [grantRow('asset_circuits', { reason: 'trimmed reason here' })]);
    const res = await buildApp().request(url(PARTNER_B), json('PUT', { reason: '  trimmed reason here  ' }));
    expect(res.status).toBe(200);
    expect(h.enable).toHaveBeenCalledTimes(1);
    expect(h.enable).toHaveBeenCalledWith({ partnerId: PARTNER_B, key: 'asset_circuits', reason: 'trimmed reason here', enabledBy: ADMIN_ID });
    expect(h.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(h.writeRouteAudit.mock.calls[0]![1]).toEqual({
      orgId: null,
      partnerId: PARTNER_B,
      action: 'partner.feature_preview.enabled',
      resourceType: 'partner_feature_preview',
      resourceId: PARTNER_B,
      details: { partnerId: PARTNER_B, featureKey: 'asset_circuits', reason: 'trimmed reason here', previous: 'off' },
      result: 'success'
    });
    const body = await res.json();
    expect(body.data).toMatchObject({ key: 'asset_circuits', enabled: true, reason: 'trimmed reason here' });
  });

  it("PUT twice leaves one grant and audits previous 'off' then 'on'", async () => {
    h.enable.mockResolvedValueOnce({ before: null }).mockResolvedValueOnce({ before: grant('asset_circuits') });
    for (let i = 0; i < 2; i += 1) {
      h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], [grantRow('asset_circuits')]);
      const res = await buildApp().request(url(), json('PUT', { reason: REASON }));
      expect(res.status).toBe(200);
    }
    expect(h.writeRouteAudit.mock.calls.map((call) => (call[1] as { details: { previous: string } }).details.previous)).toEqual(['off', 'on']);
  });

  it("DELETE twice answers 200 both times and audits previous 'on' then 'off'", async () => {
    h.disable.mockResolvedValueOnce({ before: grant('asset_circuits') }).mockResolvedValueOnce({ before: null });
    for (let i = 0; i < 2; i += 1) {
      h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], []);
      const res = await buildApp().request(url(), json('DELETE', { reason: 'trial finished, switching off' }));
      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject({ key: 'asset_circuits', enabled: false, reason: null });
    }
    expect(h.disable).toHaveBeenCalledWith({ partnerId: PARTNER_B, key: 'asset_circuits' });
    const audits = h.writeRouteAudit.mock.calls.map((call) => call[1] as { action: string; details: Record<string, unknown> });
    expect(audits.map((a) => a.action)).toEqual(['partner.feature_preview.disabled', 'partner.feature_preview.disabled']);
    expect(audits.map((a) => a.details.previous)).toEqual(['on', 'off']);
    expect(audits[0]!.details).toEqual({
      partnerId: PARTNER_B, featureKey: 'asset_circuits', reason: 'trial finished, switching off', previous: 'on'
    });
  });

  it('DELETE removes a row whose key is no longer previewable', async () => {
    h.disable.mockResolvedValueOnce({ before: grant('device_compare') });
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }], []);
    const res = await buildApp().request(url(PARTNER_B, 'device_compare'), json('DELETE', { reason: 'cleaning up an old grant' }));
    expect(res.status).toBe(200);
    expect(h.disable).toHaveBeenCalledWith({ partnerId: PARTNER_B, key: 'device_compare' });
  });

  it('DELETE refuses a key that is not hidden with 400 unknown_preview_feature', async () => {
    const res = await buildApp().request(url(PARTNER_B, 'linux_agent'), json('DELETE', { reason: 'cleaning up an old grant' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'unknown_preview_feature' });
    expect(h.disable).not.toHaveBeenCalled();
  });

  it('a committed write is audited even when the read-back fails', async () => {
    h.selectQueue.push([{ id: PARTNER_B, name: 'Bravo IT' }]);
    // No second queue entry: the read-back throws 'unexpected db.select'.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await buildApp().request(url(), json('PUT', { reason: REASON }));
    expect(res.status).toBe(200);
    expect(h.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(await res.json()).toMatchObject({ data: null });
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });
});
