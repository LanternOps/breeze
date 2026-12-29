import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { LEGACY_ALERTING_GONE } from '../legacyAlertingGone';

const { authRef, selectQueue, insertMock, updateMock, deleteMock, accessMock } = vi.hoisted(() => ({
  authRef: { current: {} as any },
  selectQueue: [] as unknown[][],
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  accessMock: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  requireScope: () => async (c: any, next: any) => { c.set('auth', authRef.current); await next(); },
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  siteAccessCheck: (allowed?: string[]) => (siteId?: string | null) =>
    allowed === undefined || (!!siteId && allowed.includes(siteId)),
}));
vi.mock('../../db/schema', () => ({
  organizations: { id: 'org.id', partnerId: 'org.partnerId' },
  alertTemplates: { id: 'template.id', orgId: 'template.orgId', isBuiltIn: 'template.isBuiltIn' },
  alertRules: {
    id: 'rule.id', orgId: 'rule.orgId', partnerId: 'rule.partnerId', templateId: 'rule.templateId',
    targetType: 'rule.targetType', targetId: 'rule.targetId', overrideSettings: 'rule.overrideSettings',
    isActive: 'rule.isActive', name: 'rule.name', createdAt: 'rule.createdAt',
  },
  sites: { id: 'site.id', orgId: 'site.orgId' },
  devices: { id: 'device.id', orgId: 'device.orgId', siteId: 'device.siteId' },
  deviceGroups: { id: 'group.id', orgId: 'group.orgId', siteId: 'group.siteId' },
}));
vi.mock('../../db', () => {
  const select = () => {
    const chain: any = {
      from: () => chain, leftJoin: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(selectQueue.shift() ?? []).then(resolve),
    };
    return chain;
  };
  const mutation = (spy: ReturnType<typeof vi.fn>, result: unknown[]) => {
    const chain: any = {
      values: (value: unknown) => { (spy as any)(value); return chain; },
      set: (value: unknown) => { (spy as any)(value); return chain; },
      where: () => chain,
      returning: () => Promise.resolve(result),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
    };
    return chain;
  };
  return { db: {
    select: vi.fn(select),
    insert: vi.fn(() => mutation(insertMock, [{ id: 'rule-new', name: 'Rule', isActive: true }])),
    update: vi.fn(() => mutation(updateMock, [{ id: 'rule-1', name: 'Rule', isActive: true }])),
    delete: vi.fn(() => mutation(deleteMock, [])),
  } };
});
vi.mock('./siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./siteScope')>();
  return { ...actual, canAccessAlertRuleTargets: (...args: unknown[]) => accessMock(...args) };
});
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../alerts/helpers', () => ({ retiredConditionReactivationError: vi.fn(async () => null) }));

import { ruleRoutes } from './rules';
import { db } from '../../db';

const actualSiteScope = await vi.importActual<typeof import('./siteScope')>('./siteScope');

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';
const RULE_ID = '33333333-3333-4333-8333-333333333333';
const DEVICE_ID = '44444444-4444-4444-8444-444444444444';

function app() {
  const instance = new Hono();
  instance.route('/alert-templates', ruleRoutes);
  return instance;
}

