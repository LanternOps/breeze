import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// POST/GET /groups/:id/admissions. The auth gates are the real ones
// (requireInteractiveSession, requireMfa, requirePermission's check is
// replaced by a plain permission list); the decisions themselves are the
// service's (services/groupAdmissions.ts), covered against Postgres in
// __tests__/integration/deviceGroupAdmissionsRoute.integration.test.ts.

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const GROUP = 'a0000000-0000-4000-8000-000000000001';
const PARTNER_GROUP = 'a0000000-0000-4000-8000-000000000002';
const SITE_GROUP = 'a0000000-0000-4000-8000-000000000003';
const SITE_A = 'e1000000-0000-4000-8000-000000000001';
const SITE_B = 'e2000000-0000-4000-8000-000000000002';
const DEVICE = 'd0000000-0000-4000-8000-000000000001';
const OTHER_PARTNER = '44444444-4444-4444-8444-444444444444';
const OTHER_PARTNER_GROUP = 'a0000000-0000-4000-8000-000000000004';

const h = vi.hoisted(() => ({
  twoFactor: false,
  decide: vi.fn(),
  list: vi.fn(),
  reviewable: vi.fn(async () => true),
  readGroup: vi.fn(),
}));

vi.mock('./auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, get ENABLE_2FA() { return h.twoFactor; } };
});


vi.mock('../services/deviceGroupReadAccess', () => ({
  // As the real checks read: a partner group in a partner session of its
  // partner; an organization user also sees (lists) its partner's groups.
  canReadGroup: vi.fn(async (group: { orgId: string | null; partnerId: string | null }, auth: { scope: string; partnerId: string | null; accessibleOrgIds?: string[] }) =>
    group.orgId === null
      ? auth.scope === 'partner' && group.partnerId === auth.partnerId
      : (auth.accessibleOrgIds ?? []).includes(group.orgId)),
  canListGroupMembers: vi.fn(async (group: { orgId: string | null; partnerId: string | null }, auth: { scope: string; partnerId: string | null }) =>
    group.orgId === null && group.partnerId === auth.partnerId),
}));

vi.mock('../services/groupAdmissions', () => ({
  decideGroupAdmissions: h.decide,
  listGroupAdmissions: h.list,
  isReviewableGroup: h.reviewable,
  readAdmissionGroup: h.readGroup,
  groupNotReviewedRefusal: () => ({ status: 409, body: { code: 'GROUP_NOT_REVIEWED' } }),
}));

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
    requirePermission: (resource: string, action: string) => async (c: any, next: () => Promise<void>) => {
      const granted = (c.get('permissions')?.permissions ?? []) as Array<{ resource: string; action: string }>;
      if (!granted.some((p) => p.resource === resource && p.action === action)) return c.json({ error: 'Permission denied' }, 403);
      return next();
    },
  };
});

import { groupsAdmissionsRoutes } from './groupsAdmissions';

type Principal = { kind: string };
const ALL_PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

type Session = { scope: 'partner'; partnerOrgAccess: 'all' | 'selected' } | { scope: 'organization' };

function app(opts: { principal?: Principal; mfa?: boolean; perms?: typeof ALL_PERMS; allowedSiteIds?: string[] | null; session?: Session } = {}) {
  const a = new Hono();
  const session = opts.session ?? { scope: 'partner', partnerOrgAccess: 'all' };
  a.use('*', async (c, next) => {
    c.set('auth' as never, {
      scope: session.scope,
      partnerId: PARTNER,
      partnerOrgAccess: session.scope === 'partner' ? session.partnerOrgAccess : null,
      orgId: session.scope === 'organization' ? ORG : null,
      accessibleOrgIds: [ORG],
      principal: opts.principal ?? { kind: 'user_session' },
      user: { id: 'u0000000-0000-4000-8000-000000000001', email: 'admin@example.test' },
      token: { mfa: opts.mfa ?? true },
    } as never);
    c.set('permissions' as never, { permissions: opts.perms ?? ALL_PERMS, allowedSiteIds: opts.allowedSiteIds ?? null } as never);
    await next();
  });
  a.route('/groups', groupsAdmissionsRoutes);
  return a;
}

