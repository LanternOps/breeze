import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
const m = vi.hoisted(() => ({ rows: [] as unknown[][], inserts: [] as unknown[], predicates: [] as any[], links: vi.fn(), add: vi.fn(), update: vi.fn() }));
vi.mock('../../../db', () => {
  const tx: any = {
    transaction: (fn: any) => fn(tx),
    select: () => {
      const result = m.rows.shift() ?? [];
      const c: any = { from: () => c, where: (p: any) => { m.predicates.push(p); return c; },
        limit: () => c, for: () => c, orderBy: () => c,
        then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject) };
      return c;
    },
    insert: (table: unknown) => ({ values: (value: unknown) => {
      m.inserts.push({ table, value });
      const c: any = { onConflictDoNothing: () => c, returning: async () => [{ id: '20000000-0000-4000-8000-000000000003' }] };
      return c;
    } }),
  };
  return { db: tx };
});
vi.mock('../../../services/configurationPolicy', () => ({ listFeatureLinks: m.links, addFeatureLink: m.add, updateFeatureLink: m.update }));
const execRules = vi.hoisted(() => ({ inForce: vi.fn() }));
vi.mock('../../../services/configPolicyExecutableRules', () => ({ softwarePolicyExecutableRulesInForce: execRules.inForce }));
// What a linked software policy does by itself (configPolicyAutomaticSoftwareChange.test.ts reads the rows).
const { changes } = vi.hoisted(() => ({
  changes: {
    inForce: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    policyLinks: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    parentBrings: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    listBrings: vi.fn(async (..._args: unknown[]): Promise<'uninstall' | 'install' | null> => null),
  },
}));
vi.mock('../../../services/configPolicyAutomaticSoftwareChange', () => ({
  softwarePolicyChangeInForce: changes.inForce,
  policyEffectiveSoftwareChange: changes.policyLinks,
  parentPolicySoftwareChange: changes.parentBrings,
  defaultListLinkSoftwareChange: changes.listBrings,
}));
import { applyStandardAlertPolicy } from './configureDefaults.monitors';
import { alertRules, configPolicyAssignments, configurationPolicies } from '../../../db/schema';
const ORG = '20000000-0000-4000-8000-000000000001';
const PARTNER = '20000000-0000-4000-8000-000000000002';
const MONITOR = '20000000-0000-4000-8000-000000000004';
const OTHER = '20000000-0000-4000-8000-000000000005';
beforeEach(() => {
  vi.resetAllMocks(); m.rows = []; m.inserts = []; m.predicates = [];
  m.links.mockResolvedValue([]); m.add.mockResolvedValue({ id: 'link-1' });
});
describe('baseline monitor attachments', () => {
  it('creates an org policy, assignment and monitors link, never a legacy rule', async () => {
    m.rows = [[{ id: ORG }], [{ id: MONITOR }], []];
    expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toEqual({ created: true });
    expect(m.inserts).toContainEqual({ table: configurationPolicies, value: expect.objectContaining({ orgId: ORG, partnerId: null, createdBy: null }) });
    expect(m.inserts).toContainEqual({ table: configPolicyAssignments, value: expect.objectContaining({ targetId: ORG, level: 'organization', assignedBy: null }) });
    expect(m.inserts.some((x: any) => x.table === alertRules)).toBe(false);
    expect(m.add).toHaveBeenCalledWith(expect.any(String), 'monitors', null,
      expect.objectContaining({ inheritance: 'cumulative', items: [{ monitorId: MONITOR, enabled: true, overrides: null, sortOrder: 0 }] }), undefined, expect.anything());
    const query = m.predicates.map((p) => new PgDialect().sqlToQuery(p));
    expect(query[0]!.params).toEqual([ORG, PARTNER]);
    expect(query[1]!.sql).toContain('"builtin_key" is not null');
    expect(query[1]!.params).toContain(PARTNER);
  });
  it('preserves a disabled attachment, custom overrides and replace inheritance', async () => {
    m.rows = [[{ id: ORG }], [{ id: MONITOR }, { id: OTHER }], [{ id: 'policy', status: 'active' }]];
    const existing = { monitorId: MONITOR, enabled: false, overrides: { value: 95 }, sortOrder: 8 };
    m.links.mockResolvedValue([{ id: 'link', featureType: 'monitors', inlineSettings: { inheritance: 'replace', items: [existing] } }]);
    await applyStandardAlertPolicy(ORG, 'standard', PARTNER);
    expect(m.update).toHaveBeenCalledWith('link', { inlineSettings: {
      inheritance: 'replace', items: [existing, { monitorId: OTHER, enabled: true, overrides: null, sortOrder: 9 }],
    } }, 'policy', undefined, expect.anything());
  });
  it('does not rewrite a fully attached baseline', async () => {
    m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active' }]];
    m.links.mockResolvedValue([{ id: 'link', featureType: 'monitors', inlineSettings: { items: [{ monitorId: MONITOR, enabled: false, overrides: null, sortOrder: 0 }], inheritance: 'cumulative' } }]);
    // The assignment already exists; returning [] makes this a genuine no-op.
    const { db } = await import('../../../db');
    vi.spyOn(db, 'insert').mockReturnValueOnce({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }) } as never);
    expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toEqual({ created: false });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.add).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  it('does not create policies when built-ins are absent and respects an inactive baseline', async () => {
    m.rows = [[{ id: ORG }], []];
    expect(await applyStandardAlertPolicy(ORG, 'cis', PARTNER)).toMatchObject({ created: false, skipped_reason: 'no enabled built-in monitors found' });
    m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'archived' }]];
    expect(await applyStandardAlertPolicy(ORG, 'cis', PARTNER)).toMatchObject({ created: false, skipped_reason: 'default monitoring policy is inactive' });
    expect(m.inserts).toEqual([]);
  });
  it('never assigns an existing baseline-named policy that runs code', async () => {
    m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active' }],
      [{ id: 'auto-link', featureType: 'automation' }], [{ actions: [{ type: 'execute_command', command: 'whoami' }] }]];
    expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({
      created: false, skipped_reason: expect.stringMatching(/runs scripts, commands or software deployments/),
    });
    expect(m.inserts.some((x: any) => x.table === configPolicyAssignments)).toBe(false);
    expect(m.add).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });
  describe('an existing baseline that would put an execution-gated feature into force', () => {
    const assignmentInserts = () => m.inserts.filter((x: any) => x.table === configPolicyAssignments);
    it('is not assigned when its own link enables a security agent', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: null }]];
      m.links.mockResolvedValue([{ id: 'sa', featureType: 'security_agents', inlineSettings: { agents: [{ vendor: 'v', enabled: true }] } }]);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false, skipped_reason: expect.stringContaining('installs or enforces') });
      expect(assignmentInserts()).toEqual([]);
      expect(m.add).not.toHaveBeenCalled();
      expect(m.update).not.toHaveBeenCalled();
    });
    it('is not assigned when it carries a pam link of its own or inherits one', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: null }]];
      m.links.mockResolvedValue([{ id: 'pam', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } }]);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false, skipped_reason: expect.stringContaining('installs or enforces') });
      expect(assignmentInserts()).toEqual([]);

      m.inserts = [];
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: 'parent' }], [{ id: 'parent' }]];
      m.links.mockImplementation(async (id: string) => id === 'parent'
        ? [{ id: 'pam', featureType: 'pam', inlineSettings: { uacInterceptionEnabled: false } }]
        : []);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false });
      expect(assignmentInserts()).toEqual([]);
      expect(m.add).not.toHaveBeenCalled();
    });
    it('is not assigned when it inherits a software policy whose executable rules are in force', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: 'parent' }], [{ id: 'parent' }]];
      m.links.mockImplementation(async (id: string) => id === 'parent'
        ? [{ id: 'sp', featureType: 'software_policy', featurePolicyId: 'soft-1' }]
        : [{ id: 'mon', featureType: 'monitors', inlineSettings: { items: [] } }]);
      execRules.inForce.mockResolvedValue(true);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false });
      expect(execRules.inForce).toHaveBeenCalledWith('soft-1');
      expect(assignmentInserts()).toEqual([]);
    });
    it('is not assigned when it inherits a software policy that uninstalls software by itself', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: 'parent' }], [{ id: 'parent' }]];
      m.links.mockImplementation(async (id: string) => id === 'parent'
        ? [{ id: 'sp', featureType: 'software_policy', featurePolicyId: 'soft-1' }]
        : [{ id: 'mon', featureType: 'monitors', inlineSettings: { items: [] } }]);
      execRules.inForce.mockResolvedValue(false);
      changes.inForce.mockResolvedValueOnce('uninstall');
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false });
      expect(changes.inForce).toHaveBeenCalledWith('soft-1');
      expect(assignmentInserts()).toEqual([]);
    });
    it('is not assigned when its parent cannot be read (fails closed)', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: 'parent' }], []];
      m.links.mockResolvedValue([]);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toMatchObject({ created: false });
      expect(assignmentInserts()).toEqual([]);
    });
    it('is assigned when its inherited software policy has no executable rules in force', async () => {
      m.rows = [[{ id: ORG }], [{ id: MONITOR }], [{ id: 'policy', status: 'active', parentPolicyId: 'parent' }], [{ id: 'parent' }]];
      m.links.mockImplementation(async (id: string) => id === 'parent'
        ? [{ id: 'sp', featureType: 'software_policy', featurePolicyId: 'soft-1' }]
        : []);
      execRules.inForce.mockResolvedValue(false);
      expect(await applyStandardAlertPolicy(ORG, 'standard', PARTNER)).toEqual({ created: true });
      expect(assignmentInserts()).toHaveLength(1);
    });
  });
  it('fails closed on a missing or cross-partner organization', async () => {
    m.rows = [[]];
    await expect(applyStandardAlertPolicy(ORG, 'standard', PARTNER)).rejects.toThrow('Organization not found for bootstrap partner');
    expect(m.inserts).toEqual([]);
    expect(m.add).not.toHaveBeenCalled();
  });
});
