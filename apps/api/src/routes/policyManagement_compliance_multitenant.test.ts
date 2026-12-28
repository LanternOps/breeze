import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { policyRoutes } from './policyManagement';

const POLICY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const POLICY_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const SCRIPT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AUTOMATION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SITE_ALLOWED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/policyEvaluationService', () => ({
  evaluatePolicy: vi.fn().mockResolvedValue({
    devicesEvaluated: 5,
    compliant: 3,
    nonCompliant: 2
  }),
  resolvePolicyRemediationAutomationId: vi.fn().mockResolvedValue(null)
}));

vi.mock('../utils/pagination', () => ({
  getPagination: vi.fn((query: { page?: string; limit?: string }) => {
    const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
    return { page, limit, offset: (page - 1) * limit };
  })
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  automationPolicies: {
    id: 'id',
    orgId: 'orgId',
    name: 'name',
    description: 'description',
    enabled: 'enabled',
    targets: 'targets',
    rules: 'rules',
    enforcement: 'enforcement',
    checkIntervalMinutes: 'checkIntervalMinutes',
    remediationScriptId: 'remediationScriptId',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt'
  },
  automationPolicyCompliance: {
    id: 'id',
    policyId: 'policyId',
    configPolicyId: 'configPolicyId',
    configItemName: 'configItemName',
    deviceId: 'deviceId',
    status: 'status',
    details: 'details',
    lastCheckedAt: 'lastCheckedAt',
    remediationAttempts: 'remediationAttempts',
    updatedAt: 'updatedAt'
  },
  configPolicyFeatureLinks: {
    id: 'id',
    configPolicyId: 'configPolicyId'
  },
  configPolicyEffectiveFeatureLinks: {
    id: 'id',
    configPolicyId: 'configPolicyId',
    sourcePolicyId: 'sourcePolicyId',
    inherited: 'inherited'
  },
  configPolicyComplianceRules: {
    id: 'id',
    featureLinkId: 'featureLinkId',
    name: 'name',
    enforcementLevel: 'enforcementLevel'
  },
  configurationPolicies: {
    id: 'id',
    orgId: 'orgId',
    name: 'name',
    status: 'status'
  },
  scripts: {
    id: 'id',
    name: 'name'
  },
  devices: {
    id: 'id',
    hostname: 'devices.hostname',
    displayName: 'devices.displayName',
    status: 'status',
    osType: 'osType',
    orgId: 'orgId',
    siteId: 'siteId'
  },
  automations: {
    id: 'id',
    orgId: 'orgId',
    enabled: 'enabled',
    runCount: 'runCount',
    lastRunAt: 'lastRunAt',
    updatedAt: 'updatedAt'
  },
  automationRuns: {
    id: 'id',
    status: 'status',
    startedAt: 'startedAt'
  }
}));

vi.mock('../middleware/auth', () => ({
  // Step-up MFA gate on privileged routes; not under test here.
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111'
    });
    const restrictedSite = c.req.header('x-restrict-site');
    if (restrictedSite) c.set('permissions', { allowedSiteIds: [restrictedSite] });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next())
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';

function makePolicy(overrides: Record<string, unknown> = {}) {
  return {
    id: POLICY_ID,
    orgId: ORG_ID,
    name: 'Test Policy',
    description: 'A test policy',
    enabled: true,
    targets: { targetType: 'all', targetIds: [] },
    rules: [{ type: 'required_software', softwareName: 'Chrome' }],
    enforcement: 'monitor',
    checkIntervalMinutes: 60,
    remediationScriptId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides
  };
}

function conditionText(value: unknown): string {
  return JSON.stringify(value, (_key, nested) =>
    typeof nested === 'function' ? '[function]' : nested
  );
}


