import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// What each request-level gate decides, set per test.
const gate = vi.hoisted(() => ({
  permitted: true,
  mfa: true,
  auth: {} as Record<string, unknown>,
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', gate.auth);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) => (
    gate.permitted ? next() : c.json({ error: 'Permission denied' }, 403)
  )),
  requireMfa: vi.fn(() => async (c: any, next: any) => (
    gate.mfa ? next() : c.json({ error: 'MFA required' }, 403)
  )),
}));

vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/softwarePolicyUninstallCancel', () => ({ cancelAutomaticUninstallsOfPolicies: vi.fn(async (_scope: unknown, cancels: readonly unknown[]) => cancels.map(() => 0)) }));
vi.mock('../services/softwareInventoryPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwareInventoryPolicy')>()),
  writeInventoryDefaultLists: vi.fn(),
}));
vi.mock('../services/softwareInventoryTargets', () => ({
  findInventoryTitlesInOrg: vi.fn(),
  resolveSoftwareTitleTargets: vi.fn(),
}));
vi.mock('../db', () => ({ db: {}, withDbTransaction: vi.fn() }));

import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import { writeInventoryDefaultLists } from '../services/softwareInventoryPolicy';
import { findInventoryTitlesInOrg, resolveSoftwareTitleTargets } from '../services/softwareInventoryTargets';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { softwareInventoryRoutes } from './softwareInventory';

const ORG = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const USER = '33333333-3333-3333-3333-333333333333';

function orgAuth(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: USER, email: 'tech@example.com' },
    scope: 'organization',
    partnerId: null,
    orgId: ORG,
    accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
    orgCondition: () => undefined,
    ...overrides,
  };
}

function app() {
  const a = new Hono();
  a.route('/software-inventory', softwareInventoryRoutes);
  return a;
}

function post(path: string, body: unknown) {
  return app().request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** The organization's inventory holds exactly these titles (as a device reported them). */
function inventoryHolds(titles: Array<{ name: string; vendor: string | null }>) {
  vi.mocked(findInventoryTitlesInOrg).mockImplementation(async (_orgId, keys) => {
    const held = new Map(titles.map((t) => [titleKeyIdentity(t), t]));
    return new Map(keys.flatMap((k) => {
      const hit = held.get(titleKeyIdentity(k));
      return hit ? [[titleKeyIdentity(k), hit] as const] : [];
    }));
  });
}

function wrote(results: Array<{ title: { name: string; vendor: string | null }; outcome: 'succeeded' | 'unchanged' | 'skipped'; code?: string }>) {
  vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
    action: 'approve', target: { id: 'allow-1', name: 'Default Allowlist' }, created: false, overrides: [],
    results: results as any, gainedDeviceIds: [], uninstallsCancelled: 0,
  });
}