describe('legacy alert rule site boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectQueue.length = 0;
    accessMock.mockResolvedValue(false);
    authRef.current = {
      scope: 'organization', orgId: ORG_ID, partnerId: null, allowedSiteIds: ['site-allowed'],
      canAccessOrg: () => true, user: { id: 'user-1' },
    };
  });

  it('retires all-org creation before template lookup or insertion', async () => {
    const res = await app().request('/alert-templates/rules', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: TEMPLATE_ID, name: 'Rule' }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(LEGACY_ALERTING_GONE);
    expect(selectQueue).toHaveLength(0);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('retires a validated device target without persisting it', async () => {
    accessMock.mockResolvedValue(true);
    selectQueue.push([{ id: TEMPLATE_ID, name: 'Template' }]);
    const res = await app().request('/alert-templates/rules', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: TEMPLATE_ID, name: 'Rule', targets: { deviceIds: [DEVICE_ID] } }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(LEGACY_ALERTING_GONE);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each([
    ['PATCH', `/alert-templates/rules/${RULE_ID}`, { name: 'Changed' }],
    ['DELETE', `/alert-templates/rules/${RULE_ID}`, undefined],
    ['POST', `/alert-templates/rules/${RULE_ID}/toggle`, { enabled: false }],
  ] as const)('retires %s of a hidden persisted target before mutation', async (method, path, body) => {
    selectQueue.push(
      [{ partnerId: null }],
      [{ id: RULE_ID, orgId: ORG_ID, name: 'Hidden', targetType: 'device', targetId: DEVICE_ID, isActive: true }],
    );
    const res = await app().request(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(LEGACY_ALERTING_GONE);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});

describe('legacy alert rule reads', () => {
  const PARTNER_ID = '55555555-5555-4555-8555-555555555555';
  const partnerWideRule = {
    id: 'rule-partner', orgId: null, partnerId: PARTNER_ID, name: 'Partner monitor', templateId: TEMPLATE_ID,
    targetType: 'monitor', targetId: 'monitor-1', isActive: true,
    overrideSettings: { notificationChannelIds: ['channel-partner'], escalationPolicyId: 'policy-partner', deliveryMode: 'channels' },
  };
  const orgRule = {
    id: 'rule-org', orgId: ORG_ID, partnerId: null, name: 'Org rule', templateId: TEMPLATE_ID,
    targetType: 'device', targetId: DEVICE_ID, isActive: true,
    overrideSettings: { notificationChannelIds: ['channel-org'], escalationPolicyId: 'policy-org' },
  };
  const row = (rule: Record<string, unknown>) => ({ rule, templateName: 'Template', templateSeverity: 'high' });

  beforeEach(() => {
    vi.clearAllMocks();
    selectQueue.length = 0;
    accessMock.mockResolvedValue(true);
    authRef.current = {
      scope: 'organization', orgId: ORG_ID, partnerId: PARTNER_ID,
      canAccessOrg: () => true, user: { id: 'user-1' },
    };
  });

  it('withholds delivery and escalation ids of a partner-wide rule from organization scope', async () => {
    selectQueue.push([{ partnerId: PARTNER_ID }], [row(partnerWideRule), row(orgRule)]);
    const res = await app().request('/alert-templates/rules');
    expect(res.status).toBe(200);
    const body = await res.json();
    const partner = body.data.find((r: any) => r.id === 'rule-partner');
    expect(partner.overrideSettings).not.toHaveProperty('notificationChannelIds');
    expect(partner.overrideSettings).not.toHaveProperty('escalationPolicyId');
    expect(partner.overrideSettings).toMatchObject({ deliveryMode: 'channels' });
    const own = body.data.find((r: any) => r.id === 'rule-org');
    expect(own.overrideSettings).toMatchObject({ notificationChannelIds: ['channel-org'], escalationPolicyId: 'policy-org' });
  });

  it('withholds the legacy notificationChannels alias as well', async () => {
    const legacyAlias = { ...partnerWideRule, overrideSettings: { notificationChannels: ['channel-partner'] } };
    selectQueue.push([{ partnerId: PARTNER_ID }], [row(legacyAlias)]);
    const res = await app().request('/alert-templates/rules');
    const body = await res.json();
    expect(body.data[0].overrideSettings).not.toHaveProperty('notificationChannels');
  });

  it('withholds them on the by-id read too', async () => {
    selectQueue.push([{ partnerId: PARTNER_ID }], [{ rule: partnerWideRule, templateName: 'Template' }]);
    const res = await app().request(`/alert-templates/rules/${RULE_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.overrideSettings).not.toHaveProperty('notificationChannelIds');
    expect(body.data.overrideSettings).not.toHaveProperty('escalationPolicyId');
  });

  it('the owning partner still reads a partner-wide rule in full', async () => {
    authRef.current = { ...authRef.current, scope: 'partner' };
    selectQueue.push([{ partnerId: PARTNER_ID }], [row(partnerWideRule)]);
    const res = await app().request('/alert-templates/rules');
    const body = await res.json();
    expect(body.data[0].overrideSettings).toMatchObject({
      notificationChannelIds: ['channel-partner'], escalationPolicyId: 'policy-partner',
    });
  });

  it('a site-restricted reader sees only rules whose targets are inside their sites, and the total matches', async () => {
    authRef.current = { ...authRef.current, allowedSiteIds: ['site-allowed'] };
    const inside = { ...orgRule, id: 'rule-inside' };
    const outside = { ...orgRule, id: 'rule-outside', targetId: 'device-outside' };
    accessMock.mockImplementation(actualSiteScope.canAccessAlertRuleTargets);
    selectQueue.push([{ partnerId: PARTNER_ID }], [row(inside), row(outside)], [
      { id: DEVICE_ID, orgId: ORG_ID, siteId: 'site-allowed' },
      { id: 'device-outside', orgId: ORG_ID, siteId: 'site-other' },
    ]);
    const res = await app().request('/alert-templates/rules');
    const body = await res.json();
    expect(body.data.map((r: any) => r.id)).toEqual(['rule-inside']);
    expect(body.total).toBe(1);
  });

  it('a site-restricted list resolves rule targets with one query per target type, whatever the number of rules', async () => {
    authRef.current = { ...authRef.current, allowedSiteIds: ['site-allowed'] };
    accessMock.mockImplementation(actualSiteScope.canAccessAlertRuleTargets);
    const rule = (id: string, targetType: string, targetId: string, overrideSettings: unknown = null) =>
      row({ ...orgRule, id, targetType, targetId, overrideSettings });
    const rules = [
      rule('device-in', 'device', 'd-in'),
      rule('device-out', 'device', 'd-out'),
      rule('device-mixed', 'device', 'd-in', { targetIds: ['d-out'] }),
      rule('device-missing', 'device', 'd-missing'),
      rule('device-foreign', 'device', 'd-foreign'),
      rule('site-in', 'site', 'site-allowed'),
      rule('site-out', 'site', 'site-other'),
      rule('group-in', 'group', 'g-in'),
      rule('group-partner', 'group', 'g-partner'),
      rule('org-wide', 'org', ORG_ID),
      rule('all', 'all', ORG_ID),
      rule('unknown', 'monitor', 'monitor-1'),
      rule('stored-sites', 'device', 'site-allowed', { targets: { type: 'site', ids: ['site-allowed'] } }),
    ];
    // Target lookups answer in the order site, device, group.
    selectQueue.push(
      [{ partnerId: PARTNER_ID }],
      rules,
      [{ id: 'site-allowed', orgId: ORG_ID }, { id: 'site-other', orgId: ORG_ID }],
      [
        { id: 'd-in', orgId: ORG_ID, siteId: 'site-allowed' },
        { id: 'd-out', orgId: ORG_ID, siteId: 'site-other' },
        { id: 'd-foreign', orgId: 'another-org', siteId: 'site-allowed' },
      ],
      [{ id: 'g-in', orgId: ORG_ID, siteId: 'site-allowed' }, { id: 'g-partner', orgId: null, siteId: null }],
    );
    const res = await app().request('/alert-templates/rules?limit=100');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(5);
    expect(body.data.map((r: any) => r.id)).toEqual(['device-in', 'site-in', 'group-in', 'stored-sites']);
    expect(body.total).toBe(4);
  });

  it('a site-restricted reader gets 404 for a rule targeting another site', async () => {
    authRef.current = { ...authRef.current, allowedSiteIds: ['site-allowed'] };
    accessMock.mockResolvedValue(false);
    selectQueue.push([{ partnerId: PARTNER_ID }], [{ rule: { ...orgRule, targetId: 'device-outside' }, templateName: 'Template' }]);
    const res = await app().request(`/alert-templates/rules/${RULE_ID}`);
    expect(res.status).toBe(404);
  });

  it('an unrestricted reader is not site-filtered', async () => {
    accessMock.mockResolvedValue(false);
    selectQueue.push([{ partnerId: PARTNER_ID }], [row(orgRule)]);
    const res = await app().request('/alert-templates/rules');
    const body = await res.json();
    expect(body.data).toHaveLength(1);
  });
});