describe('policyManagement routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID
      });
      const restrictedSite = c.req.header('x-restrict-site');
      if (restrictedSite) c.set('permissions', { allowedSiteIds: [restrictedSite] });
      return next();
    });
    app = new Hono();
    app.route('/policies', policyRoutes);
  });

  // ----------------------------------------------------------------
  // GET /:id/compliance (compliance.ts)
  // ----------------------------------------------------------------
  describe('GET /policies/:id/compliance', () => {
    it('should return compliance details for a legacy policy', async () => {
      const policy = makePolicy();
      vi.mocked(db.select)
        // getPolicyWithOrgCheck
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([policy])
            })
          })
        } as any)
        // count query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([{ status: 'compliant', count: 3 }]) })
          })
        } as any)
        // compliance rows
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue([
                      {
                        id: 'comp-1',
                        policyId: POLICY_ID,
                        configPolicyId: null,
                        configItemName: null,
                        deviceId: 'device-1',
                        status: 'compliant',
                        details: null,
                        lastCheckedAt: new Date('2026-01-01'),
                        remediationAttempts: 0,
                        updatedAt: new Date('2026-01-01'),
                        deviceHostname: 'host-1',
                        deviceStatus: 'online',
                        deviceOsType: 'windows'
                      }
                    ])
                  })
                })
              })
            })
          })
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.overall).toBeDefined();
      expect(body.policyName).toBe('Test Policy');
    });

    it('narrows legacy compliance rows and count to devices in the caller site allowlist', async () => {
      const policy = makePolicy();
      let countWhere: unknown;
      let rowsWhere: unknown;

      vi.mocked(db.select)
        // getPolicyWithOrgCheck
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([policy])
            })
          })
        } as any)
        // count query with device join
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                countWhere = condition;
                return { groupBy: vi.fn().mockResolvedValue([]) };
              })
            })
          })
        } as any)
        // compliance rows
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                rowsWhere = condition;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([])
                    })
                  })
                };
              })
            })
          })
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED }
      });

      expect(res.status).toBe(200);
      expect(conditionText(countWhere)).toContain('siteId');
      expect(conditionText(countWhere)).toContain(SITE_ALLOWED);
      expect(conditionText(rowsWhere)).toContain('siteId');
      expect(conditionText(rowsWhere)).toContain(SITE_ALLOWED);
    });

    it('narrows configuration policy compliance rows and count to devices in the caller site allowlist', async () => {
      let countWhere: unknown;
      let rowsWhere: unknown;

      vi.mocked(db.select)
        // getPolicyWithOrgCheck returns no legacy policy
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        // configuration policy lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: POLICY_ID,
                orgId: ORG_ID,
                name: 'Configuration Policy',
                status: 'active'
              }])
            })
          })
        } as any)
        // feature links
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ id: 'feature-link-1' }])
          })
        } as any)
        // count query with device join
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                countWhere = condition;
                return { groupBy: vi.fn().mockResolvedValue([]) };
              })
            })
          })
        } as any)
        // compliance rows
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                rowsWhere = condition;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([])
                    })
                  })
                };
              })
            })
          })
        } as any)
        // getConfigPolicyComplianceRuleInfo
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue([])
              })
            })
          })
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED }
      });

      expect(res.status).toBe(200);
      expect(conditionText(countWhere)).toContain('siteId');
      expect(conditionText(countWhere)).toContain(SITE_ALLOWED);
      expect(conditionText(rowsWhere)).toContain('siteId');
      expect(conditionText(rowsWhere)).toContain(SITE_ALLOWED);
    });

    // #11976: a stored registry_check result from before the change carries
    // the value the device reported. This route needs only devices:read, so it
    // must not return that value from either branch.
    const legacyRegistryRow = (overrides: Record<string, unknown>) => ({
      id: 'comp-legacy', deviceId: 'device-1', status: 'non_compliant',
      details: {
        passed: false,
        ruleResults: [{
          ruleType: 'registry_check', passed: false, message: 'Registry value mismatch.',
          data: { expectedValue: '1', actualValue: 'observed-0xBEEF', valueType: 'REG_SZ' },
        }],
      },
      lastCheckedAt: new Date('2026-01-01'), remediationAttempts: 0, updatedAt: new Date('2026-01-01'),
      deviceHostname: 'host-1', deviceStatus: 'online', deviceOsType: 'windows',
      ...overrides,
    });
    const countQuery = () => ({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([{ status: 'compliant', count: 1 }]) }) }),
      }),
    } as any);
    const rowsQuery = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
            }),
          }),
        }),
      }),
    } as any);
    const expectNoObservedRegistryValue = async (res: Response) => {
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('observed-0xBEEF');
      expect(text).not.toContain('REG_SZ');
      expect(JSON.parse(text).data[0].details.ruleResults[0].data).toEqual({ expectedValue: '1' });
    };

    it('never returns an observed registry value for a legacy policy (#11976)', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makePolicy()]) }),
          }),
        } as any)
        .mockReturnValueOnce(countQuery())
        .mockReturnValueOnce(rowsQuery([legacyRegistryRow({ policyId: POLICY_ID, configPolicyId: null, configItemName: null })]));

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED },
      });
      await expectNoObservedRegistryValue(res);
    });

    it('never returns an observed registry value for a configuration policy (#11976)', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, name: 'Configuration Policy', status: 'active' }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'feature-link-1' }]) }),
        } as any)
        .mockReturnValueOnce(countQuery())
        .mockReturnValueOnce(rowsQuery([legacyRegistryRow({ policyId: null, configPolicyId: 'feature-link-1', configItemName: 'Lock' })]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
            }),
          }),
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED },
      });
      await expectNoObservedRegistryValue(res);
    });

    // #14589: the table names a device by display name, else hostname. The
    // field comes from the devices row the read already left-joins; a row whose
    // device is gone keeps null for both and the web cell falls back to the id.
    it('selects the device display name next to the hostname and passes it through (legacy policy)', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makePolicy()]) }),
          }),
        } as any)
        .mockReturnValueOnce(countQuery())
        .mockReturnValueOnce(rowsQuery([
          legacyRegistryRow({ id: 'with-device', policyId: POLICY_ID, configPolicyId: null, deviceDisplayName: 'Front desk' }),
          legacyRegistryRow({
            id: 'deleted-device', policyId: POLICY_ID, configPolicyId: null,
            deviceHostname: null, deviceDisplayName: null, deviceStatus: null, deviceOsType: null,
          }),
        ]));

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED },
      });

      expect(res.status).toBe(200);
      const selected = vi.mocked(db.select).mock.calls[2]![0] as Record<string, unknown>;
      expect(selected.deviceHostname).toBe('devices.hostname');
      expect(selected.deviceDisplayName).toBe('devices.displayName');
      const body = await res.json();
      expect(body.data[0]).toMatchObject({ deviceHostname: 'host-1', deviceDisplayName: 'Front desk' });
      expect(body.data[1]).toMatchObject({ deviceHostname: null, deviceDisplayName: null });
      // deviceName stays the hostname a consumer may match on (#14760).
      expect(body.nonCompliantDevices.map((d: any) => [d.deviceName, d.displayName])).toEqual([['host-1', 'Front desk'], [null, null]]);
    });

    it('selects the device display name next to the hostname (configuration policy)', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: POLICY_ID, orgId: ORG_ID, name: 'Configuration Policy', status: 'active' }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'feature-link-1' }]) }),
        } as any)
        .mockReturnValueOnce(countQuery())
        .mockReturnValueOnce(rowsQuery([
          legacyRegistryRow({ policyId: null, configPolicyId: 'feature-link-1', configItemName: 'Lock', deviceDisplayName: 'Front desk' }),
        ]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
            }),
          }),
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': SITE_ALLOWED },
      });

      expect(res.status).toBe(200);
      const selected = vi.mocked(db.select).mock.calls[4]![0] as Record<string, unknown>;
      expect(selected.deviceHostname).toBe('devices.hostname');
      expect(selected.deviceDisplayName).toBe('devices.displayName');
      const body = await res.json();
      expect(body.data[0]).toMatchObject({ deviceHostname: 'host-1', deviceDisplayName: 'Front desk' });
      expect(body.nonCompliantDevices.map((d: any) => [d.deviceName, d.displayName])).toEqual([['host-1', 'Front desk']]);
    });

    it('should return 404 for non-existent policy', async () => {
      // getPolicyWithOrgCheck returns null
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        // Try as config policy - also not found
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      const res = await app.request(`/policies/${POLICY_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // Partner scope tests
  // ----------------------------------------------------------------
  describe('partner scope access', () => {
    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'partner@example.com', name: 'Partner' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID
        });
        return next();
      });
    });

    it('should list policies for accessible org', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([makePolicy()])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      const res = await app.request(`/policies?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });
  });

});
