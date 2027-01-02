import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadRemovalCandidates: vi.fn(),
  getSoftwarePolicyCoverage: vi.fn(),
  dbRows: [] as unknown[][],
  winners: vi.fn(async (_ids: readonly string[]) => new Map<string, { featurePolicyId: string | null } | null>()),
  findOpenUninstalls: vi.fn(async () => ({ alreadyQueued: new Set<string>(), held: new Map<string, string[]>() })),
}));

vi.mock('./scope', () => ({ loadRemovalCandidates: mocks.loadRemovalCandidates }));
vi.mock('./refusals', () => ({
  findManagedDevices: vi.fn(async () => new Set()),
  findPolicySkips: vi.fn(async () => new Map()),
  findOpenUninstalls: mocks.findOpenUninstalls,
}));
vi.mock('../featureConfigResolver', () => ({
  resolveSoftwarePolicyWinnersForDevices: mocks.winners,
  resolveSecurityAgentsLinksForDevices: vi.fn(async () => new Map()),
}));
vi.mock('../softwarePolicyCoverage', () => ({ getSoftwarePolicyCoverage: mocks.getSoftwarePolicyCoverage }));
vi.mock('../../db', () => {
  // Each select resolves to the next queued row set, however it is chained.
  const chain = (): unknown => {
    const rows = () => Promise.resolve(mocks.dbRows.shift() ?? []);
    const node: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit']) node[m] = () => node;
    node.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => rows().then(ok, bad);
    return node;
  };
  return { db: { select: () => chain() }, runOutsideDbContext: (fn: () => unknown) => fn() };
});

import { assemblePreview, buildRemovalPreview, classifyCandidates, type RefusalSets } from './preview';
import type { RemovalCandidate } from './scope';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';

function candidate(n: number, over: Partial<RemovalCandidate> = {}): RemovalCandidate {
  return {
    deviceId: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
    orgId: ORG_A,
    siteId: 'site-1',
    hostname: `host-${String(n).padStart(4, '0')}`,
    status: 'online',
    versions: ['1.0'],
    rows: [{ name: 'Example App', vendor: 'Example', version: '1.0', catalogId: null }],
    ambiguous: false,
    ...over,
  };
}

const noRefusals: RefusalSets = { managed: new Set(), policy: new Map(), alreadyQueued: new Set() };

describe('classifyCandidates', () => {
  it('names one reason per device, in order: sites, protected, decommissioned, managed, policy, ambiguous, queued', () => {
    const c = [
      candidate(1, { siteId: 'site-2' }),
      candidate(2, { status: 'decommissioned' }),
      candidate(3),
      candidate(4),
      candidate(5),
      candidate(6, { ambiguous: true }),
      candidate(7),
      candidate(8),
    ];
    const refusals: RefusalSets = {
      managed: new Set([c[2]!.deviceId]),
      policy: new Map([[c[3]!.deviceId, 'approved'], [c[4]!.deviceId, 'installed_by_policy']]),
      alreadyQueued: new Set([c[6]!.deviceId, c[2]!.deviceId]),
    };
    const out = classifyCandidates(c, refusals, { allowedSiteIds: ['site-1'], protectedTitle: false });
    expect(c.map((d) => out.get(d.deviceId) ?? null)).toEqual([
      'outside_sites', 'decommissioned', 'managed', 'approved', 'installed_by_policy', 'ambiguous', 'already_queued', null,
    ]);
  });

  it('a protected title skips every device in the caller\'s sites as protected', () => {
    const c = [candidate(1), candidate(2, { status: 'decommissioned' }), candidate(3, { siteId: 'site-9' })];
    const out = classifyCandidates(c, noRefusals, { allowedSiteIds: ['site-1'], protectedTitle: true });
    expect(c.map((d) => out.get(d.deviceId))).toEqual(['protected', 'protected', 'outside_sites']);
  });

  it('outside_sites is counted only for users who have a ceiling', () => {
    const c = [candidate(1, { siteId: 'site-2' })];
    expect(classifyCandidates(c, noRefusals, { allowedSiteIds: null, protectedTitle: false }).get(c[0]!.deviceId)).toBeUndefined();
  });
});