const post = (a: Hono, body: unknown, id = GROUP) => a.request(`/groups/${id}/admissions`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const body = (extra: Record<string, unknown> = {}) => ({ action: 'admit', deviceIds: [DEVICE], groupRevision: 3, ...extra });

beforeEach(() => {
  h.twoFactor = false;
  h.decide.mockReset();
  h.list.mockReset();
  h.reviewable.mockReset().mockResolvedValue(true);
  h.decide.mockResolvedValue({ ok: true, results: [{ deviceId: DEVICE, outcome: 'ok' }], groupRevision: 3 });
  h.list.mockResolvedValue({ data: [], nextCursor: null, counts: { admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 } });
  const groups = new Map<string, Record<string, unknown>>([
    [GROUP, { id: GROUP, orgId: ORG, partnerId: null, siteId: null, name: 'kiosks', type: 'dynamic', filterConditions: {}, filterRevision: 3 }],
    [PARTNER_GROUP, { id: PARTNER_GROUP, orgId: null, partnerId: PARTNER, siteId: null, name: 'p', type: 'dynamic', filterConditions: {}, filterRevision: 1 }],
    [SITE_GROUP, { id: SITE_GROUP, orgId: ORG, partnerId: null, siteId: SITE_A, name: 's', type: 'dynamic', filterConditions: {}, filterRevision: 1 }],
    ['other-org', { id: 'b0000000-0000-4000-8000-000000000001', orgId: OTHER_ORG, partnerId: null, siteId: null, name: 'o', type: 'dynamic', filterConditions: {}, filterRevision: 1 }],
    ['other-partner', { id: OTHER_PARTNER_GROUP, orgId: null, partnerId: OTHER_PARTNER, siteId: null, name: 'q', type: 'dynamic', filterConditions: {}, filterRevision: 1 }],
  ]);
  h.readGroup.mockReset().mockImplementation(async (id: string) => [...groups.values()].find((g) => g.id === id) ?? null);
});

describe('POST /groups/:id/admissions', () => {
  it('admit passes the ids, revision and caller to the decision and answers each id', async () => {
    const res = await post(app(), body());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [{ deviceId: DEVICE, outcome: 'ok' }], groupRevision: 3 });
    const [group, input, caller] = h.decide.mock.calls[0]!;
    expect(group).toMatchObject({ id: GROUP, orgId: ORG });
    expect(input).toEqual({ action: 'admit', deviceIds: [DEVICE], groupRevision: 3 });
    expect(caller).toMatchObject({ userId: 'u0000000-0000-4000-8000-000000000001', userEmail: 'admin@example.test', allowedSiteIds: null });
  });

  it('409 GROUP_REVISION_CHANGED from the decision is answered as is; nothing else runs', async () => {
    h.decide.mockResolvedValue({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVISION_CHANGED', currentRevision: 4 } } });
    const res = await post(app(), body());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'GROUP_REVISION_CHANGED', currentRevision: 4 });
  });

  it('409 GROUP_NOT_REVIEWED from the decision is answered as is', async () => {
    h.decide.mockResolvedValue({ ok: false, refusal: { status: 409, body: { code: 'GROUP_NOT_REVIEWED' } } });
    expect((await post(app(), body())).status).toBe(409);
  });

  it('400 above 1000 ids, TOO_MANY_DEVICES; no decision', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const res = await post(app(), body({ deviceIds: ids }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('TOO_MANY_DEVICES');
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('400 for an unknown action, no ids, or a missing revision', async () => {
    for (const bad of [body({ action: 'approve' }), body({ deviceIds: [] }), { action: 'admit', deviceIds: [DEVICE] }]) {
      expect((await post(app(), bad)).status).toBe(400);
    }
    expect(h.decide).not.toHaveBeenCalled();
  });

  it.each([['api_key'], ['oauth_grant'], ['ai_agent'], ['flow']])(
    '403 for a %s principal with 2FA off; no decision',
    async (kind) => {
      h.twoFactor = false;
      const res = await post(app({ principal: { kind } }), body());
      expect(res.status).toBe(403);
      expect(h.decide).not.toHaveBeenCalled();
    },
  );

  it('403 without devices:execute', async () => {
    const res = await post(app({ perms: ALL_PERMS.filter((p) => p.action !== 'execute') }), body());
    expect(res.status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('403 without devices:write', async () => {
    const res = await post(app({ perms: ALL_PERMS.filter((p) => p.action !== 'write') }), body());
    expect(res.status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('MFA required when 2FA is on', async () => {
    h.twoFactor = true;
    const res = await post(app({ mfa: false }), body());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(h.decide).not.toHaveBeenCalled();
    expect((await post(app({ mfa: true }), body())).status).toBe(200);
  });

  it('404 for a group of an organization the caller cannot access', async () => {
    const res = await post(app(), body(), 'b0000000-0000-4000-8000-000000000001');
    expect(res.status).toBe(404);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('403 for a site-bound group outside the caller\'s sites', async () => {
    const res = await post(app({ allowedSiteIds: [SITE_B] }), body(), SITE_GROUP);
    expect(res.status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('passes the caller\'s site ceiling to the decision, which answers no_access per device', async () => {
    h.decide.mockResolvedValue({ ok: true, results: [{ deviceId: DEVICE, outcome: 'no_access' }], groupRevision: 1 });
    const res = await post(app({ allowedSiteIds: [SITE_A] }), body({ groupRevision: 1 }), SITE_GROUP);
    expect(res.status).toBe(200);
    expect((await res.json()).results).toEqual([{ deviceId: DEVICE, outcome: 'no_access' }]);
    expect(h.decide.mock.calls[0]![2]).toMatchObject({ allowedSiteIds: [SITE_A] });
  });

});

describe('partner-wide groups', () => {
  it('a partner operator with access to every organization decides; the decision gets the partner group', async () => {
    const res = await post(app(), body({ groupRevision: 1 }), PARTNER_GROUP);
    expect(res.status).toBe(200);
    const [group] = h.decide.mock.calls[0]!;
    expect(group).toEqual({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER, siteId: null, name: 'p', type: 'dynamic', filterConditions: {} });
  });

  it('a partner user with selected-org access gets 403 on a decision; no decision', async () => {
    const res = await post(app({ session: { scope: 'partner', partnerOrgAccess: 'selected' } }), body(), PARTNER_GROUP);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringContaining('full partner org access') });
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('a partner user with selected-org access reads the review list', async () => {
    const res = await app({ session: { scope: 'partner', partnerOrgAccess: 'selected' } }).request(`/groups/${PARTNER_GROUP}/admissions`);
    expect(res.status).toBe(200);
    expect(h.list.mock.calls[0]![0]).toMatchObject({ id: PARTNER_GROUP, orgId: null, partnerId: PARTNER });
  });

  it('an organization user gets 403 on its partner\'s group, for a decision and for the review list', async () => {
    const org = app({ session: { scope: 'organization' } });
    expect((await post(org, body(), PARTNER_GROUP)).status).toBe(403);
    expect((await org.request(`/groups/${PARTNER_GROUP}/admissions`)).status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
  });

  it('403 for a caller limited to some sites, before any decision (a partner-wide group belongs to no site)', async () => {
    expect((await post(app({ allowedSiteIds: [SITE_A] }), body(), PARTNER_GROUP)).status).toBe(403);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('404 for another partner\'s group', async () => {
    expect((await post(app(), body(), OTHER_PARTNER_GROUP)).status).toBe(404);
    expect((await app({ session: { scope: 'organization' } }).request(`/groups/${OTHER_PARTNER_GROUP}/admissions`)).status).toBe(404);
    expect(h.decide).not.toHaveBeenCalled();
  });
});

describe('GET /groups/:id/admissions', () => {
  it('lists one state with counts and a cursor', async () => {
    h.list.mockResolvedValue({ data: [{ id: DEVICE }], nextCursor: DEVICE, counts: { admitted: 1, proposed: 2, removalProposed: 0, dismissed: 0, pinnedUnmatched: 1 } });
    const res = await app().request(`/groups/${GROUP}/admissions?state=proposed&limit=1&cursor=${DEVICE}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [{ id: DEVICE }], nextCursor: DEVICE, groupRevision: 3,
      counts: { admitted: 1, proposed: 2, removalProposed: 0, dismissed: 0, pinnedUnmatched: 1 },
    });
    expect(h.list.mock.calls[0]![1]).toEqual({ state: 'proposed', limit: 1, cursor: DEVICE });
  });

  it('400 for an unknown state or a limit over 200', async () => {
    expect((await app().request(`/groups/${GROUP}/admissions?state=approved`)).status).toBe(400);
    expect((await app().request(`/groups/${GROUP}/admissions?limit=201`)).status).toBe(400);
  });

  it('409 GROUP_NOT_REVIEWED for a group a person does not review', async () => {
    h.reviewable.mockResolvedValue(false);
    const res = await app().request(`/groups/${GROUP}/admissions`);
    expect(res.status).toBe(409);
    expect(h.list).not.toHaveBeenCalled();
  });

  it('a read needs only devices:read, and works for an API key', async () => {
    const res = await app({ principal: { kind: 'api_key' }, perms: [{ resource: 'devices', action: 'read' }] }).request(`/groups/${GROUP}/admissions`);
    expect(res.status).toBe(200);
  });

  it('403 without devices:read', async () => {
    expect((await app({ perms: [] }).request(`/groups/${GROUP}/admissions`)).status).toBe(403);
  });
});
