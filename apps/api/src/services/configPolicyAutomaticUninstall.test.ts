import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queue } = vi.hoisted(() => ({ queue: [] as unknown[][] }));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => queue.shift() ?? [] }) }) })) },
}));
vi.mock('../db/schema', () => ({
  softwarePolicies: {}, configPolicyFeatureLinks: {}, configurationPolicies: {}, configPolicyAssignments: {},
}));

import {
  defaultListLinkBringsAutomaticUninstall, parentPolicyBringsAutomaticUninstall,
  policyEffectivelyLinksAutomaticUninstall, softwarePolicyUninstallsInForce,
} from './configPolicyAutomaticUninstall';

const ROW = {
  mode: 'allowlist', enforceMode: true, isActive: true,
  rules: { software: [{ name: 'Zoom' }], allowUnknown: false }, remediationOptions: { autoUninstall: true },
};
const ARMED = [ROW];
const PLAIN = [{ ...ROW, enforceMode: false }];

beforeEach(() => { queue.length = 0; });

describe('softwarePolicyUninstallsInForce', () => {
  it('reads the whole state of the software policy', async () => {
    for (const [over, expected] of [
      [{}, true], [{ mode: 'blocklist' }, true], [{ isActive: false }, false], [{ enforceMode: false }, false],
      [{ remediationOptions: null }, false], [{ rules: { software: [], allowUnknown: true } }, false],
      [{ mode: 'blocklist', remediationOptions: null, rules: { software: [{ name: 'Zoom', autoRemove: true }] } }, true],
    ] as const) {
      queue.push([{ ...ROW, ...over }]);
      expect(await softwarePolicyUninstallsInForce('sp-1'), JSON.stringify(over)).toBe(expected);
    }
  });
  it('fails closed when the linked policy is not visible here', async () => {
    queue.push([]);
    expect(await softwarePolicyUninstallsInForce('sp-1')).toBe(true);
  });
});

describe('the link in effect on a configuration policy', () => {
  it('is its own link, else its parent\'s; an unseen policy or parent fails closed', async () => {
    queue.push([{ featurePolicyId: 'sp-1' }], ARMED);
    expect(await policyEffectivelyLinksAutomaticUninstall('cp-1')).toBe(true);
    queue.push([{ featurePolicyId: 'sp-1' }], PLAIN);
    expect(await policyEffectivelyLinksAutomaticUninstall('cp-1')).toBe(false);
    queue.push([], [{ parentPolicyId: 'parent' }], [{ id: 'parent' }], [{ featurePolicyId: 'sp-2' }], ARMED);
    expect(await policyEffectivelyLinksAutomaticUninstall('cp-1')).toBe(true);
    queue.push([], [{ parentPolicyId: null }]);
    expect(await policyEffectivelyLinksAutomaticUninstall('cp-1')).toBe(false);
    queue.push([], [{ parentPolicyId: 'parent' }], []);
    expect(await policyEffectivelyLinksAutomaticUninstall('cp-1')).toBe(true);
  });
  it('a child takes its parent\'s own link', async () => {
    queue.push([{ featurePolicyId: 'sp-1' }], ARMED);
    expect(await parentPolicyBringsAutomaticUninstall('parent')).toBe(true);
    queue.push([{ featurePolicyId: 'sp-1' }], PLAIN);
    expect(await parentPolicyBringsAutomaticUninstall('parent')).toBe(false);
    queue.push([]);
    expect(await parentPolicyBringsAutomaticUninstall('parent')).toBe(false);
  });
});

describe('defaultListLinkBringsAutomaticUninstall', () => {
  const args = ['org-1', 'blocklist', 'Default Blocklist', 'Default Blocklist Config'] as const;
  it('is true when such a list is not linked and assigned now, and false when it is', async () => {
    queue.push([{ id: 'sp-1' }], ARMED, [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], []);
    expect(await defaultListLinkBringsAutomaticUninstall(...args)).toBe(true);
    queue.push([{ id: 'sp-1' }], ARMED, [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], [{ id: 'a-1' }]);
    expect(await defaultListLinkBringsAutomaticUninstall(...args)).toBe(false);
    queue.push([{ id: 'sp-1' }], PLAIN);
    expect(await defaultListLinkBringsAutomaticUninstall(...args)).toBe(false);
  });
});
