import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each db.select() call takes the next queued outcome. The chain is thenable
// at every step, so `.where()` (awaited directly) and `.limit()` both resolve.
const queue: Array<{ rows?: unknown[]; error?: Error }> = [];

function chain(outcome: { rows?: unknown[]; error?: Error }) {
  const settle = () => (outcome.error ? Promise.reject(outcome.error) : Promise.resolve(outcome.rows ?? []));
  const node: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'innerJoin', 'limit', 'orderBy', 'for']) {
    node[method] = vi.fn(() => node);
  }
  node.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
    settle().then(onFulfilled, onRejected);
  return node;
}

vi.mock('../db', () => ({
  runAfterDbContextCommit: (_label: string, work: () => unknown) => work(),
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
  db: {
    select: vi.fn(() => chain(queue.shift() ?? { rows: [] })),
  },
}));

vi.mock('../db/schema', () => ({
  configPolicyAssignments: {},
  configPolicyEffectiveFeatureLinks: {},
  configurationPolicies: {},
  deviceGroupMemberships: {},
  devices: {},
  organizations: {},
}));

vi.mock('drizzle-orm', () => ({
  and: vi.fn(() => ({})),
  asc: vi.fn(() => ({})),
  eq: vi.fn(() => ({})),
  inArray: vi.fn(() => ({})),
  or: vi.fn(() => ({})),
}));

// The stored/admitted group read and the execution judgement are the shared
// helpers' own (integration-covered). Here the group read still consumes the
// queued membership outcome in its old position and every group row is kept, so
// these tests keep pinning resolution order, caching and revocation.
vi.mock('./executionGatedAssignments', async () => {
  const actual = await vi.importActual<typeof import('./devicePolicySet')>('./devicePolicySet');
  return {
    candidateGroupIdsForDevice: vi.fn(async (_id: string, passed?: { groupIds: string[]; admittedGroupIds?: string[] }) => {
      if (passed) return [...passed.groupIds, ...(passed.admittedGroupIds ?? [])];
      const { db } = await import('../db');
      const rows = (await (db.select as any)().from({}).where({})) as Array<{ groupId: string }>;
      return rows.map((r) => r.groupId);
    }),
    keepExecutionGroupAssignments: vi.fn(async (_id: string, rows: unknown[]) => [...rows]),
    executionCandidatesWithLink: vi.fn(async (set: never, featureType: never, rule: never) => actual.candidatesWithLink(set, featureType, rule)),
    withAdmittedGroups: vi.fn((set: unknown) => set),
  };
});

vi.mock('./configPolicyOwnership', () => ({
  policyOwnershipCondition: vi.fn(() => ({})),
}));

const revoke = vi.hoisted(() => vi.fn());
vi.mock('./helperPrincipalTokens', () => ({ revokePrincipalTokens: revoke }));

const redis = { get: vi.fn(), set: vi.fn(), eval: vi.fn() };
vi.mock('./redis', () => ({ getRedis: vi.fn(() => redis) }));

// The real resolver by default; a test can make it throw once.
vi.mock('./portalUrl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./portalUrl')>();
  return { portalBase: vi.fn(() => actual.portalBase()) };
});

import { buildHelperConfigUpdate, helperSettingsFromRows, stricterHelperSettings, withAssistPortalDefault, type HelperSettings } from './helperSettings';
import { portalBase } from './portalUrl';

/** Only the given URL decides portalBase(): no other candidate is set. */
function stubPortalEnv(appUrl: string) {
  vi.stubEnv('PUBLIC_PORTAL_URL', '');
  vi.stubEnv('DASHBOARD_URL', '');
  vi.stubEnv('PORTAL_BASE_PATH', '');
  vi.stubEnv('PUBLIC_APP_URL', appUrl);
}

/** No helper policy link matches, so the legacy org flag decides. */
function queueNoPolicyMatch() {
  queue.push(
    { rows: [{ orgId: 'org-1', siteId: 'site-1' }] }, // device
    { rows: [{ partnerId: 'partner-1' }] }, // org partner
    { rows: [] }, // group memberships
    { rows: [] }, // policy rows
  );
}