describe('POST /software-inventory/bulk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gate.permitted = true;
    gate.mfa = true;
    gate.auth = orgAuth();
    vi.mocked(managedOrgRefusal).mockResolvedValue(null);
    inventoryHolds([]);
  });

  describe('request-level checks, in order, nothing written', () => {
    it('devices.write is required (403), before the body is read', async () => {
      gate.permitted = false;
      const res = await post('/bulk', { action: 'nope' });
      expect(res.status).toBe(403);
      expect(writeInventoryDefaultLists).not.toHaveBeenCalled();
    });

    it('no MFA is 403 from requireMfa', async () => {
      gate.mfa = false;
      const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'MFA required' });
    });

    it('a site-restricted user is refused with the site-ceiling message (403)', async () => {
      gate.auth = orgAuth({ allowedSiteIds: ['site-1'] });
      const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    });

    it('no resolved organization is 400', async () => {
      gate.auth = orgAuth({ scope: 'partner', orgId: null, accessibleOrgIds: [ORG, ORG_B] });
      const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Organization context required' });
    });

    it('an organization the caller cannot reach is 403', async () => {
      gate.auth = orgAuth({ scope: 'partner', orgId: null, accessibleOrgIds: [ORG] });
      const res = await post(`/bulk?orgId=${ORG_B}`, { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(403);
    });

    it('a Breeze-managed organization is 409', async () => {
      vi.mocked(managedOrgRefusal).mockResolvedValue({ error: 'managed', code: 'MANAGED_ORG' } as any);
      const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(409);
    });

    it('an unknown action is 400 (schema checked after the gates)', async () => {
      const res = await post('/bulk', { action: 'remove', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(400);
      expect(findInventoryTitlesInOrg).not.toHaveBeenCalled();
    });

    it('1,001 titles is 400', async () => {
      const titles = Array.from({ length: 1001 }, (_, i) => ({ name: `T${i}` }));
      const res = await post('/bulk', { action: 'approve', titles });
      expect(res.status).toBe(400);
      expect(writeInventoryDefaultLists).not.toHaveBeenCalled();
    });

    it('gates answer before the body: no MFA with a bad body is 403, nothing read', async () => {
      gate.mfa = false;
      const res = await post('/bulk', { action: 'remove' });
      expect(res.status).toBe(403);
      expect(findInventoryTitlesInOrg).not.toHaveBeenCalled();
    });

    it('the site ceiling answers before organization resolution', async () => {
      // An organization the caller cannot reach would be 403 'Access to this organization denied'.
      gate.auth = orgAuth({ allowedSiteIds: ['site-1'] });
      const res = await post(`/bulk?orgId=${ORG_B}`, { action: 'approve', titles: [{ name: 'Zoom' }] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    });

    it('a managed organization with a bad body is 409, not 400', async () => {
      vi.mocked(managedOrgRefusal).mockResolvedValue({ error: 'managed', code: 'MANAGED_ORG' } as any);
      const res = await post('/bulk', { action: 'remove' });
      expect(res.status).toBe(409);
      expect(findInventoryTitlesInOrg).not.toHaveBeenCalled();
    });

    it('a body that is not JSON is 400', async () => {
      const res = await post('/bulk', '{not json');
      expect(res.status).toBe(400);
    });
  });

  it('a placement refusal is 409 for the whole request with the row action\'s body', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
      refusal: { status: 409, body: { error: 'would apply to no devices', code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } },
    });
    const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom' }] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'would apply to no devices', code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' });
  });

  it('writes the titles as the inventory reported them, one batch id for the request', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: 'Zoom Video Communications, Inc.' }]);
    wrote([{ title: { name: 'Zoom', vendor: 'Zoom Video Communications, Inc.' }, outcome: 'succeeded' }]);
    const res = await post('/bulk', { action: 'approve', titles: [{ name: 'zoom', vendor: 'zoom video communications, inc.' }] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(writeInventoryDefaultLists).toHaveBeenCalledTimes(1);
    const call = vi.mocked(writeInventoryDefaultLists).mock.calls[0]![0];
    expect(call).toMatchObject({
      orgId: ORG, action: 'approve', actorUserId: USER, batchId: body.batchId,
      titles: [{ name: 'Zoom', vendor: 'Zoom Video Communications, Inc.' }],
    });
    expect(body).toMatchObject({ total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, policyId: 'allow-1' });
  });

  it('a title the organization\'s inventory does not hold is NOT_FOUND and is not written', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    wrote([{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded' }]);
    const res = await post('/bulk', { action: 'deny', titles: [{ name: 'Zoom' }, { name: 'Elsewhere', vendor: 'B' }] });
    const body = await res.json();
    expect(body).toMatchObject({ total: 2, succeeded: 1, skipped: 1, skippedReasons: { NOT_FOUND: 1 } });
    expect(body.results).toEqual([
      { id: { name: 'Zoom', vendor: null }, outcome: 'succeeded' },
      { id: { name: 'Elsewhere', vendor: 'B' }, outcome: 'skipped', code: 'NOT_FOUND' },
    ]);
    expect(vi.mocked(writeInventoryDefaultLists).mock.calls[0]![0].titles).toEqual([{ name: 'Zoom', vendor: null }]);
  });

  it('nothing found: no write at all, every title NOT_FOUND', async () => {
    const res = await post('/bulk', { action: 'clear', titles: [{ name: 'A' }, { name: 'B' }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ total: 2, skipped: 2, skippedReasons: { NOT_FOUND: 2 } });
    expect(writeInventoryDefaultLists).not.toHaveBeenCalled();
  });

  it('a re-run is all unchanged', async () => {
    inventoryHolds([{ name: 'A', vendor: null }, { name: 'B', vendor: null }]);
    wrote([
      { title: { name: 'A', vendor: null }, outcome: 'unchanged' },
      { title: { name: 'B', vendor: null }, outcome: 'unchanged' },
    ]);
    const res = await post('/bulk', { action: 'approve', titles: [{ name: 'A' }, { name: 'B' }] });
    expect(await res.json()).toMatchObject({ total: 2, succeeded: 0, unchanged: 2 });
  });

  it('Zoom / zoom and vendor null / "" are one title', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    wrote([{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded' }]);
    const res = await post('/bulk', { action: 'approve', titles: [{ name: 'Zoom', vendor: null }, { name: 'zoom', vendor: '' }] });
    expect(await res.json()).toMatchObject({ total: 1, succeeded: 1 });
  });

  it('informational codes ride on the item, and the overrides field on the body', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    const overrides = [{ policyId: 'pw', name: 'MSP Blocklist' }];
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
      action: 'deny', target: { id: 'block-1', name: 'Default Blocklist' }, created: true, overrides: overrides as any,
      results: [{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' }],
      gainedDeviceIds: [], uninstallsCancelled: 0,
    });
    const body = await (await post('/bulk', { action: 'deny', titles: [{ name: 'Zoom' }] })).json();
    expect(body.results).toEqual([{ id: { name: 'Zoom', vendor: null }, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' }]);
    expect(body.overrides).toEqual(overrides);
  });

  it('deny hands the code over, a question is the answer, and a skipped title is counted by its reason', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    const question = { error: 'q', code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', takeover: { displaced: [] }, confirmCode: 'c1' };
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({ refusal: { status: 409, body: question } });
    const asked = await post('/bulk', { action: 'deny', titles: [{ name: 'Zoom' }] });
    expect([asked.status, await asked.json()]).toEqual([409, question]);

    wrote([{ title: { name: 'Zoom', vendor: null }, outcome: 'skipped', code: 'SOFTWARE_TITLE_REQUIRED' }]);
    const confirm = { takeover: 'c1', otherVendors: 'c2' };
    const body = await (await post('/bulk', { action: 'deny', titles: [{ name: 'Zoom' }], confirm })).json();
    expect(writeInventoryDefaultLists).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'deny', confirm }));
    expect(body).toMatchObject({ succeeded: 0, skipped: 1, skippedReasons: { SOFTWARE_TITLE_REQUIRED: 1 } });
  });

  // #14797: Approve says how many titles were allowed and how many only left the blocklist.
  it('approve counts the titles allowed and the titles taken off the blocklist', async () => {
    inventoryHolds([{ name: 'A', vendor: null }, { name: 'B', vendor: null }]);
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
      action: 'approve', target: null, blocklist: { id: 'block-1', name: 'Default Blocklist' }, created: false, overrides: [],
      results: [
        { title: { name: 'A', vendor: null }, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST' },
        { title: { name: 'B', vendor: null }, outcome: 'skipped', code: 'SOFTWARE_ANSWER_NOT_STORABLE' },
      ],
      gainedDeviceIds: [], uninstallsCancelled: 0,
    });
    const body = await (await post('/bulk', { action: 'approve', titles: [{ name: 'A' }, { name: 'B' }] })).json();
    expect(body).toMatchObject({
      succeeded: 1, skipped: 1, failed: 0, skippedReasons: { SOFTWARE_ANSWER_NOT_STORABLE: 1 },
      approval: { allowed: 0, takenOffBlocklist: 1 }, policyId: 'block-1',
    });

    wrote([
      { title: { name: 'A', vendor: null }, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' },
      { title: { name: 'B', vendor: null }, outcome: 'unchanged' },
    ]);
    const allowed = await (await post('/bulk', { action: 'approve', titles: [{ name: 'A' }, { name: 'B' }] })).json();
    expect(allowed.approval).toEqual({ allowed: 1, takenOffBlocklist: 0 });
    expect(allowed.policyId).toBe('allow-1');
  });

  it('approve: nothing the page reads disappears or changes, and the new facts are beside it', async () => {
    inventoryHolds([{ name: 'A', vendor: null }, { name: 'B', vendor: null }]);
    const rules = [{ name: 'A*', vendor: null, removes: true }];
    const facts = {
      alreadyRequired: 1,
      reach: { decidedElsewhere: 2, by: [{ name: null, deviceCount: 2 }] },
      waitingRemovals: 3,
      switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied' as const, titleCount: 1 }],
      alsoAllows: [{ title: { name: 'A', vendor: null }, vendors: ['Acme'] }],
    };
    const outcome = {
      action: 'approve' as const, target: { id: 'allow-1', name: 'Default Allowlist' }, created: false, overrides: [], gainedDeviceIds: [],
      results: [
        { title: { name: 'A', vendor: null }, outcome: 'succeeded' as const, code: 'MOVED_FROM_OTHER_LIST' as const, stillCoveredBy: rules },
        { title: { name: 'B', vendor: null }, outcome: 'unchanged' as const, alreadyRequired: true as const },
      ],
      uninstallsCancelled: 2,
    };
    // Every field that components/software reads of a bulk answer (policyListActions.tsx).
    const known = {
      batchId: expect.any(String), total: 2, succeeded: 1, unchanged: 1, skipped: 0, failed: 0, skippedReasons: {},
      results: [
        { id: { name: 'A', vendor: null }, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' },
        { id: { name: 'B', vendor: null }, outcome: 'unchanged' },
      ],
      policyId: 'allow-1', approval: { allowed: 1, takenOffBlocklist: 0 },
      stillCovered: [{ title: { name: 'A', vendor: null }, rules }], uninstallsCancelled: 2,
    };
    const send = async () => (await post('/bulk', { action: 'approve', titles: [{ name: 'A' }, { name: 'B' }] })).json();
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({ ...outcome, facts: {} });
    expect(await send()).toEqual(known);
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({ ...outcome, facts });
    expect(await send()).toEqual({ ...known, ...facts });
  });

  // #14794: the bulk Clear toast says how many automatic uninstalls it cancelled.
  it('the count of cancelled automatic uninstalls rides on the body when there are any', async () => {
    inventoryHolds([{ name: 'Zoom', vendor: null }]);
    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
      action: 'clear', target: null, created: false, overrides: [],
      results: [{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded' }], gainedDeviceIds: [], uninstallsCancelled: 4,
    });
    const body = await (await post('/bulk', { action: 'clear', titles: [{ name: 'Zoom' }] })).json();
    expect(body.uninstallsCancelled).toBe(4);

    vi.mocked(writeInventoryDefaultLists).mockResolvedValue({
      action: 'clear', target: null, created: false, overrides: [],
      results: [{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded' }], gainedDeviceIds: [], uninstallsCancelled: 0,
    });
    const quiet = await (await post('/bulk', { action: 'clear', titles: [{ name: 'Zoom' }] })).json();
    expect(quiet).not.toHaveProperty('uninstallsCancelled');
  });

  it('a found title the write did not report is failed, never success', async () => {
    inventoryHolds([{ name: 'A', vendor: null }, { name: 'B', vendor: null }]);
    wrote([{ title: { name: 'A', vendor: null }, outcome: 'succeeded' }]);
    const body = await (await post('/bulk', { action: 'approve', titles: [{ name: 'A' }, { name: 'B' }] })).json();
    expect(body).toMatchObject({ succeeded: 1, failed: 1 });
  });
});

describe('POST /software-inventory/query/targets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gate.permitted = true;
    gate.auth = orgAuth();
  });

  it('answers the resolution', async () => {
    const resolution = {
      eligibleIds: [{ name: 'Zoom', vendor: null }], eligibleCount: 1, maxTargets: 1000, overCap: false,
      blockReason: null, skipped: {}, deviceReportedFields: [],
    };
    vi.mocked(resolveSoftwareTitleTargets).mockResolvedValue(resolution);
    const res = await post('/query/targets', { query: { orgId: ORG }, excluded: [], action: 'approve' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(resolution);
  });

  it('an organization the caller cannot reach is 403', async () => {
    vi.mocked(resolveSoftwareTitleTargets).mockResolvedValue({ error: 'Access to this organization denied', status: 403 });
    const res = await post('/query/targets', { query: { orgId: ORG_B }, excluded: [], action: 'deny' });
    expect(res.status).toBe(403);
  });

  it('1,001 excluded keys is 400', async () => {
    const excluded = Array.from({ length: 1001 }, (_, i) => ({ name: `T${i}`, vendor: null }));
    const res = await post('/query/targets', { query: { orgId: ORG }, excluded, action: 'clear' });
    expect(res.status).toBe(400);
    expect(resolveSoftwareTitleTargets).not.toHaveBeenCalled();
  });

  it('needs devices.read', async () => {
    gate.permitted = false;
    const res = await post('/query/targets', { query: { orgId: ORG }, excluded: [], action: 'clear' });
    expect(res.status).toBe(403);
  });
});
