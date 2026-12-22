import { describe, it, expect, vi, beforeEach } from 'vitest';

const { rows, queue } = vi.hoisted(() => ({ rows: { value: [] as unknown[] }, queue: [] as unknown[][] }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => (queue.length ? queue.shift() : rows.value) }) }),
    })),
  },
}));
vi.mock('../db/schema', () => ({
  softwarePolicies: { id: 'sp.id', mode: 'sp.mode', rules: 'sp.rules', isActive: 'sp.is_active', orgId: 'sp.org', name: 'sp.name', managedByLinkId: 'sp.managed' },
  configPolicyFeatureLinks: { configPolicyId: 'l.cp', featureType: 'l.ft', featurePolicyId: 'l.fp' },
  configurationPolicies: { id: 'cp.id', parentPolicyId: 'cp.parent', orgId: 'cp.org', name: 'cp.name', status: 'cp.status' },
  configPolicyAssignments: { id: 'a.id', configPolicyId: 'a.cp', level: 'a.level', targetId: 'a.target' },
}));

import {
  defaultListLinkBringsExecutableRules, policyEffectivelyLinksExecutableRules, softwarePolicyExecutableRulesInForce,
} from './configPolicyExecutableRules';

const RULE = { kind: 'sha256', value: 'a'.repeat(64) };

describe('softwarePolicyExecutableRulesInForce', () => {
  beforeEach(() => { rows.value = []; queue.length = 0; });

  it('is true for an active allowlist or blocklist with at least one executable rule', async () => {
    for (const mode of ['allowlist', 'blocklist']) {
      rows.value = [{ mode, rules: { software: [], executable: [RULE] }, isActive: true }];
      expect(await softwarePolicyExecutableRulesInForce('sp-1')).toBe(true);
    }
  });

  it('is false when inactive, in audit mode or with no executable rules', async () => {
    rows.value = [{ mode: 'allowlist', rules: { executable: [RULE] }, isActive: false }];
    expect(await softwarePolicyExecutableRulesInForce('sp-1')).toBe(false);
    rows.value = [{ mode: 'audit', rules: { executable: [RULE] }, isActive: true }];
    expect(await softwarePolicyExecutableRulesInForce('sp-1')).toBe(false);
    rows.value = [{ mode: 'allowlist', rules: { software: [] }, isActive: true }];
    expect(await softwarePolicyExecutableRulesInForce('sp-1')).toBe(false);
  });

  it('fails closed when the linked policy is not visible: the bridge may see a row this caller cannot', async () => {
    rows.value = [];
    expect(await softwarePolicyExecutableRulesInForce('sp-1')).toBe(true);
  });
});

describe('policyEffectivelyLinksExecutableRules', () => {
  const ARMED = [{ mode: 'allowlist', rules: { executable: [RULE] }, isActive: true }];
  const PLAIN = [{ mode: 'audit', rules: {}, isActive: true }];
  beforeEach(() => { rows.value = []; queue.length = 0; });

  it('reads the policy\'s own link first', async () => {
    queue.push([{ featurePolicyId: 'sp-1' }], ARMED);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(true);
    queue.push([{ featurePolicyId: 'sp-1' }], PLAIN);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(false);
  });

  it('else the parent\'s link; no parent reads as nothing, an unseen policy or parent fails closed', async () => {
    queue.push([], [{ parentPolicyId: 'parent' }], [{ id: 'parent' }], [{ featurePolicyId: 'sp-2' }], ARMED);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(true);
    queue.push([], [{ parentPolicyId: null }]);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(false);
    queue.push([], []);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(true);
    queue.push([], [{ parentPolicyId: 'parent' }], []);
    expect(await policyEffectivelyLinksExecutableRules('cp-1')).toBe(true);
  });
});

describe('defaultListLinkBringsExecutableRules', () => {
  const ARMED = [{ mode: 'allowlist', rules: { executable: [RULE] }, isActive: true }];
  const args = ['org-1', 'allowlist', 'Default Allowlist', 'Default Allowlist Config'] as const;
  beforeEach(() => { rows.value = []; queue.length = 0; });

  it('is false with no default list, or when its executable rules are not in force', async () => {
    queue.push([]);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(false);
    queue.push([{ id: 'sp-1' }], [{ mode: 'allowlist', rules: {}, isActive: true }]);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(false);
  });

  it('is true when the rules are in force and the default config, its link to this list or its org assignment is missing', async () => {
    queue.push([{ id: 'sp-1' }], ARMED, []);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(true);
    queue.push([{ id: 'sp-1' }], ARMED, [{ id: 'cfg-1' }], [{ featurePolicyId: 'other' }]);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(true);
    queue.push([{ id: 'sp-1' }], ARMED, [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], []);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(true);
  });

  it('judges every matching default list, so the row the write later locks is always covered', async () => {
    queue.push([{ id: 'sp-old' }, { id: 'sp-1' }], [{ mode: 'allowlist', rules: {}, isActive: true }], ARMED, []);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(true);
  });

  it('is false when the link and the org assignment are already in place', async () => {
    queue.push([{ id: 'sp-1' }], ARMED, [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], [{ id: 'a-1' }]);
    expect(await defaultListLinkBringsExecutableRules(...args)).toBe(false);
  });
});