describe('buildHelperConfigUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queue.length = 0;
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue('OK');
  });

  it.each([false, true])('revokes only for whole-Assist disable (enabled=%s, assistantEnabled=false)', async enabled => {
    queueNoPolicyMatch();
    queue[3] = { rows: [{ level: 'device', assignmentPriority: 0, inlineSettings: { enabled, assistantEnabled: false } }] };
    queue.push({ rows: [{ id: 'dev-1' }] });
    await buildHelperConfigUpdate('dev-1', 'org-1');
    if (enabled) expect(revoke).not.toHaveBeenCalled();
    else expect(revoke).toHaveBeenCalledWith('dev-1', { reason: 'assist_disabled' });
  });

  it('resolves a disabled cache miss without a device row lock or credential write when revocation is disabled', async () => {
    queueNoPolicyMatch();
    const lockRow = { rows: [{ id: 'dev-1' }] };
    queue.push(lockRow);
    const settings = await buildHelperConfigUpdate('dev-1', 'org-1', {
      revokeOnDisable: false, loadOrgHelperSettings: async () => ({ enabled: false }),
    });
    expect(settings.enabled).toBe(false);
    expect(queue).toEqual([lockRow]);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('read-only settings probes leave credential writes to heartbeat and credential checks', async () => {
    queueNoPolicyMatch();
    const settings = await buildHelperConfigUpdate('dev-1', 'org-1', {
      skipCacheRead: true, skipCacheWrite: true, loadOrgHelperSettings: async () => ({ enabled: false }),
    });
    expect(settings.enabled).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('uses the org flag when no policy matches, and caches the result', async () => {
    queueNoPolicyMatch();
    queue.push({ rows: [{ settings: { helper: { enabled: true } } }] });

    const settings = await buildHelperConfigUpdate('dev-1', 'org-1');

    expect(settings.enabled).toBe(true);
    expect(redis.set).toHaveBeenCalledWith('helper:settings:v2:device:dev-1', expect.any(String), 'EX', 120);
  });

  it('caches a disabled answer only through the write that gives way to an invalidation (#14574)', async () => {
    queueNoPolicyMatch();
    queue.push({ rows: [{ settings: { helper: { enabled: false } } }] }, { rows: [{ id: 'dev-1' }] });

    expect((await buildHelperConfigUpdate('dev-1', 'org-1')).enabled).toBe(false);
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String), 2, 'helper:settings:v2:device:dev-1', 'policy-cache:invalidated:device:dev-1', expect.any(String), '120',
    );
  });

  it('skipCacheWrite: resolves the same value but never writes the device cache (#8616)', async () => {
    queueNoPolicyMatch();
    queue.push({ rows: [{ settings: { helper: { enabled: true } } }] });

    const settings = await buildHelperConfigUpdate('dev-1', 'org-1', { skipCacheWrite: true });

    expect(settings.enabled).toBe(true);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('surfaces a failed org-flag read instead of reporting the Helper disabled', async () => {
    queueNoPolicyMatch();
    queue.push({ error: new Error('connection terminated') });

    await expect(buildHelperConfigUpdate('dev-1', 'org-1')).rejects.toThrow('connection terminated');
  });

  it('does not cache anything when the org-flag read fails', async () => {
    queueNoPolicyMatch();
    queue.push({ error: new Error('connection terminated') });

    await buildHelperConfigUpdate('dev-1', 'org-1').catch(() => undefined);

    expect(redis.set).not.toHaveBeenCalled();
  });

  it('does not cache anything when the policy resolution fails', async () => {
    queue.push({ error: new Error('connection terminated') });

    await expect(buildHelperConfigUpdate('dev-1', 'org-1')).rejects.toThrow('connection terminated');
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('withAssistPortalDefault (Assist "Open Breeze Portal")', () => {
  const BASE: HelperSettings = { enabled: true, showOpenPortal: true, showDeviceInfo: true, showRequestSupport: true };

  afterEach(() => { vi.unstubAllEnvs(); });

  it('sends the customer portal base when no policy sets a portal link', () => {
    stubPortalEnv('https://app.example.test');
    expect(withAssistPortalDefault(BASE)).toEqual({ ...BASE, portalUrl: 'https://app.example.test/portal' });
  });

  it('keeps a policy-set portal link', () => {
    stubPortalEnv('https://app.example.test');
    const settings = { ...BASE, portalUrl: 'https://support.example.test' };
    expect(withAssistPortalDefault(settings)).toEqual(settings);
  });

  it('sends no link when the portal base is not https (the app would refuse it)', () => {
    stubPortalEnv('http://app.example.test');
    expect(withAssistPortalDefault(BASE)).toEqual(BASE);
    expect('portalUrl' in withAssistPortalDefault(BASE)).toBe(false);
  });

  it('sends no link and does not throw when the portal base cannot be built', () => {
    stubPortalEnv('https://app.example.test');
    vi.mocked(portalBase).mockImplementationOnce(() => { throw new Error('no host'); });
    expect(withAssistPortalDefault(BASE)).toEqual(BASE);
  });

  it('defaults a cached settings object that predates the default, without changing it', () => {
    stubPortalEnv('https://app.example.test');
    const cached = { ...BASE };
    expect(withAssistPortalDefault(cached).portalUrl).toBe('https://app.example.test/portal');
    expect(cached).toEqual(BASE);
  });

  it('the device cache never stores the default', async () => {
    stubPortalEnv('https://app.example.test');
    queue.length = 0;
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue('OK');
    queueNoPolicyMatch();
    queue.push({ rows: [{ settings: { helper: { enabled: true } } }] });

    const settings = await buildHelperConfigUpdate('dev-1', 'org-1');

    expect(settings.portalUrl).toBeUndefined();
    const written = redis.set.mock.calls.find(([key]) => key === 'helper:settings:v2:device:dev-1');
    expect(written).toBeDefined();
    expect(JSON.stringify(written)).not.toContain('example.test/portal');
  });
});

describe('endpointMessaging rollout flag (#8741)', () => {
  const row = (inlineSettings: unknown) => [{ level: 'organization', assignmentPriority: 0, inlineSettings }];

  it('defaults to disabled when the policy does not mention it', () => {
    expect(helperSettingsFromRows(row({ enabled: true }))?.endpointMessaging).toEqual({ enabled: false, allowUserReply: true });
  });

  it('maps an explicit endpointMessaging.enabled from the winning policy', () => {
    expect(helperSettingsFromRows(row({ enabled: true, endpointMessaging: { enabled: true } }))?.endpointMessaging)
      .toEqual({ enabled: true, allowUserReply: true });
  });

  it('ignores a non-boolean value (fail closed)', () => {
    expect(helperSettingsFromRows(row({ endpointMessaging: { enabled: 'yes' } }))?.endpointMessaging)
      .toEqual({ enabled: false, allowUserReply: true });
  });
});

describe('endpointMessaging.allowUserReply chat toggle (#8743)', () => {
  const row = (inlineSettings: unknown) => [{ level: 'organization', assignmentPriority: 0, inlineSettings }];

  it('defaults ON when the policy does not mention it (owner decision: org toggle, default on)', () => {
    expect(helperSettingsFromRows(row({ endpointMessaging: { enabled: true } }))?.endpointMessaging?.allowUserReply).toBe(true);
  });

  it('honours an explicit false from the winning policy', () => {
    expect(helperSettingsFromRows(row({ endpointMessaging: { enabled: true, allowUserReply: false } }))?.endpointMessaging)
      .toEqual({ enabled: true, allowUserReply: false });
  });

  it('treats a present but non-boolean value as off (fail closed)', () => {
    expect(helperSettingsFromRows(row({ endpointMessaging: { enabled: true, allowUserReply: 'yes' } }))?.endpointMessaging?.allowUserReply)
      .toBe(false);
  });
});

describe('Assist policy fields (#13240 W02)', () => {
  const ASSIST = {
    assistantEnabled: false,
    firstTab: 'requests',
    firstRunNotice: true,
    customLinks: [{ label: 'Status', url: 'https://status.example.test' }],
  };

  it('helperSettingsFromRows resolves the four new fields by level then priority', () => {
    const resolved = helperSettingsFromRows([
      { level: 'partner', assignmentPriority: 0, inlineSettings: { enabled: true, assistantEnabled: true, firstTab: 'computer' } },
      { level: 'organization', assignmentPriority: 5, inlineSettings: { enabled: true, firstTab: 'assistant' } },
      { level: 'organization', assignmentPriority: 1, inlineSettings: { enabled: true, ...ASSIST } },
    ]);
    expect(resolved).toMatchObject(ASSIST);
  });

  it('defaults when the winning policy is silent: assistant on, Home first, no notice, no links', () => {
    expect(helperSettingsFromRows([{ level: 'organization', assignmentPriority: 0, inlineSettings: { enabled: true } }]))
      .toMatchObject({ assistantEnabled: true, firstTab: 'home', firstRunNotice: false, customLinks: [] });
  });

  it('drops stored values Assist must not receive (wrong types, unknown tab, unsafe or excess links)', () => {
    const links = Array.from({ length: 9 }, (_, i) => ({ label: `L${i}`, url: `https://example.test/${i}` }));
    const resolved = helperSettingsFromRows([{
      level: 'organization',
      assignmentPriority: 0,
      inlineSettings: {
        assistantEnabled: 'no',
        firstTab: 'files',
        firstRunNotice: 'yes',
        customLinks: [{ label: 'Bad', url: 'javascript:alert(1)' }, { label: 'Old', url: 'http://example.test' }, ...links],
      },
    }]);
    expect(resolved).toMatchObject({ assistantEnabled: true, firstTab: 'home', firstRunNotice: false });
    expect(resolved?.customLinks).toEqual(links.slice(0, 8));
  });
});

describe('stricterHelperSettings', () => {
  const settings = (inlineSettings: Record<string, unknown>) =>
    helperSettingsFromRows([{ level: 'organization', assignmentPriority: 0, inlineSettings }])!;
  const [status, chat, wiki] = ['status', 'chat', 'wiki'].map((label) => ({ label, url: `https://${label}.example.test` }));

  it('gives what both give, whichever comes first, and takes the rest from the first', () => {
    const one = settings({
      enabled: true, showOpenPortal: false, showDeviceInfo: true, assistantEnabled: true, firstTab: 'requests', firstRunNotice: true,
      endpointMessaging: { enabled: true, allowUserReply: false }, customLinks: [status, chat], portalUrl: 'https://one.example.test',
    });
    const two = settings({
      enabled: true, showOpenPortal: true, showDeviceInfo: true, showRequestSupport: false, assistantEnabled: false,
      endpointMessaging: { enabled: true }, customLinks: [chat, wiki], portalUrl: 'https://two.example.test',
    });
    const both = {
      enabled: true, showOpenPortal: false, showDeviceInfo: true, showRequestSupport: false, assistantEnabled: false, firstRunNotice: true,
      endpointMessaging: { enabled: true, allowUserReply: false }, customLinks: [chat],
    };
    expect(stricterHelperSettings(one, two)).toEqual({ ...both, firstTab: 'requests', portalUrl: 'https://one.example.test', lifecycleMode: undefined });
    expect(stricterHelperSettings(two, one)).toMatchObject({ ...both, firstTab: 'home', portalUrl: 'https://two.example.test' });
  });

  it('is off when one of them is off', () => {
    expect(stricterHelperSettings(settings({ enabled: true }), settings({ enabled: false })).enabled).toBe(false);
    expect(stricterHelperSettings(settings({ enabled: false }), settings({ enabled: true })).enabled).toBe(false);
  });
});
