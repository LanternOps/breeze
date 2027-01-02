/** `POST /filters/preview` for a target picker: the number of devices a run would reach, for the owner chosen in the form. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_C = '33333333-3333-4333-8333-333333333333';
const PARTNER = '44444444-4444-4444-8444-444444444444';
const SITE = '55555555-5555-4555-8555-555555555555';
const GROUP = '66666666-6666-4666-8666-666666666666';

const state = vi.hoisted(() => ({ auth: {} as Record<string, unknown> }));
vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureMessage: vi.fn() }));
vi.mock('../db', () => ({ db: {} }));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => { c.set('auth', state.auth); return next(); }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requireInteractiveSession: vi.fn(() => async (_c: any, next: any) => next()),
  isInteractiveUserSession: vi.fn(() => true),
}));
vi.mock('../services/filterEngine', async () => ({
  ...(await vi.importActual<object>('../services/filterEngine')),
  evaluateFilter: vi.fn(),
  evaluateFilterWithPreview: vi.fn(),
  ALL_ORGS_PREVIEW_TIMEOUT_MS: 2000,
  evaluateFilterInOrgs: vi.fn(),
  evaluateFilterWithPreviewInOrgs: vi.fn(),
}));
vi.mock('../services/executionTargetGating', async () => ({
  ...(await vi.importActual<object>('../services/executionTargetGating')),
  resolveExecutionSafeGroupIds: vi.fn(),
}));

import { filterRoutes } from './filters';
import { evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview, evaluateFilterWithPreviewInOrgs, FilterQueryTimeoutError } from '../services/filterEngine';
import { resolveExecutionSafeGroupIds } from '../services/executionTargetGating';
import { createRunRuleJudge } from '../services/targetCount';

const caller = (over: Record<string, unknown>) => {
  const accessible = (over.accessibleOrgIds ?? [ORG_A]) as string[];
  state.auth = {
    user: { id: 'u' }, scope: 'partner', orgId: null, partnerId: PARTNER, partnerOrgAccess: 'all',
    accessibleOrgIds: accessible, canAccessOrg: (id: string) => accessible.includes(id), ...over,
  };
};
const partnerUser = () => caller({ accessibleOrgIds: [ORG_A, ORG_B, ORG_C] });
const orgLimited = () => caller({ accessibleOrgIds: [ORG_A, ORG_B], partnerOrgAccess: 'selected' });
const siteLimited = () => caller({ scope: 'organization', orgId: ORG_A, partnerOrgAccess: null, allowedSiteIds: [SITE] });
const orgUser = () => caller({ scope: 'organization', orgId: ORG_A, partnerOrgAccess: null });

const OS = { field: 'osType', operator: 'equals', value: 'windows' };
const app = new Hono().route('/filters', filterRoutes);
const preview = async (body: Record<string, unknown>, query = '', condition: unknown = OS) => {
  const res = await app.request(`/filters/preview${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conditions: { operator: 'AND', conditions: [condition] }, ...body }),
  });
  return { status: res.status, body: await res.json() };
};
const COUNTS: Record<string, number> = { [ORG_A]: 5, [ORG_B]: 0, [ORG_C]: 7 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(evaluateFilterWithPreview).mockImplementation(async (_f, { orgId }) => ({
    totalCount: COUNTS[orgId]!, devices: [], evaluatedAt: new Date(),
  }));
  vi.mocked(evaluateFilterWithPreviewInOrgs).mockImplementation(async (_f, { orgIds }) => ({
    totalCount: orgIds.reduce((sum, id) => sum + COUNTS[id]!, 0),
    organizationCount: orgIds.filter((id) => COUNTS[id]).length, devices: [],
  }));
  vi.mocked(evaluateFilterInOrgs).mockImplementation(async (_f, { orgIds }) => ({
    deviceIds: orgIds.flatMap((id) => Array.from({ length: COUNTS[id]! }, (_, i) => `${id}-${i}`)),
    totalCount: orgIds.reduce((sum, id) => sum + COUNTS[id]!, 0),
    organizationCount: orgIds.filter((id) => COUNTS[id]).length, evaluatedAt: new Date(),
  }));
  vi.mocked(evaluateFilter).mockResolvedValue({ deviceIds: [], totalCount: 0, evaluatedAt: new Date() });
  vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValue({ allowedGroupIds: [], refusedGroups: [] });
});

describe('a preview over several organizations', () => {
  it.each([[false], [true]])('asks once for all of them, and gives the same counts (idsOnly %s)', async (idsOnly) => {
    partnerUser();
    const { body } = await preview({ owner: 'partner', idsOnly });
    expect(body.data).toMatchObject({ totalCount: 12, organizationCount: 2 });
    const [once, each] = idsOnly
      ? [evaluateFilterInOrgs, evaluateFilter]
      : [evaluateFilterWithPreviewInOrgs, evaluateFilterWithPreview];
    expect(once).toHaveBeenCalledTimes(1);
    expect(vi.mocked(once).mock.calls[0]![1]).toMatchObject({ orgIds: [ORG_A, ORG_B, ORG_C] });
    expect(each).not.toHaveBeenCalled();
  });

  it.each([[false], [true]])('asks each in turn when one query for all runs out of time (idsOnly %s)', async (idsOnly) => {
    partnerUser();
    vi.mocked(evaluateFilterWithPreviewInOrgs).mockResolvedValue(null);
    vi.mocked(evaluateFilterInOrgs).mockRejectedValue(new FilterQueryTimeoutError());
    vi.mocked(evaluateFilter).mockImplementation(async (_f, { orgId }) => ({
      deviceIds: Array.from({ length: COUNTS[orgId]! }, (_, i) => `${orgId}-${i}`), totalCount: COUNTS[orgId]!, evaluatedAt: new Date(),
    }));
    const { status, body } = await preview({ owner: 'partner', idsOnly });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ totalCount: 12, organizationCount: 2 });
    expect(idsOnly ? evaluateFilter : evaluateFilterWithPreview).toHaveBeenCalledTimes(3);
  });

  it('never asks at once for a run, one organization, or a user of one', async () => {
    partnerUser();
    await preview({ owner: 'partner', forRun: true });
    await preview({ owner: 'partner', forRun: true, idsOnly: true });
    await preview({}, `?orgId=${ORG_A}`);
    siteLimited();
    await preview({});
    await preview({ idsOnly: true });
    expect(evaluateFilterWithPreviewInOrgs).not.toHaveBeenCalled();
    expect(evaluateFilterInOrgs).not.toHaveBeenCalled();
  });
});

describe('the owner of the target', () => {
  it('all organizations: names how many of them hold a counted device, and a partner user sees all of it', async () => {
    partnerUser();
    const { status, body } = await preview({ owner: 'partner' });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ totalCount: 12, organizationCount: 2, partial: false });
  });

  it.each([
    ['a user limited to organizations', orgLimited, 5],
    ['a user limited to sites', siteLimited, 5],
    ['an organization user', orgUser, 5],
    ['a partner user limited to sites', () => caller({ accessibleOrgIds: [ORG_A, ORG_C], allowedSiteIds: [SITE] }), 12],
  ])('all organizations, %s: the number is only a part, without saying of how many', async (_name, as, total) => {
    as();
    const { body } = await preview({ owner: 'partner' });
    expect(body.data).toMatchObject({ totalCount: total, partial: true });
    expect(Object.keys(body.data).sort()).toEqual(['devices', 'evaluatedAt', 'organizationCount', 'partial', 'totalCount']);
  });

  it.each([
    ['a partner user', partnerUser, false],
    ['a user limited to organizations', orgLimited, false],
    ['an organization user', orgUser, false],
    ['a user limited to sites', siteLimited, true],
  ])('one organization, %s: part of it is %s', async (_name, as, partial) => {
    as();
    const { body } = await preview({ owner: 'organization' }, `?orgId=${ORG_A}`);
    expect(body.data).toMatchObject({ totalCount: 5, organizationCount: 1, partial });
    expect(evaluateFilterWithPreview).toHaveBeenCalledTimes(1);
  });

  it('a caller without any organization gets no exact claim', async () => {
    caller({ accessibleOrgIds: [], partnerOrgAccess: 'none' });
    const { body } = await preview({ owner: 'partner' });
    expect(body.data).toMatchObject({ totalCount: 0, organizationCount: 0, partial: true });
  });

  it('refuses all organizations together with one of them', async () => {
    partnerUser();
    expect((await preview({ owner: 'partner' }, `?orgId=${ORG_A}`)).status).toBe(400);
    expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
  });

  it('still refuses an organization the caller cannot access', async () => {
    orgLimited();
    expect((await preview({ owner: 'organization' }, `?orgId=${ORG_C}`)).status).toBe(403);
  });

  it('refuses a platform caller that names no organization, whose number would be 0', async () => {
    caller({ scope: 'system', partnerId: null, partnerOrgAccess: null, accessibleOrgIds: null });
    expect((await preview({ owner: 'partner' })).status).toBe(400);
  });

  it('answers as before without an owner', async () => {
    orgLimited();
    const { body } = await preview({});
    expect(Object.keys(body.data).sort()).toEqual(['devices', 'evaluatedAt', 'totalCount']);
  });
});

describe('a target that is run', () => {
  it.each([[false], [true]])('leaves out removed devices (idsOnly %s)', async (idsOnly) => {
    orgUser();
    await preview({ forRun: true, idsOnly });
    const engine = vi.mocked(idsOnly ? evaluateFilter : evaluateFilterWithPreview);
    expect(engine).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: ORG_A, excludeDecommissioned: true }));
  });

  it('counts nothing for a rule on a value the device reports itself, and names the field', async () => {
    partnerUser();
    const { body } = await preview({ owner: 'partner', forRun: true }, '', { field: 'hostname', operator: 'contains', value: 'web' });
    expect(body.data).toMatchObject({ totalCount: 0, organizationCount: 0, runRefused: { fields: ['hostname'] } });
    expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
  });

  it('counts nothing in an organization that refuses a group of the rule, as the run does', async () => {
    partnerUser();
    vi.mocked(resolveExecutionSafeGroupIds).mockImplementation(async (ids, { orgId }) => ({
      allowedGroupIds: [], refusedGroups: orgId === ORG_C ? [{ id: ids[0]!, reason: 'refused_fields' } as never] : [],
    }));
    const rule = { field: 'groupId', operator: 'equals', value: GROUP };
    const { body } = await preview({ owner: 'partner', forRun: true }, '', rule);
    expect(body.data).toMatchObject({ totalCount: 5, organizationCount: 1 });
    expect(body.data.runRefused).toBeUndefined();
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP], { orgId: ORG_A, members: expect.objectContaining({ scope: 'group' }) });

    const one = await preview({ owner: 'organization', forRun: true }, `?orgId=${ORG_C}`, rule);
    expect(one.body.data).toMatchObject({ totalCount: 0, runRefused: { fields: [] } });
  });

  it('does not say that a run refuses the rule to who sees only some of its organizations: another one may run it', async () => {
    orgLimited();
    vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValue({ allowedGroupIds: [], refusedGroups: [{ id: GROUP } as never] });
    const { body } = await preview({ owner: 'partner', forRun: true }, '', { field: 'groupId', operator: 'equals', value: GROUP });
    expect(body.data).toMatchObject({ totalCount: 0, partial: true });
    expect(body.data.runRefused).toBeUndefined();
  });

  it.each([
    ['one organization', { owner: 'organization' }, `?orgId=${ORG_A}`],
    ['all organizations', { owner: 'partner' }, ''],
    ['no owner', {}, ''],
  ])('gives a group as the reason only to who sees the whole target; sites, %s', async (_name, body, query) => {
    siteLimited();
    vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValue({ allowedGroupIds: [], refusedGroups: [{ id: GROUP } as never] });
    const answer = await preview({ ...body, forRun: true }, query, { field: 'groupId', operator: 'equals', value: GROUP });
    expect(answer.body.data.totalCount).toBe(0);
    expect(answer.body.data.runRefused).toBeUndefined();
    // A field is part of the rule as it was sent: everybody is told.
    const field = await preview({ ...body, forRun: true }, query, { field: 'hostname', operator: 'contains', value: 'web' });
    expect(field.body.data.runRefused).toEqual({ fields: ['hostname'] });
  });

  it.each([[false], [true]])('leaves out quarantined devices, which take no command, whatever the rule says (idsOnly %s)', async (idsOnly) => {
    orgUser();
    const engine = vi.mocked(idsOnly ? evaluateFilter : evaluateFilterWithPreview);
    await preview({ forRun: true, idsOnly });
    expect(engine.mock.calls[0]![0]).toEqual({
      operator: 'AND',
      conditions: [{ operator: 'AND', conditions: [OS] }, { field: 'status', operator: 'notEquals', value: 'quarantined' }],
    });
    await preview({ idsOnly });
    expect(engine.mock.calls[1]![0]).toEqual({ operator: 'AND', conditions: [OS] });
  });

  it('tells the ids a run reaches in the same words as the number', async () => {
    partnerUser();
    vi.mocked(resolveExecutionSafeGroupIds).mockImplementation(async (ids, { orgId }) => ({
      allowedGroupIds: [], refusedGroups: orgId === ORG_C ? [{ id: ids[0]!, reason: 'refused_fields' } as never] : [],
    }));
    vi.mocked(evaluateFilter).mockImplementation(async (_f, { orgId }) => ({
      deviceIds: Array.from({ length: COUNTS[orgId]! }, (_, i) => `${orgId}-${i}`), totalCount: COUNTS[orgId]!, evaluatedAt: new Date(),
    }));
    const rule = { field: 'groupId', operator: 'equals', value: GROUP };
    const { body } = await preview({ owner: 'partner', forRun: true, idsOnly: true }, '', rule);
    expect(body.data).toMatchObject({ totalCount: 5, organizationCount: 1, partial: false });
    expect(body.data.runRefused).toBeUndefined();
    const refused = await preview({ owner: 'organization', forRun: true, idsOnly: true }, `?orgId=${ORG_C}`, rule);
    expect(refused.body.data).toMatchObject({ totalCount: 0, organizationCount: 0, runRefused: { fields: [] } });
  });

  it('reads the groups of the rule once for all organizations', async () => {
    partnerUser();
    await preview({ owner: 'partner', forRun: true }, '', { field: 'groupId', operator: 'equals', value: GROUP });
    const scans = vi.mocked(resolveExecutionSafeGroupIds).mock.calls.map(([, opts]) => (opts.members as { scan?: object }).scan);
    expect(scans).toHaveLength(3);
    expect(scans[0]).toBeDefined();
    expect(scans.every((scan) => scan === scans[0])).toBe(true);
  });

  it('judges a rule that is both a condition and a group of conditions as a run does: refused', async () => {
    const both = { operator: 'AND', conditions: [{ field: 'osType', operator: 'AND', value: 'windows', conditions: [OS] }] };
    expect(await createRunRuleJudge(both as never).refusedIn(ORG_A)).toBe(true);
    expect(await createRunRuleJudge({ operator: 'AND', conditions: [OS] } as never).refusedIn(ORG_A)).toBe(false);
  });

  it('a preview that is not of a run counts such a rule', async () => {
    orgUser();
    const { body } = await preview({}, '', { field: 'hostname', operator: 'contains', value: 'web' });
    expect(body.data.totalCount).toBe(5);
  });
});
