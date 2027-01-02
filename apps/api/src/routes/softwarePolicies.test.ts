import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AuthContext } from '../middleware/auth';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(async () => []), // the status rows' lock
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    hostname: 'devices.hostname',
    displayName: 'devices.displayName',
    status: 'devices.status',
    osType: 'devices.osType',
  },
  softwareComplianceStatus: {
    id: 'softwareComplianceStatus.id',
    policyId: 'softwareComplianceStatus.policyId',
    deviceId: 'softwareComplianceStatus.deviceId',
    status: 'softwareComplianceStatus.status',
    violations: 'softwareComplianceStatus.violations',
    lastChecked: 'softwareComplianceStatus.lastChecked',
    remediationStatus: 'softwareComplianceStatus.remediationStatus',
    lastRemediationAttempt: 'softwareComplianceStatus.lastRemediationAttempt',
    installRemediationStatus: 'softwareComplianceStatus.install_remediation_status',
    lastInstallRemediationAttempt: 'softwareComplianceStatus.last_install_remediation_attempt',
    installRemediationAttempts: 'softwareComplianceStatus.install_remediation_attempts',
  },
  softwarePolicies: { id: 'id', orgId: 'orgId', partnerId: 'partnerId', mode: 'mode', name: 'name', isActive: 'isActive', updatedAt: 'updatedAt' },
  configPolicyFeatureLinks: { id: 'configPolicyFeatureLinks.id', configPolicyId: 'configPolicyFeatureLinks.configPolicyId' },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../jobs/softwareComplianceWorker', () => ({
  scheduleSoftwareComplianceCheck: vi.fn(),
}));

vi.mock('../jobs/softwareRemediationWorker', () => ({
  scheduleSoftwareRemediation: vi.fn(async () => 1),
}));

vi.mock('../services/softwarePolicyService', () => ({
  normalizeSoftwarePolicyRules: (r: any) => ({
    software: r.software ?? [],
    executable: r.executable,
    allowUnknown: r.allowUnknown,
  }),
  recordSoftwarePolicyAudit: vi.fn(async () => undefined),
  cleanupSoftwarePolicyElevations: vi.fn(async () => 0), markPolicyOutOfForce: vi.fn(async () => undefined),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_WRITE: { resource: 'devices', action: 'write' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
  },
  // Faithful to the real implementation: unrestricted callers (no
  // allowedSiteIds) always pass; otherwise the site must be in the allowlist.
  canAccessSite: (perms: any, siteId: string) =>
    !perms?.allowedSiteIds || perms.allowedSiteIds.includes(siteId),
}));

// Which devices a policy covers now is the compliance resolver's (integration
// covered). Here it covers whatever the route asks about, or the two fixture
// devices for the implicit path, unless a test narrows it.
const remediationCoveredDeviceIds = vi.hoisted(() => vi.fn<(policyId: string, restrictTo?: readonly string[]) => Promise<string[]>>());
// #15436: what the last pass found on each device. One title each, unless a test says otherwise.
const remediationTitlesByDevice = vi.hoisted(() => vi.fn<(policyId: string, deviceIds: readonly string[]) => Promise<Map<string, unknown[]>>>());
// #15438: nothing is managed here (softwareManagedTitles.integration.test.ts covers it).
vi.mock('../services/softwareManagedTitles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwareManagedTitles')>()),
  managedSoftwareOnDevices: vi.fn(async () => new Map()),
}));
vi.mock('../services/softwarePolicyRemediationPreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwarePolicyRemediationPreview')>()),
  remediationCoveredDeviceIds,
  remediationTitlesByDevice,
}));

import {
  executableRuleSchema,
  resolveOrgIdForWrite,
  softwarePoliciesRoutes,
  softwareRulesSchema,
} from './softwarePolicies';
import { cleanupSoftwarePolicyElevations, normalizeSoftwarePolicyRules } from '../services/softwarePolicyService';
import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { scheduleSoftwareComplianceCheck } from '../jobs/softwareComplianceWorker';
import { scheduleSoftwareRemediation } from '../jobs/softwareRemediationWorker';

// A policy lookup result that can be awaited directly or through the PATCH
// handler's `.for('update')` row lock.
function lockableRows<T>(rows: T[]) {
  return Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) });
}

function makeOrgAuth(orgId: string): AuthContext {
  return {
    scope: 'organization',
    orgId,
    canAccessOrg: (id: string) => id === orgId,
    orgCondition: () => null,
    user: { id: 'user-1' },
    accessibleOrgIds: [orgId],
  } as unknown as AuthContext;
}

function makePartnerAuth(orgIds: string[]): AuthContext {
  return {
    scope: 'partner',
    orgId: undefined,
    canAccessOrg: (id: string) => orgIds.includes(id),
    orgCondition: () => null,
    user: { id: 'user-1' },
    accessibleOrgIds: orgIds,
  } as unknown as AuthContext;
}