describe('assemblePreview', () => {
  const names = new Map([[ORG_A, 'Alpha'], [ORG_B, 'Beta']]);

  it('caps deviceIds at 500 and sets capped with the true total', () => {
    const c = Array.from({ length: 620 }, (_, i) => candidate(i));
    const preview = assemblePreview(c, new Map(), names);
    expect(preview.totalDevices).toBe(620);
    expect(preview.capped).toBe(true);
    expect(preview.orgs).toHaveLength(1);
    expect(preview.orgs[0]!.deviceIds).toHaveLength(500);
    expect(preview.orgs[0]!.totalDevices).toBe(620);
    expect(preview.orgs[0]!.capped).toBe(true);
  });

  it('the 500 cap is shared across organizations', () => {
    const c = [
      ...Array.from({ length: 300 }, (_, i) => candidate(i)),
      ...Array.from({ length: 300 }, (_, i) => candidate(1000 + i, { orgId: ORG_B })),
    ];
    const preview = assemblePreview(c, new Map(), names);
    expect(preview.orgs.map((o) => o.deviceIds.length)).toEqual([300, 200]);
    expect(preview.orgs.map((o) => o.capped)).toEqual([false, true]);
    expect(preview.totalDevices).toBe(600);
    expect(preview.capped).toBe(true);
  });

  it('returns 10 samples', () => {
    const c = Array.from({ length: 25 }, (_, i) => candidate(i));
    const org = assemblePreview(c, new Map(), names).orgs[0]!;
    expect(org.samples).toHaveLength(10);
    expect(org.samples[0]).toEqual({ deviceId: c[0]!.deviceId, hostname: 'host-0000' });
  });

  it('counts offline devices', () => {
    const c = [candidate(1, { status: 'offline' }), candidate(2, { status: 'offline' }), candidate(3)];
    expect(assemblePreview(c, new Map(), names).orgs[0]!.offlineCount).toBe(2);
  });

  it('all organizations returns one entry per organization, with skipped counts and versions', () => {
    const c = [
      candidate(1, { versions: ['1.0', '2.0'] }),
      candidate(2),
      candidate(3, { orgId: ORG_B, versions: [] }),
    ];
    const skips = new Map([[c[1]!.deviceId, 'ambiguous' as const]]);
    const preview = assemblePreview(c, skips, names);
    expect(preview.orgs.map((o) => [o.orgName, o.deviceIds.length])).toEqual([['Alpha', 1], ['Beta', 1]]);
    expect(preview.orgs[0]!.skipped).toEqual({ ambiguous: 1 });
    expect(preview.orgs[0]!.versionsByDevice).toEqual({ [c[0]!.deviceId]: ['1.0', '2.0'] });
    expect(preview.orgs[1]!.versionsByDevice).toEqual({ [c[2]!.deviceId]: [] });
  });

  it('an organization whose every device is skipped still appears with its reasons', () => {
    const c = [candidate(1, { orgId: ORG_B })];
    const preview = assemblePreview(c, new Map([[c[0]!.deviceId, 'protected' as const]]), names);
    expect(preview.orgs).toEqual([expect.objectContaining({ orgId: ORG_B, deviceIds: [], totalDevices: 0, skipped: { protected: 1 } })]);
    expect(preview.totalDevices).toBe(0);
  });
});

describe('held automatic uninstalls (#14841)', () => {
  const names = new Map([[ORG_A, 'Alpha'], [ORG_B, 'Beta']]);

  it('counts per organization the devices whose held automatic uninstall the removal replaces', () => {
    const c = [candidate(1), candidate(2), candidate(3), candidate(4, { orgId: ORG_B })];
    const held = new Map([[c[0]!.deviceId, ['cmd-1', 'cmd-2']], [c[2]!.deviceId, ['cmd-3']]]);
    // A skipped device keeps its automatic uninstall, so it is not counted.
    const preview = assemblePreview(c, new Map([[c[2]!.deviceId, 'managed' as const]]), names, held);
    expect(preview.orgs.map((o) => o.replacesWaiting)).toEqual([1, 0]);
  });

  it('counts only devices the capped list would remove', () => {
    const c = Array.from({ length: 510 }, (_, i) => candidate(i));
    const held = new Map(c.map((d) => [d.deviceId, ['cmd']]));
    expect(assemblePreview(c, new Map(), names, held).orgs[0]!.replacesWaiting).toBe(500);
  });

  it('the preview reads them without locking', async () => {
    mocks.loadRemovalCandidates.mockResolvedValue([candidate(1), candidate(2)]);
    mocks.dbRows = [[{ id: ORG_A, name: 'Org A' }]];
    mocks.findOpenUninstalls.mockResolvedValueOnce({
      alreadyQueued: new Set([candidate(2).deviceId]), held: new Map([[candidate(1).deviceId, ['cmd-1']]]),
    });
    const preview = await buildRemovalPreview({
      scope: { orgCondition: undefined, allowedSiteIds: null, orgWideGovernance: false }, title: { name: 'Example App' },
    });
    expect(preview.orgs[0]).toMatchObject({ deviceIds: [candidate(1).deviceId], replacesWaiting: 1, skipped: { already_queued: 1 } });
    expect(mocks.findOpenUninstalls).toHaveBeenLastCalledWith(expect.any(Array), 'Example App', { lock: false });
  });
});

