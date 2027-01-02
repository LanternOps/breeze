/** Which software a Security agents setting installs, and where (#15430, wave A8). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { titleKeyIdentity } from '@breeze/shared/validators';

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[][],
  selects: 0,
  links: vi.fn(async (_ids: readonly string[]) => new Map<string, string | null>()),
  scope: { scope: 'partner' } as { scope: string } | undefined,
}));
vi.mock('../db', () => {
  const chain = (): unknown => {
    mocks.selects += 1;
    const node: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'innerJoin', 'limit', 'orderBy']) node[m] = () => node;
    node.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(mocks.rows.shift() ?? []).then(ok, bad);
    return node;
  };
  return { db: { select: chain }, getCurrentDbAccessContext: () => mocks.scope };
});
vi.mock('./featureConfigResolver', () => ({ resolveSecurityAgentsLinksForDevices: mocks.links }));

import { findManagedDevices, managedSoftwareOnDevices, managedTitlesInOrg } from './softwareManagedTitles';

const row = (name: string, over: Record<string, unknown> = {}) => ({ name, vendor: null, version: '1.0', catalogId: null, ...over });
const managed = (linkId: string, ...software: Array<Record<string, unknown>>) => ({ managedByLinkId: linkId, rules: { software, allowUnknown: true } });

beforeEach(() => {
  mocks.rows = [];
  mocks.selects = 0;
  mocks.scope = { scope: 'partner' };
  mocks.links.mockReset().mockResolvedValue(new Map());
});

describe('managedSoftwareOnDevices', () => {
  it('holds only on the devices where the setting that installs the title is in force', async () => {
    mocks.rows = [[managed('link-1', { name: 'Guard Agent*' })]];
    mocks.links.mockResolvedValue(new Map([['a', 'link-1'], ['b', 'link-2'], ['c', null]]));
    const found = await managedSoftwareOnDevices(['a', 'b', 'c'].map((deviceId) => ({ deviceId, rows: [row('Guard Agent 7'), row('Zoom')] })));
    expect(found.get('a')!(row('Guard Agent 7'))).toBe(true);
    expect(found.get('a')!(row('Zoom'))).toBe(false);
    expect(found.get('b')?.(row('Guard Agent 7')) ?? false).toBe(false);
    expect(found.get('c')?.(row('Guard Agent 7')) ?? false).toBe(false);
  });

  it('the title is the one that the rule matches: vendor, version and catalog item count', async () => {
    mocks.rows = [[managed('link-1', { name: 'Guard Agent', vendor: 'Guard', catalogId: 'cat-1' })]];
    mocks.links.mockResolvedValue(new Map([['a', 'link-1']]));
    const check = (await managedSoftwareOnDevices([{ deviceId: 'a', rows: [row('Guard Agent', { vendor: 'guard' })] }])).get('a')!;
    expect(check(row('Guard Agent', { vendor: 'GUARD' }))).toBe(true);
    expect(check(row('Guard Agent', { vendor: 'Someone Else' }))).toBe(false);
    expect(check(row('Guard Agent', { vendor: 'Guard', catalogId: 'cat-2' }))).toBe(false);
    expect(check(undefined)).toBe(false);
  });

  it('asks for no link when no managed policy names a title of the devices', async () => {
    mocks.rows = [[managed('link-1', { name: 'Guard Agent*' })]];
    await managedSoftwareOnDevices([{ deviceId: 'a', rows: [row('Zoom')] }]);
    expect(mocks.links).not.toHaveBeenCalled();
  });

  it('reads nothing without a title', async () => {
    expect((await managedSoftwareOnDevices([{ deviceId: 'a', rows: [] }])).size).toBe(0);
    expect(mocks.selects).toBe(0);
  });
});

describe('findManagedDevices', () => {
  it('is the same answer, per device', async () => {
    mocks.rows = [[managed('link-1', { name: 'Guard Agent*' })]];
    mocks.links.mockResolvedValue(new Map([['a', 'link-1'], ['b', null]]));
    expect(await findManagedDevices(['a', 'b'].map((deviceId) => ({ deviceId, rows: [row('Guard Agent 7')] })))).toEqual(new Set(['a']));
  });
});

describe('managedTitlesInOrg', () => {
  const guard = { name: 'Guard Agent 7', vendor: 'Guard' };
  const zoom = { name: 'Zoom', vendor: null };
  // Policies, devices, configuration policies.
  const rows = (config: Record<string, unknown>) => [[managed('link-1', { name: 'Guard Agent*' })], [{ id: 'a' }, { id: 'b' }], [{ linkId: 'link-1', ...config }]];

  it('names the configuration policy of each title that is installed on a device', async () => {
    mocks.rows = rows({ name: 'Baseline', orgId: 'org' });
    mocks.links.mockResolvedValue(new Map([['a', null], ['b', 'link-1']]));
    expect(await managedTitlesInOrg('org', [guard, zoom])).toEqual(new Map([[titleKeyIdentity(guard), { configPolicyName: 'Baseline' }]]));
  });

  it('a setting that is in force on no device manages nothing', async () => {
    mocks.rows = rows({ name: 'Baseline', orgId: 'org' });
    mocks.links.mockResolvedValue(new Map([['a', 'link-9'], ['b', null]]));
    expect((await managedTitlesInOrg('org', [guard])).size).toBe(0);
  });

  it('a partner-wide configuration policy has no name for a person of the organization', async () => {
    mocks.links.mockResolvedValue(new Map([['a', 'link-1']]));
    mocks.rows = rows({ name: 'Partner Baseline', orgId: null });
    expect([...(await managedTitlesInOrg('org', [guard])).values()]).toEqual([{ configPolicyName: 'Partner Baseline' }]);
    mocks.rows = rows({ name: 'Partner Baseline', orgId: null });
    mocks.scope = { scope: 'organization' };
    expect([...(await managedTitlesInOrg('org', [guard])).values()]).toEqual([{ configPolicyName: null }]);
  });

  it('one that cannot be read has no name', async () => {
    mocks.rows = [...rows({}).slice(0, 2), []];
    mocks.links.mockResolvedValue(new Map([['a', 'link-1']]));
    expect([...(await managedTitlesInOrg('org', [guard])).values()]).toEqual([{ configPolicyName: null }]);
  });
});

describe('the platform of a setting', () => {
  const guardRule = { name: 'Guard Agent*', catalogId: 'cat-1' };
  const installed = row('Guard Agent 7', { catalogId: 'cat-1' });
  const catalog = (over: Record<string, unknown> = { integrationProvider: 'huntress' }) => ({ id: 'cat-1', integrationProvider: null, builtinPackageKey: null, ...over });
  const setting = (...agents: unknown[]) => ({ id: 'link-1', inlineSettings: { version: 1, agents } });
  /** Policies, the systems of the devices, the catalog, the settings. */
  async function kept(osType: string, item: unknown[], links: unknown[]) {
    mocks.rows = [[managed('link-1', guardRule)], [{ id: 'a', osType }], item, links];
    mocks.links.mockResolvedValue(new Map([['a', 'link-1']]));
    return (await managedSoftwareOnDevices([{ deviceId: 'a', rows: [installed] }])).has('a');
  }

  it.each([
    ['Windows, no list of platforms', 'windows', catalog(), setting({ vendor: 'huntress', enabled: true }), true],
    ['Windows, on the list', 'windows', catalog(), setting({ vendor: 'huntress', enabled: true, platforms: ['windows'] }), true],
    ['Windows, not on the list', 'windows', catalog(), setting({ vendor: 'huntress', enabled: true, platforms: ['macos'] }), false],
    ['a Mac, not on the list', 'macos', catalog(), setting({ vendor: 'huntress', enabled: true, platforms: ['windows'] }), false],
    ['a Mac, which the vendor installs through MDM only', 'macos', catalog(), setting({ vendor: 'huntress', enabled: true }), false],
    ['Linux, which the vendor does not support', 'linux', catalog(), setting({ vendor: 'huntress', enabled: true }), false],
    ['Windows, by a package for the Mac', 'windows', catalog({ builtinPackageKey: 'controld_macos' }), setting({ vendor: 'controld', enabled: false }), false],
  ])('%s', async (_what, osType, item, link, expected) => {
    expect(await kept(osType, [item], [link])).toBe(expected);
  });

  it.each([
    ['no catalog item', [], [setting({ vendor: 'huntress', enabled: true })]],
    ['a setting that cannot be read', [catalog()], []],
  ])('what cannot be judged stays managed: %s', async (_what, item, links) => {
    expect(await kept('macos', item, links)).toBe(true);
  });

  it('managedTitlesInOrg asks for a device on which the setting installs the title', async () => {
    const title = { name: 'Guard Agent 7', vendor: null };
    const answer = async (osType: string) => {
      mocks.rows = [[managed('link-1', guardRule)], [{ id: 'a', osType }], [catalog()], [setting({ vendor: 'huntress', enabled: true })],
        [{ linkId: 'link-1', name: 'Baseline', orgId: 'org' }]];
      mocks.links.mockResolvedValue(new Map([['a', 'link-1']]));
      return (await managedTitlesInOrg('org', [title])).size;
    };
    expect(await answer('windows')).toBe(1);
    expect(await answer('macos')).toBe(0);
  });
});