describe('resolveOrgIdForWrite', () => {
  it('org-scope token cannot write to a different org', () => {
    const auth = makeOrgAuth('org-A');
    const result = resolveOrgIdForWrite(auth, 'org-B');
    expect(result.error).toBeDefined();
    expect(result.orgId).toBeUndefined();
  });

  it('org-scope token can write to its own org', () => {
    const auth = makeOrgAuth('org-A');
    const result = resolveOrgIdForWrite(auth, 'org-A');
    expect(result.orgId).toBe('org-A');
    expect(result.error).toBeUndefined();
  });

  it('org-scope token uses its own org when no requestedOrgId', () => {
    const auth = makeOrgAuth('org-A');
    const result = resolveOrgIdForWrite(auth);
    expect(result.orgId).toBe('org-A');
  });

  it('partner-scope token denied for inaccessible org', () => {
    const auth = makePartnerAuth(['org-A', 'org-B']);
    const result = resolveOrgIdForWrite(auth, 'org-C');
    expect(result.error).toBeDefined();
  });

  it('partner-scope token allowed for accessible org', () => {
    const auth = makePartnerAuth(['org-A', 'org-B']);
    const result = resolveOrgIdForWrite(auth, 'org-B');
    expect(result.orgId).toBe('org-B');
  });
});

describe('executableRuleSchema', () => {
  it('accepts a fully-populated executable rule', () => {
    const parsed = executableRuleSchema.parse({
      name: 'Adobe Reader',
      sha256: 'a'.repeat(64),
      signer: 'Adobe Inc.',
      publisher: 'Adobe Systems Incorporated',
      pathGlob: 'C:\\Program Files\\Adobe\\**\\*.exe',
    });
    expect(parsed.name).toBe('Adobe Reader');
  });

  it('rejects sha256 that is not 64 hex chars', () => {
    expect(() => executableRuleSchema.parse({ name: 'X', sha256: 'not-a-hash' })).toThrow();
    expect(() => executableRuleSchema.parse({ name: 'X', sha256: 'a'.repeat(63) })).toThrow();
  });

  it('accepts uppercase sha256 (case-insensitive regex)', () => {
    expect(() => executableRuleSchema.parse({ name: 'X', sha256: 'A'.repeat(64) })).not.toThrow();
  });

  it('enforces caps on signer / publisher / pathGlob', () => {
    expect(() => executableRuleSchema.parse({ name: 'X', signer: 'a'.repeat(256) })).toThrow();
    expect(() => executableRuleSchema.parse({ name: 'X', publisher: 'a'.repeat(256) })).toThrow();
    expect(() => executableRuleSchema.parse({ name: 'X', pathGlob: 'a'.repeat(501) })).toThrow();
  });
});

describe('softwareRulesSchema — PAM-only / inventory-only / mixed', () => {
  it('accepts a PAM-only policy (executable[] populated, no software[])', () => {
    const parsed = softwareRulesSchema.parse({
      executable: [{ name: 'Adobe Reader', sha256: 'a'.repeat(64) }],
    });
    expect(parsed.executable).toHaveLength(1);
    expect(parsed.software).toBeUndefined();
  });

  it('accepts an inventory-only policy', () => {
    const parsed = softwareRulesSchema.parse({
      software: [{ name: 'Firefox' }],
    });
    expect(parsed.software).toHaveLength(1);
    expect(parsed.executable).toBeUndefined();
  });

  it('accepts a mixed policy', () => {
    const parsed = softwareRulesSchema.parse({
      software: [{ name: 'Firefox' }],
      executable: [{ name: 'Adobe', sha256: 'a'.repeat(64) }],
    });
    expect(parsed.software).toHaveLength(1);
    expect(parsed.executable).toHaveLength(1);
  });

  it('rejects a policy with neither software[] nor executable[]', () => {
    expect(() => softwareRulesSchema.parse({})).toThrow();
    expect(() => softwareRulesSchema.parse({ software: [], executable: [] })).toThrow();
  });

  it('PAM-only payload round-trips through validator + normalizer without losing executable[]', () => {
    // This is the regression Todd flagged: the previous schema stripped
    // `executable` because it was not defined on the Zod object. The
    // PAM bridge then loaded policies whose `executable[]` was always
    // undefined → always {match: null} in production.
    const payload = {
      executable: [{ name: 'Adobe Reader', sha256: 'a'.repeat(64), signer: 'Adobe Inc.' }],
    };
    const validated = softwareRulesSchema.parse(payload);
    const normalized = normalizeSoftwarePolicyRules(validated);
    expect(normalized.executable).toBeDefined();
    expect(normalized.executable).toHaveLength(1);
    expect(normalized.executable?.[0]?.name).toBe('Adobe Reader');
    expect(normalized.executable?.[0]?.sha256).toBe('a'.repeat(64));
    expect(normalized.executable?.[0]?.signer).toBe('Adobe Inc.');
    expect(normalized.software).toEqual([]);
  });
});