describe('buildRemovalPreview keep-removing coverage', () => {
  beforeEach(() => {
    mocks.loadRemovalCandidates.mockReset();
    mocks.getSoftwarePolicyCoverage.mockReset();
    mocks.dbRows = [];
    mocks.loadRemovalCandidates.mockResolvedValue([candidate(1), candidate(2)]);
    mocks.getSoftwarePolicyCoverage.mockResolvedValue({ appliesToDeviceCount: 2, overriddenBy: [] });
  });

  const title = { name: 'Example App', vendor: 'Example' };

  it('an organization-wide scope gets keepRemovingCoverage for the requested organization', async () => {
    // loadOrgNames, then the Default Blocklist lookup.
    mocks.dbRows = [[{ id: ORG_A, name: 'Org A' }], [{ id: 'policy-1', remediationOptions: {} }]];
    const preview = await buildRemovalPreview({
      scope: { orgCondition: undefined, allowedSiteIds: null, orgWideGovernance: true },
      title,
      orgId: ORG_A,
    });
    expect(preview.orgs[0]?.keepRemovingCoverage).toEqual({
      governedByDefaultBlocklist: 2,
      otherPolicies: [],
      autoUninstallAlreadyOn: false,
    });
  });

  it('an empty site list previews no device and counts every posted id as outside the caller\'s sites', async () => {
    const preview = await buildRemovalPreview({
      scope: { orgCondition: undefined, allowedSiteIds: [], orgWideGovernance: false },
      title,
      orgId: ORG_A,
      deviceIds: ['a', 'b', 'c'],
    });
    expect(preview).toEqual({ orgs: [], totalDevices: 0, capped: false, selection: { skipped: { outside_sites: 3 }, dropped: 0 } });
    expect(mocks.loadRemovalCandidates).not.toHaveBeenCalled();
  });

  it('a caller limited to exact devices gets no keepRemovingCoverage: /keep-removing refuses that caller too', async () => {
    mocks.dbRows = [[{ id: ORG_A, name: 'Org A' }], [{ id: 'policy-1', remediationOptions: {} }]];
    const preview = await buildRemovalPreview({
      scope: { orgCondition: undefined, allowedSiteIds: null, orgWideGovernance: false },
      title,
      orgId: ORG_A,
    });
    expect(preview.orgs[0]?.deviceIds).toHaveLength(2);
    expect(preview.orgs[0]).not.toHaveProperty('keepRemovingCoverage');
    expect(mocks.getSoftwarePolicyCoverage).not.toHaveBeenCalled();
  });

  it('a scope limited to some sites gets no keepRemovingCoverage: keep removing refuses that caller', async () => {
    mocks.dbRows = [[{ id: ORG_A, name: 'Org A' }], [{ id: 'policy-1', remediationOptions: {} }]];
    const preview = await buildRemovalPreview({
      scope: { orgCondition: undefined, allowedSiteIds: ['site-1'], orgWideGovernance: false },
      title,
      orgId: ORG_A,
    });
    expect(preview.orgs[0]?.deviceIds).toHaveLength(2);
    expect(preview.orgs[0]).not.toHaveProperty('keepRemovingCoverage');
    expect(mocks.getSoftwarePolicyCoverage).not.toHaveBeenCalled();
  });
});

