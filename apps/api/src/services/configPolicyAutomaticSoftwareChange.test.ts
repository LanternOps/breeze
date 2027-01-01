import { describe, it, expect, vi, beforeEach } from 'vitest';

const { queue } = vi.hoisted(() => ({ queue: [] as unknown[][] }));
vi.mock('../db', () => ({
  db: { select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => queue.shift() ?? [] }) }) })) },
}));
vi.mock('../db/schema', () => ({
  softwarePolicies: {}, configPolicyFeatureLinks: {}, configurationPolicies: {}, configPolicyAssignments: {},
}));

import {
  defaultListLinkSoftwareChange, parentPolicySoftwareChange, policyEffectiveSoftwareChange, softwarePolicyChangeInForce,
} from './configPolicyAutomaticSoftwareChange';

const ROW = {
  mode: 'allowlist', enforceMode: true, isActive: true,
  rules: { software: [{ name: 'Zoom' }], allowUnknown: false }, remediationOptions: { autoUninstall: true } as Record<string, unknown> | null,
};
const UNINSTALLS = [ROW];
const INSTALLS = [{ ...ROW, remediationOptions: { autoInstall: true } }];
const PLAIN = [{ ...ROW, enforceMode: false }];

beforeEach(() => { queue.length = 0; });

describe('softwarePolicyChangeInForce', () => {
  it('reads the whole state of a software policy that uninstalls', async () => {
    for (const [over, expected] of [
      [{}, 'uninstall'], [{ mode: 'blocklist' }, 'uninstall'], [{ isActive: false }, null], [{ enforceMode: false }, null],
      [{ remediationOptions: null }, null], [{ rules: { software: [], allowUnknown: true } }, null],
      [{ mode: 'blocklist', remediationOptions: null, rules: { software: [{ name: 'Zoom', autoRemove: true }] } }, 'uninstall'],
      // The denied titles of an allowlist, also of one that allows unknown software.
      [{ rules: { software: [], denied: [{ name: 'Zoom' }], allowUnknown: true } }, 'uninstall'],
      [{ remediationOptions: null, rules: { software: [], denied: [{ name: 'Zoom', autoRemove: true }], allowUnknown: true } }, 'uninstall'],
      [{ remediationOptions: null, rules: { software: [], denied: [{ name: 'Zoom' }], allowUnknown: true } }, null],
    ] as const) {
      queue.push([{ ...ROW, ...over }]);
      expect(await softwarePolicyChangeInForce('sp-1'), JSON.stringify(over)).toBe(expected);
    }
  });
  it('and of one that installs; one that does both is named by its uninstalls', async () => {
    for (const [over, expected] of [
      [{}, 'install'], [{ isActive: false }, null], [{ enforceMode: false }, null], [{ mode: 'audit' }, null],
      [{ remediationOptions: { autoInstall: false } }, null], [{ remediationOptions: {} }, null],
      [{ remediationOptions: { autoInstall: true, autoUninstall: true } }, 'uninstall'],
      [{ remediationOptions: { autoInstall: true, autoUninstall: true }, rules: { software: [{ name: 'Zoom' }], allowUnknown: true } }, 'install'],
    ] as const) {
      queue.push([{ ...INSTALLS[0], ...over }]);
      expect(await softwarePolicyChangeInForce('sp-1'), JSON.stringify(over)).toBe(expected);
    }
  });
  it('fails closed when the linked policy is not visible here', async () => {
    queue.push([]);
    expect(await softwarePolicyChangeInForce('sp-1')).toBe('uninstall');
  });
});

describe('the link in effect on a configuration policy', () => {
  it('is its own link, else its parent\'s; an unseen policy or parent fails closed', async () => {
    for (const [list, expected] of [[UNINSTALLS, 'uninstall'], [INSTALLS, 'install'], [PLAIN, null]] as const) {
      queue.push([{ featurePolicyId: 'sp-1' }], [...list]);
      expect(await policyEffectiveSoftwareChange('cp-1')).toBe(expected);
      queue.push([], [{ parentPolicyId: 'parent' }], [{ id: 'parent' }], [{ featurePolicyId: 'sp-2' }], [...list]);
      expect(await policyEffectiveSoftwareChange('cp-1')).toBe(expected);
    }
    queue.push([], [{ parentPolicyId: null }]);
    expect(await policyEffectiveSoftwareChange('cp-1')).toBeNull();
    queue.push([], [{ parentPolicyId: 'parent' }], []);
    expect(await policyEffectiveSoftwareChange('cp-1')).toBe('uninstall');
  });
  it('a child takes its parent\'s own link', async () => {
    for (const [list, expected] of [[UNINSTALLS, 'uninstall'], [INSTALLS, 'install'], [PLAIN, null]] as const) {
      queue.push([{ featurePolicyId: 'sp-1' }], [...list]);
      expect(await parentPolicySoftwareChange('parent')).toBe(expected);
    }
    queue.push([]);
    expect(await parentPolicySoftwareChange('parent')).toBeNull();
  });
});

describe('defaultListLinkSoftwareChange', () => {
  const args = ['org-1', 'blocklist', 'Default Blocklist', 'Default Blocklist Config'] as const;
  it('names what such a list does when it is not linked and assigned now, and nothing when it is', async () => {
    for (const [list, expected] of [[UNINSTALLS, 'uninstall'], [INSTALLS, 'install']] as const) {
      queue.push([{ id: 'sp-1' }], [...list], [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], []);
      expect(await defaultListLinkSoftwareChange(...args)).toBe(expected);
      queue.push([{ id: 'sp-1' }], [...list], [{ id: 'cfg-1' }], [{ featurePolicyId: 'sp-1' }], [{ id: 'a-1' }]);
      expect(await defaultListLinkSoftwareChange(...args)).toBeNull();
    }
    queue.push([{ id: 'sp-1' }], PLAIN);
    expect(await defaultListLinkSoftwareChange(...args)).toBeNull();
  });
});