// ───────────────── POST /:id/remediate — site scope ─────────────────
// A site-restricted org user (permissions.allowedSiteIds set) triggers
// remediation actions ON target devices. Site is an app-layer-only authz
// axis — Postgres RLS does NOT defend it — so a site-restricted caller must
// not remediate devices in sites outside their allowlist, whether named
// explicitly via body.deviceIds or selected implicitly from violations.
describe('POST /:id/remediate — site scope', () => {
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const POLICY_ID = '22222222-2222-2222-2222-222222222222';
  const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
  const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';
  const DEVICE_ALLOWED = '33333333-3333-3333-3333-333333333333';
  const DEVICE_DENIED = '55555555-5555-5555-5555-555555555555';
  const ZOOM = { name: 'Zoom', vendor: 'Zoom Inc', version: '5.1' };
  const STEAM = { name: 'Steam', vendor: null, version: null };

  let app: Hono;

  function setAuth(allowedSiteIds?: string[]) {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      if (allowedSiteIds) c.set('permissions', { allowedSiteIds });
      return next();
    });
  }

  // Mocks the policy lookup that getPolicyWithAccess runs first.
  function mockPolicyLookup() {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            { id: POLICY_ID, orgId: ORG_ID, mode: 'blocklist', name: 'Block X' },
          ]),
        }),
      }),
    } as any);
  }

  // Mocks the lock on the policy row, the last select before the jobs are queued.
  function mockPolicyLock() {
    const lock = vi.fn().mockResolvedValue([{ id: POLICY_ID }]);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: lock }) }) }),
    } as any);
    return lock;
  }

  // Mocks the site-resolution select (org devices) that a restricted caller
  // runs after the policy lookup: db.select({id, siteId}).from(devices).where(...)
  function mockSiteResolution(rows: Array<{ id: string; siteId: string | null }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    } as any);
  }

  // Mocks the explicit-deviceIds resolution select:
  // db.select({id}).from(devices).where(...)
  function mockExplicitDeviceSelect(rows: Array<{ id: string }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    } as any);
  }

  // Mocks the implicit violations select:
  // db.select({deviceId, hostname, violations}).from(softwareComplianceStatus).innerJoin(devices).where(...).orderBy(...).limit(...).offset(...)
  function mockViolationsSelect(rows: Array<{ deviceId: string }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: () => ({ limit: () => ({ offset: async () => rows.map((row) => ({ hostname: 'pc', violations: [{ type: 'unauthorized', software: ZOOM }], ...row })) }) }),
          }),
        }),
      }),
    } as any);
  }

  // The compliance-status UPDATE the route runs after scheduling.
  function mockComplianceUpdate() {
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(scheduleSoftwareRemediation).mockResolvedValue(1 as any);
    remediationCoveredDeviceIds.mockImplementation(async (_policyId, restrictTo) =>
      restrictTo ? [...restrictTo] : [DEVICE_ALLOWED, DEVICE_DENIED]);
    remediationTitlesByDevice.mockImplementation(async (_policyId, deviceIds) => new Map(deviceIds.map((id) => [id, [ZOOM]])));
    mockComplianceUpdate();
    app = new Hono();
    app.route('/software-policies', softwarePoliciesRoutes);
  });

  it('schedules only the explicitly named devices the policy covers, and counts the rest as notCovered', async () => {
    setAuth();
    mockPolicyLookup();
    // Both devices are in the caller's org; the policy covers one of them.
    mockExplicitDeviceSelect([{ id: DEVICE_ALLOWED }, { id: DEVICE_DENIED }]);
    remediationCoveredDeviceIds.mockImplementation(async (_policyId, restrictTo) =>
      (restrictTo ?? []).filter((id) => id === DEVICE_ALLOWED));
    mockPolicyLock();

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [DEVICE_ALLOWED, DEVICE_DENIED] }),
    });

    expect(res.status).toBe(200);
    expect(remediationCoveredDeviceIds).toHaveBeenCalledWith(POLICY_ID, [DEVICE_ALLOWED, DEVICE_DENIED]);
    expect(vi.mocked(scheduleSoftwareRemediation)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduleSoftwareRemediation).mock.calls[0]![1]).toEqual([DEVICE_ALLOWED]);
    expect(await res.json()).toMatchObject({ deviceIds: [DEVICE_ALLOWED], notCovered: 1 });
  });

  it('denies the batch when an explicit deviceId is outside the caller site allowlist (403)', async () => {
    setAuth([SITE_ALLOWED]);
    mockPolicyLookup();
    // Site resolution: only DEVICE_ALLOWED is in-scope.
    mockSiteResolution([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [DEVICE_ALLOWED, DEVICE_DENIED] }),
    });

    expect(res.status).toBe(403);
    expect(vi.mocked(scheduleSoftwareRemediation)).not.toHaveBeenCalled();
  });

  it('narrows implicit remediation to in-scope devices for a restricted caller', async () => {
    setAuth([SITE_ALLOWED]);
    mockPolicyLookup();
    mockSiteResolution([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);
    // Implicit violations query — the route must have narrowed it to in-scope
    // devices, so only DEVICE_ALLOWED comes back.
    mockViolationsSelect([{ deviceId: DEVICE_ALLOWED }]);
    mockPolicyLock();

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(scheduleSoftwareRemediation)).toHaveBeenCalledTimes(1);
    const targeted = vi.mocked(scheduleSoftwareRemediation).mock.calls[0]![1];
    expect(targeted).toEqual([DEVICE_ALLOWED]);
    expect(targeted).not.toContain(DEVICE_DENIED);
  });

  it('allows an explicit in-scope deviceId for a restricted caller', async () => {
    setAuth([SITE_ALLOWED]);
    mockPolicyLookup();
    mockSiteResolution([{ id: DEVICE_ALLOWED, siteId: SITE_ALLOWED }]);
    mockExplicitDeviceSelect([{ id: DEVICE_ALLOWED }]);
    mockPolicyLock();

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [DEVICE_ALLOWED] }),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(scheduleSoftwareRemediation)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scheduleSoftwareRemediation).mock.calls[0]![1]).toEqual([DEVICE_ALLOWED]);
  });

  it('does not narrow for an unrestricted caller (no allowedSiteIds)', async () => {
    // No permissions set — NO site-resolution select runs; only the policy
    // lookup + the implicit violations query.
    setAuth();
    mockPolicyLookup();
    mockViolationsSelect([{ deviceId: DEVICE_ALLOWED }, { deviceId: DEVICE_DENIED }]);
    mockPolicyLock();

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(scheduleSoftwareRemediation)).toHaveBeenCalledTimes(1);
    const targeted = vi.mocked(scheduleSoftwareRemediation).mock.calls[0]![1];
    expect(targeted).toEqual(expect.arrayContaining([DEVICE_ALLOWED, DEVICE_DENIED]));
  });

  // #3543: the worker re-checks the policy's uninstall arming and skips jobs it
  // did not authorise. This route stays an explicit operator override, so it
  // must stamp `trigger: 'manual'` — server-side, never from the request body —
  // together with the requester's id for the audit trail.
  it('stamps the manual trigger and the requesting user, ignoring any body-supplied trigger', async () => {
    setAuth();
    mockPolicyLookup();
    mockViolationsSelect([{ deviceId: DEVICE_ALLOWED }]);
    mockPolicyLock();

    const res = await app.request(`/software-policies/${POLICY_ID}/remediate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // A caller trying to steer the trigger must have no effect either way.
      body: JSON.stringify({ trigger: 'auto', requestedByUserId: 'someone-else' }),
    });

    expect(res.status).toBe(200);
    const options = vi.mocked(scheduleSoftwareRemediation).mock.calls[0]![2];
    expect(options).toEqual({ trigger: 'manual', requestedByUserId: 'user-123', titles: new Map([[DEVICE_ALLOWED, [ZOOM]]]) });
  });

  // ── #15436: the order holds the titles that the person saw ──
  const post = (body: unknown) => app.request(`/software-policies/${POLICY_ID}/remediate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  /** An unrestricted caller who may reach these devices. */
  function reach(...ids: string[]) {
    setAuth();
    mockPolicyLookup();
    mockExplicitDeviceSelect(ids.map((id) => ({ id })));
    mockPolicyLock();
  }
  const ordered = () => {
    const [, deviceIds, options] = vi.mocked(scheduleSoftwareRemediation).mock.calls[0]! as any[];
    return { deviceIds, titles: Object.fromEntries(options.titles) };
  };

  it('stores the confirmed titles per device', async () => {
    reach(DEVICE_ALLOWED, DEVICE_DENIED);
    remediationTitlesByDevice.mockResolvedValue(new Map([[DEVICE_ALLOWED, [ZOOM, STEAM]], [DEVICE_DENIED, [ZOOM, STEAM]]]));
    const res = await post({ targets: [
      { deviceId: DEVICE_ALLOWED, titles: [ZOOM] },
      { deviceId: DEVICE_DENIED, titles: [{ name: 'STEAM ', vendor: '', version: null }] },
    ] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(ordered()).toEqual({ deviceIds: [DEVICE_ALLOWED, DEVICE_DENIED], titles: { [DEVICE_ALLOWED]: [ZOOM], [DEVICE_DENIED]: [STEAM] } });
    expect(await res.json()).toMatchObject({ titleCount: 2, droppedTitles: 0, withoutTitles: 0 });
  });

  it('a title that is no finding of the device is dropped, and the answer counts it', async () => {
    reach(DEVICE_ALLOWED);
    const res = await post({ targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM, STEAM, { ...ZOOM, version: '6' }] }] });
    expect(ordered().titles).toEqual({ [DEVICE_ALLOWED]: [ZOOM] });
    expect(await res.json()).toMatchObject({ titleCount: 1, droppedTitles: 2 });
  });

  it('an empty list for one device removes nothing there: no order for it', async () => {
    reach(DEVICE_ALLOWED, DEVICE_DENIED);
    const res = await post({ targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }, { deviceId: DEVICE_DENIED, titles: [] }] });
    expect(ordered()).toEqual({ deviceIds: [DEVICE_ALLOWED], titles: { [DEVICE_ALLOWED]: [ZOOM] } });
    expect(await res.json()).toMatchObject({ deviceIds: [DEVICE_ALLOWED], withoutTitles: 1 });
  });

  it('an order in which nothing is left queues nothing and says so', async () => {
    reach(DEVICE_ALLOWED);
    const res = await post({ targets: [{ deviceId: DEVICE_ALLOWED, titles: [STEAM] }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ queued: 0, droppedTitles: 1, withoutTitles: 1 });
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('deviceIds alone stores the findings of now', async () => {
    reach(DEVICE_ALLOWED);
    remediationTitlesByDevice.mockResolvedValue(new Map([[DEVICE_ALLOWED, [ZOOM, STEAM]]]));
    expect((await post({ deviceIds: [DEVICE_ALLOWED] })).status).toBe(200);
    expect(ordered().titles).toEqual({ [DEVICE_ALLOWED]: [ZOOM, STEAM] });
  });

  it('reads the findings after the policy is locked', async () => {
    setAuth();
    mockPolicyLookup();
    mockExplicitDeviceSelect([{ id: DEVICE_ALLOWED }]);
    const lock = mockPolicyLock();
    await post({ deviceIds: [DEVICE_ALLOWED] });
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(remediationTitlesByDevice.mock.invocationCallOrder[0]!);
  });

  it('targets and deviceIds that differ are refused', async () => {
    setAuth();
    for (const deviceIds of [[DEVICE_DENIED], [DEVICE_ALLOWED, DEVICE_DENIED]]) {
      mockPolicyLookup();
      const res = await post({ deviceIds, targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }] });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/same devices/);
    }
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });

  it('targets and deviceIds with the same devices are accepted, whatever the order and the case', async () => {
    reach(DEVICE_ALLOWED, 'abcdefab-5555-4555-8555-555555555555');
    const res = await post({
      deviceIds: ['abcdefab-5555-4555-8555-555555555555', DEVICE_ALLOWED],
      targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }, { deviceId: 'ABCDEFAB-5555-4555-8555-555555555555', titles: [ZOOM] }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(ordered().deviceIds).toHaveLength(2);
  });

  it.each([
    ['no device', { targets: [] }],
    ['null', { targets: null }],
    ['a device twice', { targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }, { deviceId: DEVICE_ALLOWED, titles: [STEAM] }] }],
    ['a device without a list', { targets: [{ deviceId: DEVICE_ALLOWED }] }],
    ['a title without a vendor field', { targets: [{ deviceId: DEVICE_ALLOWED, titles: [{ name: 'Zoom', version: '5.1' }] }] }],
  ])('refuses targets with %s, and does not read it as "all"', async (_case, body) => {
    setAuth();
    mockPolicyLookup();
    expect((await post(body)).status).toBe(400);
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });

  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const many = (devices: number, titles: number) => Array.from({ length: devices }, (_, d) => ({
    deviceId: uuid(d), titles: Array.from({ length: titles }, (_unused, n) => ({ ...ZOOM, name: `App ${n}` })),
  }));
  it.each([
    ['500 devices', many(500, 1), many(501, 1)],
    ['1,000 titles per device', many(1, 1000), many(1, 1001)],
    ['20,000 titles per request', many(500, 40), [...many(499, 40), { ...many(500, 41)[499]! }]],
  ])('accepts %s and refuses one more', async (_case, at, over) => {
    reach(...at.map((target) => target.deviceId));
    remediationTitlesByDevice.mockResolvedValue(new Map(at.map((target) => [target.deviceId, target.titles])));
    const res = await post({ targets: at });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json()).titleCount).toBe(at.reduce((sum, target) => sum + target.titles.length, 0));
    vi.mocked(scheduleSoftwareRemediation).mockClear();
    mockPolicyLookup();
    expect((await post({ targets: over })).status).toBe(400);
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });

  it('one device outside the sites refuses all', async () => {
    setAuth([SITE_ALLOWED]);
    mockPolicyLookup();
    mockSiteResolution([{ id: DEVICE_ALLOWED, siteId: SITE_ALLOWED }, { id: DEVICE_DENIED, siteId: SITE_DENIED }]);
    const res = await post({ targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }, { deviceId: DEVICE_DENIED, titles: [ZOOM] }] });
    expect(res.status).toBe(403);
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });

  it('one device that the caller cannot reach refuses all', async () => {
    setAuth();
    mockPolicyLookup();
    mockExplicitDeviceSelect([{ id: DEVICE_ALLOWED }]);
    const res = await post({ targets: [{ deviceId: DEVICE_ALLOWED, titles: [ZOOM] }, { deviceId: DEVICE_DENIED, titles: [ZOOM] }] });
    expect(res.status).toBe(403);
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });
});