// The real findPolicySkips over policy rows as the database returns them.
describe('findPolicySkips reads every list', () => {
  const app = { name: 'Example App' };
  type Row = Record<string, unknown> & { id: string };
  const policy = (id: string, mode: 'allowlist' | 'blocklist', rules: Record<string, unknown>, over: Record<string, unknown> = {}): Row => ({
    id, mode, orgId: ORG_A, partnerId: null, name: `Custom ${id}`, managedByLinkId: null, remediationOptions: null,
    rules: { software: [], ...rules }, ...over,
  });
  const allowlist = (rules: Record<string, unknown>, over = {}) => policy('allow', 'allowlist', rules, { name: 'Default Allowlist', ...over });
  const blocklist = (rules: Record<string, unknown>, over = {}) => policy('block', 'blocklist', rules, { name: 'Default Blocklist', ...over });

  /** The skip of the one device that `governing` decides. */
  async function skip(policies: Row[], governing: string | null = null, versions = ['1.0']) {
    const { findPolicySkips } = await vi.importActual<typeof import('./refusals')>('./refusals');
    const device = candidate(1, { versions, rows: versions.map((version) => ({ name: 'Example App', vendor: 'Example', version, catalogId: null })) });
    mocks.dbRows = [[{ id: ORG_A, partnerId: null }], policies];
    mocks.winners.mockReset().mockResolvedValue(new Map([[device.deviceId, governing ? { featurePolicyId: governing } : null]]));
    return (await findPolicySkips([device])).get(device.deviceId) ?? null;
  }

  it('a denial is asked before an approval', async () => {
    // An approved title under a denied wildcard, on one list and across the two.
    expect(await skip([allowlist({ software: [app], denied: [{ name: 'Example*' }] })], 'allow')).toBeNull();
    expect(await skip([blocklist({ software: [{ name: 'Example*' }], approved: [app] })], 'block')).toBeNull();
    for (const governing of ['allow', 'block', null]) {
      expect(await skip([allowlist({ software: [app] }), blocklist({ software: [{ name: 'Example*' }] })], governing)).toBeNull();
    }
    // The governing policy denies what a default list allows.
    expect(await skip([policy('msp', 'blocklist', { software: [app] }), allowlist({ software: [app] })], 'msp')).toBeNull();
    expect(await skip([policy('msp', 'allowlist', { denied: [app] }), allowlist({ software: [app] })], 'msp')).toBeNull();
    // A denial of another version is none here.
    expect(await skip([allowlist({ software: [app], denied: [{ ...app, minVersion: '2.0' }] })], 'allow')).toBe('approved');
  });

  it('approved on a blocklist is a skip', async () => {
    expect(await skip([blocklist({ approved: [app] })], 'block')).toBe('approved');
    expect(await skip([blocklist({ approved: [app] })])).toBe('approved');
    expect(await skip([policy('msp', 'blocklist', { approved: [app] })], 'msp')).toBe('approved');
    // A list that decides nothing here, and is no default list, says nothing.
    expect(await skip([policy('msp', 'blocklist', { approved: [app] })])).toBeNull();
  });

  it('a device that holds an approved version beside a denied one is left alone, on one list and across the two', async () => {
    const old = [{ name: 'Example*', maxVersion: '1.9' }];
    const across = [allowlist({ software: [app] }), blocklist({ software: old })];
    for (const governing of ['allow', 'block', null]) {
      expect(await skip(across, governing, ['1.0', '2.0'])).toBe('approved');
      expect(await skip(across, governing, ['1.0'])).toBeNull();
    }
    expect(await skip([policy('msp', 'allowlist', { software: [app], denied: old })], 'msp', ['1.0', '2.0'])).toBe('approved');
  });

  it('what the governing policy allows or installs stays, whatever a default list that does not govern denies', async () => {
    const denies = blocklist({ software: [app] });
    expect(await skip([policy('msp', 'allowlist', { software: [app] }), denies], 'msp')).toBe('approved');
    const installs = { software: [{ ...app, catalogId: 'c1' }] };
    const remediationOptions = { autoInstall: true };
    expect(await skip([policy('msp', 'allowlist', installs, { remediationOptions }), denies], 'msp')).toBe('installed_by_policy');
    expect(await skip([allowlist(installs, { remediationOptions }), denies], 'allow')).toBe('installed_by_policy');
  });

  it('a title that is only denied asks nothing about the governing policy', async () => {
    mocks.winners.mockReset();
    const { findPolicySkips } = await vi.importActual<typeof import('./refusals')>('./refusals');
    mocks.dbRows = [[{ id: ORG_A, partnerId: null }], [blocklist({ software: [app] })]];
    expect((await findPolicySkips([candidate(1)])).size).toBe(0);
    expect(mocks.winners).not.toHaveBeenCalled();
  });

  it('a title that no list names is not skipped', async () => {
    expect(await skip([allowlist({ software: [{ name: 'Other' }] }), blocklist({ approved: [{ name: 'Other' }] })], 'allow')).toBeNull();
  });
});