// ───────────────── POST /:id/check — authorization scope ─────────────────
// Compliance evaluation can automatically enqueue uninstall work. The route
// must therefore resolve the same org/site/partner-wide boundary as remediate
// before it hands a job to the system-scoped worker.
describe('POST /:id/check — authorization scope', () => {
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const PARTNER_ID = '99999999-9999-4999-8999-999999999999';
  const POLICY_ID = '22222222-2222-2222-2222-222222222222';
  const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
  const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';
  const DEVICE_ALLOWED = '33333333-3333-3333-3333-333333333333';
  const DEVICE_DENIED = '55555555-5555-5555-5555-555555555555';

  let app: Hono;

  function setOrgAuth(allowedSiteIds?: string[]) {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: PARTNER_ID,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      if (allowedSiteIds) c.set('permissions', { allowedSiteIds });
      return next();
    });
  }

  function setPartnerAuth(partnerOrgAccess: 'all' | 'selected' | 'none') {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      return next();
    });
  }

  function mockPolicyLookup(orgId: string | null) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: POLICY_ID,
            orgId,
            partnerId: orgId === null ? PARTNER_ID : null,
            mode: 'blocklist',
            name: 'Block X',
          }]),
        }),
      }),
    } as any);
  }

  function mockDeviceRows(rows: Array<{ id: string; siteId?: string | null }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(scheduleSoftwareComplianceCheck).mockResolvedValue('job-1');
    app = new Hono();
    app.route('/software-policies', softwarePoliciesRoutes);
  });

  afterEach(() => {
    vi.mocked(db.select).mockReset();
  });

  it('narrows an omitted device list to the caller site allowlist', async () => {
    setOrgAuth([SITE_ALLOWED]);
    mockPolicyLookup(ORG_ID);
    mockDeviceRows([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(scheduleSoftwareComplianceCheck).toHaveBeenCalledWith(POLICY_ID, [DEVICE_ALLOWED], undefined, { waitForQueue: true });
  });

  it('denies an explicit device batch containing a denied site before queueing', async () => {
    setOrgAuth([SITE_ALLOWED]);
    mockPolicyLookup(ORG_ID);
    mockDeviceRows([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [DEVICE_ALLOWED, DEVICE_DENIED] }),
    });

    expect(res.status).toBe(403);
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('does not queue an all-devices check when a restricted caller has no allowed devices', async () => {
    setOrgAuth([SITE_ALLOWED]);
    mockPolicyLookup(ORG_ID);
    mockDeviceRows([{ id: DEVICE_DENIED, siteId: SITE_DENIED }]);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('denies explicit devices outside the caller organization scope', async () => {
    setOrgAuth();
    mockPolicyLookup(ORG_ID);
    // The org-scoped device query resolves only the in-org target.
    mockDeviceRows([{ id: DEVICE_ALLOWED }]);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [DEVICE_ALLOWED, DEVICE_DENIED] }),
    });

    expect(res.status).toBe(403);
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('denies a partner-wide check to selected-org partner access before queueing', async () => {
    setPartnerAuth('selected');
    mockPolicyLookup(null);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(403);
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('allows a partner-wide check for full partner access', async () => {
    setPartnerAuth('all');
    mockPolicyLookup(null);

    const res = await app.request(`/software-policies/${POLICY_ID}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(scheduleSoftwareComplianceCheck).toHaveBeenCalledWith(POLICY_ID, undefined, undefined, { waitForQueue: true });
  });
});

// ───────────────── GET /violations — site scope ─────────────────
describe('GET /violations — site scope', () => {
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
  const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';
  const DEVICE_ALLOWED = '33333333-3333-3333-3333-333333333333';
  const DEVICE_DENIED = '55555555-5555-5555-5555-555555555555';

  let app: Hono;

  function dumpSql(value: unknown, seen = new WeakSet<object>()): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'function') return '';
    if (typeof value !== 'object') return String(value);
    if (seen.has(value)) return '';
    seen.add(value);

    const parts: string[] = [value.constructor?.name ?? 'Object'];
    for (const key of Reflect.ownKeys(value)) {
      const prop = (value as Record<PropertyKey, unknown>)[key];
      parts.push(String(key), dumpSql(prop, seen));
    }
    return parts.join(' ');
  }

  function setAuth(allowedSiteIds?: string[]) {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      if (allowedSiteIds) c.set('permissions', { allowedSiteIds });
      return next();
    });
  }

  function mockSiteResolution(rows: Array<{ id: string; siteId: string | null }>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    } as any);
  }

  function mockViolationsSelect(rows: any[], whereArgs: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn((where) => {
            whereArgs.push(where);
            return {
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(rows),
              }),
            };
          }),
        }),
      }),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    setAuth();
    app = new Hono();
    app.route('/software-policies', softwarePoliciesRoutes);
  });

  it.each([
    { status: 'gave_up', attemptedAt: new Date('2026-09-15T12:00:00Z'), attempts: 3 },
    { status: 'none', attemptedAt: null, attempts: 0 },
    { status: null, attemptedAt: null, attempts: 0 },
  ])('returns install remediation fields on the wire ($status)', async ({ status, attemptedAt, attempts }) => {
    const storedRow: Record<string, unknown> = {
      'softwareComplianceStatus.remediationStatus': 'failed',
      'softwareComplianceStatus.install_remediation_status': status,
      'softwareComplianceStatus.last_install_remediation_attempt': attemptedAt,
      'softwareComplianceStatus.install_remediation_attempts': attempts,
    };
    // Honor the route's projection so an omitted or incorrectly mapped column
    // cannot pass merely because the mock returned a pre-shaped response.
    vi.mocked(db.select).mockImplementationOnce((projection: any) => ({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                device: { id: DEVICE_ALLOWED },
                compliance: Object.fromEntries(
                  Object.entries(projection.compliance).map(([key, column]) => [key, storedRow[String(column)]])
                ),
              }]),
            }),
          }),
        }),
      }),
    }) as any);

    const res = await app.request('/software-policies/violations', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [{
        device: { id: DEVICE_ALLOWED },
        compliance: {
          remediationStatus: 'failed',
          installRemediationStatus: status,
          lastInstallRemediationAttempt: attemptedAt?.toISOString() ?? null,
          installRemediationAttempts: attempts,
        },
      }],
      total: 1,
    });
  });

  it('returns 403 when an explicit deviceId is outside the caller site allowlist', async () => {
    setAuth([SITE_ALLOWED]);
    mockSiteResolution([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);

    const res = await app.request(`/software-policies/violations?deviceId=${DEVICE_DENIED}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
  });

  it('narrows violation list reads to allowed sites for a restricted caller', async () => {
    setAuth([SITE_ALLOWED]);
    mockSiteResolution([
      { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
      { id: DEVICE_DENIED, siteId: SITE_DENIED },
    ]);
    const whereArgs: unknown[] = [];
    mockViolationsSelect([
      {
        device: { id: DEVICE_ALLOWED, hostname: 'allowed-device' },
        compliance: { id: 'compliance-1', status: 'violation' },
      },
    ], whereArgs);

    const res = await app.request('/software-policies/violations', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).total).toBe(1);
    expect(whereArgs).toHaveLength(1);
    const rendered = dumpSql(whereArgs[0]);
    expect(rendered).toContain('devices.siteId');
    expect(rendered).toContain(SITE_ALLOWED);
    expect(rendered).not.toContain(SITE_DENIED);
  });

  it('selects the device display name next to the hostname from the joined devices row (#14589)', async () => {
    mockViolationsSelect([
      { device: { id: DEVICE_ALLOWED, hostname: 'allowed-device', displayName: 'Front desk' }, compliance: { id: 'compliance-1' } },
    ], []);

    const res = await app.request('/software-policies/violations', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const fields = vi.mocked(db.select).mock.calls.at(-1)![0] as { device: Record<string, unknown> };
    expect(fields.device.hostname).toBe('devices.hostname');
    expect(fields.device.displayName).toBe('devices.displayName');
  });

  it('keeps unrestricted violation reads unchanged with no site predicate', async () => {
    const whereArgs: unknown[] = [];
    mockViolationsSelect([
      { device: { id: DEVICE_ALLOWED }, compliance: { id: 'compliance-1' } },
      { device: { id: DEVICE_DENIED }, compliance: { id: 'compliance-2' } },
    ], whereArgs);

    const res = await app.request('/software-policies/violations', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).total).toBe(2);
    expect(whereArgs).toHaveLength(1);
    expect(dumpSql(whereArgs[0])).not.toContain('devices.siteId');
  });
});

// ============================================================
// Partner-wide ownership (#2126, epic #2135)
// ============================================================

describe('partner-wide software policies (#2126)', () => {
  const PARTNER_ID = '99999999-9999-4999-8999-999999999999';
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const POLICY_ID = '22222222-2222-2222-2222-222222222222';

  let app: Hono;

  function setPartnerAuth(partnerOrgAccess?: 'all' | 'selected' | 'none') {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      return next();
    });
  }

  function mockPartnerPolicyLookup() {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue(lockableRows([
            { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, mode: 'blocklist', name: 'Partner template' },
          ])),
        }),
      }),
    } as any);
  }

  const CREATE_BODY = {
    ownerScope: 'partner',
    name: 'Fleet blocklist',
    mode: 'blocklist',
    rules: { software: [{ name: 'BitTorrent' }] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/', softwarePoliciesRoutes);
  });

  it('creates a partner-wide policy (org NULL, partner from token) for a full partner admin', async () => {
    setPartnerAuth('all');
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Fleet blocklist', mode: 'blocklist', enforceMode: false },
      ]),
    });
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CREATE_BODY),
    });

    expect(res.status).toBe(201);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: null, partnerId: PARTNER_ID })
    );
  });

  it('denies partner-wide create without full partner org access (orgAccess selected)', async () => {
    setPartnerAuth('selected');

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CREATE_BODY),
    });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/full partner org access/);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('denies partner-wide create for an org-scope caller (no partner)', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123' },
      });
      return next();
    });

    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CREATE_BODY),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('denies PATCH on a partner-wide policy without the partner-wide capability', async () => {
    setPartnerAuth('selected');
    mockPartnerPolicyLookup();

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/full partner org access/);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('denies DELETE on a partner-wide policy without the partner-wide capability', async () => {
    setPartnerAuth('none');
    mockPartnerPolicyLookup();

    const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/full partner org access/);
  });

  it('allows PATCH on a partner-wide policy for a full partner admin', async () => {
    setPartnerAuth('all');
    mockPartnerPolicyLookup();
    const updateChain: any = {
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { id: POLICY_ID, orgId: null, partnerId: PARTNER_ID, name: 'Renamed', mode: 'blocklist' },
          ]),
        }),
      }),
    };
    const tx = { update: vi.fn().mockReturnValue(updateChain) };
    vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(tx));

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed' }),
    });

    expect(res.status).toBe(200);
    expect(tx.update).toHaveBeenCalled();
  });

  // W04-D15 (#6758) moved cleanupSoftwarePolicyElevations into
  // softwarePolicyService; pin that DELETE still calls it inside its tx.
  it('DELETE revokes the elevations the policy minted, inside the delete transaction', async () => {
    setPartnerAuth('all');
    mockPartnerPolicyLookup();
    const whereResolved = { where: vi.fn().mockResolvedValue([]) };
    const tx = {
      update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue(whereResolved) }),
      execute: vi.fn(async () => []),
      delete: vi.fn().mockReturnValue(whereResolved),
    };
    vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(tx));

    const res = await app.request(`/${POLICY_ID}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(cleanupSoftwarePolicyElevations).toHaveBeenCalledWith(tx, POLICY_ID);
  });
});

// ───────────── managed (security_agents) policies are read-only (#6960) ─────────────
describe('software policies generated from a security_agents link are read-only (#6960)', () => {
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const POLICY_ID = '22222222-2222-2222-2222-222222222222';
  const LINK_ID = '44444444-4444-4444-4444-444444444444';
  const CONFIG_POLICY_ID = '66666666-6666-6666-6666-666666666666';

  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
      return next();
    });
    app = new Hono();
    app.route('/software-policies', softwarePoliciesRoutes);
  });

  function mockManagedPolicyThenLink() {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue(lockableRows([{
              id: POLICY_ID, orgId: ORG_ID, partnerId: null, mode: 'allowlist', name: 'Security agents',
              enforceMode: true, remediationOptions: { autoInstall: true, autoUninstall: false },
              rules: { software: [], allowUnknown: true }, isActive: true, managedByLinkId: LINK_ID,
            }])),
          }),
        }),
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ configPolicyId: CONFIG_POLICY_ID }]),
          }),
        }),
      } as any);
  }

  const cases: Array<[string, string, string, unknown]> = [
    ['PATCH', 'PATCH', `/software-policies/${POLICY_ID}`, { name: 'Renamed' }],
    ['DELETE', 'DELETE', `/software-policies/${POLICY_ID}`, undefined],
    ['manual remediation', 'POST', `/software-policies/${POLICY_ID}/remediate`, {}],
  ];

  it.each(cases)('%s → 409 pointing at the owning config policy, nothing written or queued', async (_n, method, path, body) => {
    mockManagedPolicyThenLink();
    const res = await app.request(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'managed_software_policy_read_only',
      configPolicyId: CONFIG_POLICY_ID,
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(scheduleSoftwareRemediation).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/software-policies', { name: 'X', mode: 'allowlist', rules: { software: [{ name: 'A' }] }, managedByLinkId: LINK_ID }],
    ['PATCH', `/software-policies/${POLICY_ID}`, { name: 'X', managedByLinkId: LINK_ID }],
  ])('%s with a caller-supplied managedByLinkId → 400 before any lookup', async (method, path, body) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/managedByLinkId/);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ───────────── permittedOnly is an allowlist-only rule key (#7947) ─────────────

describe('permittedOnly rule key is allowlist-only (#7947)', () => {
  const PARTNER_ID = '99999999-9999-4999-8999-999999999999';
  const ORG_ID = '11111111-1111-1111-1111-111111111111';
  const POLICY_ID = '22222222-2222-2222-2222-222222222222';

  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.transaction).mockReset();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        partnerOrgAccess: 'all',
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: () => undefined,
        user: { id: 'user-123', email: 'test@example.com' },
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
      return next();
    });
    app = new Hono();
    app.route('/', softwarePoliciesRoutes);
  });

  function mockStoredPolicy(row: Record<string, unknown>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue(lockableRows([{
            id: POLICY_ID, partnerId: null, name: 'Default Allowlist', isActive: true,
            enforceMode: false, remediationOptions: null, managedByLinkId: null,
            ...row,
          }])),
        }),
      }),
    } as any);
  }

  function mockInsertEcho() {
    const insertValues = vi.fn((values: any) => ({
      returning: vi.fn().mockResolvedValue([{ id: POLICY_ID, ...values }]),
    }));
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);
    return insertValues;
  }

  it.each([
    ['partner-wide', { ownerScope: 'partner' }],
    ['org', { orgId: ORG_ID }],
  ])('create blocklist with permittedOnly is 400 SOFTWARE_RULE_KEY_MODE_MISMATCH (%s)', async (_shape, owner) => {
    const insertValues = mockInsertEcho();
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...owner,
        name: 'Fleet blocklist',
        mode: 'blocklist',
        rules: { software: [{ name: 'BitTorrent' }, { name: 'Zoom', permittedOnly: true }] },
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(body.issues).toEqual([{ index: 1, key: 'permittedOnly' }]);
    expect(typeof body.error).toBe('string');
    expect(insertValues).not.toHaveBeenCalled();
  });

  it('create audit with permittedOnly false is accepted (only a true value is mode-only)', async () => {
    const insertValues = mockInsertEcho();
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerScope: 'partner',
        name: 'Audit',
        mode: 'audit',
        rules: { software: [{ name: 'Zoom', permittedOnly: false }] },
      }),
    });
    expect(res.status).toBe(201);
    expect(insertValues).toHaveBeenCalled();
  });

  it('update mode to blocklist on a policy whose stored rules carry permittedOnly is 400', async () => {
    mockStoredPolicy({
      orgId: ORG_ID,
      mode: 'allowlist',
      rules: { software: [{ name: 'Chrome' }, { name: 'Zoom', permittedOnly: true }], allowUnknown: false },
    });

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'blocklist' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(body.issues).toEqual([{ index: 1, key: 'permittedOnly' }]);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('update rules with permittedOnly on a stored blocklist (no mode in body) is 400', async () => {
    mockStoredPolicy({
      orgId: null,
      partnerId: PARTNER_ID,
      mode: 'blocklist',
      rules: { software: [{ name: 'BitTorrent' }], allowUnknown: false },
    });

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: { software: [{ name: 'Zoom', permittedOnly: true }] } }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('a rename is not refused for a mode-only key already stored under another mode', async () => {
    mockStoredPolicy({
      orgId: ORG_ID,
      mode: 'blocklist',
      rules: { software: [{ name: 'Zoom', permittedOnly: true }], allowUnknown: false },
    });

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed' }),
    });

    expect(res.status).not.toBe(400);
    const body = await res.json().catch(() => ({}));
    expect(body.code).not.toBe('SOFTWARE_RULE_KEY_MODE_MISMATCH');
  });

  it('a saved allowlist keeps permittedOnly and literalName', async () => {
    const insertValues = mockInsertEcho();
    const res = await app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orgId: ORG_ID,
        name: 'Default Allowlist',
        mode: 'allowlist',
        rules: {
          software: [
            { name: 'Chrome' },
            { name: 'Zoom', permittedOnly: true },
            { name: 'Weird*Name', literalName: true },
          ],
        },
      }),
    });

    expect(res.status).toBe(201);
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'allowlist',
      rules: expect.objectContaining({
        software: [
          { name: 'Chrome' },
          { name: 'Zoom', permittedOnly: true },
          { name: 'Weird*Name', literalName: true },
        ],
      }),
    }));
  });

  it('an update that switches mode to allowlist with permittedOnly rules is saved with the flag', async () => {
    mockStoredPolicy({
      orgId: ORG_ID,
      mode: 'audit',
      rules: { software: [{ name: 'Chrome' }], allowUnknown: false },
    });
    const set = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: POLICY_ID }]) }),
    });
    const tx = { update: vi.fn().mockReturnValue({ set }) };
    vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(tx));

    const res = await app.request(`/${POLICY_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'allowlist', rules: { software: [{ name: 'Zoom', permittedOnly: true }] } }),
    });

    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'allowlist',
      rules: expect.objectContaining({ software: [{ name: 'Zoom', permittedOnly: true }] }),
    }));
  });
});
