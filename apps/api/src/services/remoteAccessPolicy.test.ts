import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./configurationPolicy', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    resolveEffectiveConfig: vi.fn(),
  };
});

vi.mock('./invalidStoredSettingsReport', () => ({ reportInvalidStoredSettings: vi.fn() }));

vi.mock('./unassignedPool/deliveryEligibility', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    isParkedDevice: vi.fn(async () => false),
  };
});

const dbState = vi.hoisted(() => ({ inContext: false, deferred: [] as Array<() => unknown>, savepointDepth: 0, savepointsOpened: 0 }));
vi.mock('../db', () => ({
  db: { execute: vi.fn() },
  withDbTransaction: async (fn: () => Promise<unknown>) => {
    dbState.savepointDepth += 1;
    dbState.savepointsOpened += 1;
    try {
      return await fn();
    } finally {
      dbState.savepointDepth -= 1;
    }
  },
  // Outside a context the real helper runs deferred work at once; inside one it
  // waits for the transaction to settle — tests flush `deferred` to model COMMIT.
  runAfterDbContextExit: (_label: string, work: () => unknown) => {
    if (dbState.inContext) dbState.deferred.push(work);
    else work();
  },
  // #8636 — the cluster invalidator announces after commit; no bus here, so run it at once.
  runAfterDbContextCommit: (_label: string, work: () => unknown) => { work(); },
}));

import { getRemoteAccessBaseline } from './policyBaselineDefaults';
import { isParkedDevice } from './unassignedPool/deliveryEligibility';
import {
  checkRemoteAccess,
  resolveRemoteAccessForDevice,
  invalidateRemoteAccessCache,
  HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS,
  clampSettings,
  resetRemoteAccessClampWarningsForTests,
  MIN_MAX_SESSION_DURATION_HOURS,
  MAX_MAX_SESSION_DURATION_HOURS,
  resolveDesktopSessionPolicy,
} from './remoteAccessPolicy';
import { resolveEffectiveConfig } from './configurationPolicy';
import { reportInvalidStoredSettings } from './invalidStoredSettingsReport';
import { ClusterCacheBus, __setClusterCacheBusForTests } from './clusterCacheBus';
import { getClusterCacheTarget } from './clusterCacheRegistry';

// Guards the security-sensitive default: Remote Desktop / VNC / Remote Tools
// must stay ON-by-default after sourcing DEFAULTS from the canonical module.
describe('remote access baseline defaults (single source of truth)', () => {
  it('keeps the permissive remote capabilities ON by default', () => {
    const d = getRemoteAccessBaseline();
    expect(d.webrtcDesktop).toBe(true);
    expect(d.vncRelay).toBe(true);
    expect(d.remoteTools).toBe(true);
    expect(d.enableProxy).toBe(true);
    expect(d.autoEnableProxy).toBe(false);
    expect(d.maxConcurrentTunnels).toBe(5);
    expect(d.idleTimeoutMinutes).toBe(30); // #10422
    expect(d.maxSessionDurationHours).toBe(8);
    expect(d.clipboardViewerToHost).toBe(true);
  });
});

// #10422: the normal default (no remote_access policy anywhere) idles out at
// 30 min, while the failsafe used when resolution THROWS stays at 5 min.
describe('resolveDesktopSessionPolicy idle timeout (#10422)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
  });

  it('ships the 30-minute baseline idle timeout when no policy is assigned', async () => {
    const deviceId = `test-device-idle-baseline-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce(
      { deviceId, features: {}, inheritanceChain: [] } as never,
    );
    const policy = await resolveDesktopSessionPolicy(deviceId);
    expect(policy.idleTimeoutMinutes).toBe(30);
    expect(policy.maxSessionDurationHours).toBe(8);
  });

  it('keeps the restrictive 5-minute failsafe when resolution throws', async () => {
    const deviceId = `test-device-idle-failsafe-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockRejectedValueOnce(new Error('config engine down'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const policy = await resolveDesktopSessionPolicy(deviceId);
      expect(policy).toEqual({
        clipboard: { hostToViewer: false, viewerToHost: false },
        audio: { hostToViewer: false },
        idleTimeoutMinutes: 5,
        maxSessionDurationHours: 8,
      });
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('sound from the device (audioHostToViewer)', () => {
  let deviceId = '';
  let seq = 0;
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
    deviceId = `test-device-audio-${++seq}`;
  });

  const stored = (inlineSettings: unknown) => ({ inlineSettings, sourceLevel: 'organization', sourcePolicyName: 'P', sourcePolicyId: 'policy-audio' });
  const resolveWith = (features: Record<string, unknown>, restrictOnlyFeatures?: Record<string, unknown>) =>
    vi.mocked(resolveEffectiveConfig).mockResolvedValue({ deviceId, features, restrictOnlyFeatures, inheritanceChain: [] } as never);

  it.each([true, false])('ships a stored %s to the desktop session', async (audioHostToViewer) => {
    resolveWith({ remote_access: stored({ audioHostToViewer }) });
    expect((await resolveDesktopSessionPolicy(deviceId)).audio).toEqual({ hostToViewer: audioHostToViewer });
  });

  it('gives a stored policy without the field the baseline and keeps its other settings', async () => {
    resolveWith({ remote_access: stored({ vncRelay: false, clipboardHostToViewer: false, idleTimeoutMinutes: 10 }) });
    const { settings } = await resolveRemoteAccessForDevice(deviceId);
    expect(settings).toMatchObject({
      audioHostToViewer: getRemoteAccessBaseline().audioHostToViewer,
      vncRelay: false,
      clipboardHostToViewer: false,
      idleTimeoutMinutes: 10,
    });
  });

  it.each(['yes', 1, null, {}])('reads a stored %j as not allowed and keeps the other settings', async (audioHostToViewer) => {
    resolveWith({ remote_access: stored({ audioHostToViewer, vncRelay: false, idleTimeoutMinutes: 10 }) });
    const { settings, policyId } = await resolveRemoteAccessForDevice(deviceId);
    expect(policyId).toBe('policy-audio');
    expect(settings).toMatchObject({ audioHostToViewer: false, vncRelay: false, idleTimeoutMinutes: 10, remoteTools: true });
  });

  it('a restricting policy can turn sound off, not on', async () => {
    resolveWith({ remote_access: stored({ audioHostToViewer: true }) }, { remote_access: stored({ audioHostToViewer: false }) });
    expect((await resolveDesktopSessionPolicy(deviceId)).audio.hostToViewer).toBe(false);
    invalidateRemoteAccessCache();
    resolveWith({ remote_access: stored({ audioHostToViewer: false }) }, { remote_access: stored({ audioHostToViewer: true }) });
    expect((await resolveDesktopSessionPolicy(deviceId)).audio.hostToViewer).toBe(false);
  });
});

describe('resolveRemoteAccessForDevice savepoint option (#8997)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
  });

  const effective = (deviceId: string) => ({ deviceId, features: {}, inheritanceChain: [] }) as never;

  it('runs the cache-miss read inside a savepoint when asked', async () => {
    const deviceId = `test-device-sp-${Date.now()}`;
    let depth = -1;
    vi.mocked(resolveEffectiveConfig).mockImplementationOnce(async () => {
      depth = dbState.savepointDepth;
      return effective(deviceId);
    });
    await resolveRemoteAccessForDevice(deviceId, { savepoint: true });
    expect(depth).toBe(1);
  });

  it('takes no savepoint without the option, or on a cache hit', async () => {
    const deviceId = `test-device-sp2-${Date.now()}`;
    let depth = -1;
    vi.mocked(resolveEffectiveConfig).mockImplementationOnce(async () => {
      depth = dbState.savepointDepth;
      return effective(deviceId);
    });
    await resolveRemoteAccessForDevice(deviceId);
    expect(depth).toBe(0);
    const before = dbState.savepointsOpened;
    await resolveRemoteAccessForDevice(deviceId, { savepoint: true });
    expect(dbState.savepointsOpened).toBe(before);
  });
});

describe('resolveRemoteAccessForDevice no-policy fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
  });

  it('resolves permissive defaults when no remote_access feature is assigned', async () => {
    const deviceId = `test-device-nopolicy-${Date.now()}`;

    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      inheritanceChain: [],
    });

    const result = await resolveRemoteAccessForDevice(deviceId);
    expect(result.settings.webrtcDesktop).toBe(true);
    expect(result.settings.vncRelay).toBe(true);
    expect(result.settings.remoteTools).toBe(true);
    expect(result.policyName).toBeNull();
    expect(result.policyId).toBeNull();
  });

  it('reports resolved:true when an effective config was found (no policy is a decision), from a miss and from the cache (#8616)', async () => {
    const deviceId = `test-device-resolved-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({ deviceId, features: {}, inheritanceChain: [] });

    expect((await resolveRemoteAccessForDevice(deviceId)).resolved).toBe(true);
    const cached = await resolveRemoteAccessForDevice(deviceId);
    expect(cached.resolved).toBe(true);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(1);
  });

  it('reports resolved:false with the defaults when no effective config was found, and does not cache it (#8616)', async () => {
    const deviceId = `test-device-unresolved-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);

    const result = await resolveRemoteAccessForDevice(deviceId);
    expect(result.resolved).toBe(false);
    // The defaults are still returned for the existing callers (unchanged).
    expect(result.settings.vncRelay).toBe(true);
    expect((await resolveRemoteAccessForDevice(deviceId)).resolved).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });

  it('bypasses a stale allowed cache entry for live continuation checks', async () => {
    const deviceId = `test-device-policy-transition-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce({ deviceId, features: {}, inheritanceChain: [] })
      .mockResolvedValueOnce({
        deviceId,
        features: {
          remote_access: {
            inlineSettings: { webrtcDesktop: false },
            sourcePolicyName: 'Disabled now',
            sourcePolicyId: 'policy-disabled',
          },
        },
        inheritanceChain: [],
      } as any);

    await expect(checkRemoteAccess(deviceId, 'webrtcDesktop')).resolves.toEqual({ allowed: true });
    await expect(checkRemoteAccess(deviceId, 'webrtcDesktop', { bypassCache: true }))
      .resolves.toMatchObject({ allowed: false, policyId: 'policy-disabled' });
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });
});

describe('resolveRemoteAccessForDevice with a restrict-only remote_access row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
  });

  const restriction = (inlineSettings: Record<string, unknown>) => ({
    featureType: 'remote_access',
    inlineSettings,
    sourcePolicyName: 'Kiosk lock-down',
    sourcePolicyId: 'policy-kiosk',
    sourceLevel: 'device_group',
    sourceTargetId: 'grp-1',
  });

  it('applies the restriction over the baseline when no other remote_access policy applies', async () => {
    const deviceId = `test-device-restrict-baseline-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: false, remoteTools: false }) },
      inheritanceChain: [],
    } as any);

    const result = await resolveRemoteAccessForDevice(deviceId);
    expect(result.settings.webrtcDesktop).toBe(false);
    expect(result.settings.remoteTools).toBe(false);
    // Not named by the restriction, so the baseline stands.
    expect(result.settings.vncRelay).toBe(true);
  });

  it('takes the more restrictive value per capability from the winner and the restriction', async () => {
    const deviceId = `test-device-restrict-merge-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {
        remote_access: {
          featureType: 'remote_access',
          inlineSettings: { webrtcDesktop: true, vncRelay: false, idleTimeoutMinutes: 0, maxSessionDurationHours: 4 },
          sourcePolicyName: 'Org default',
          sourcePolicyId: 'policy-org',
        },
      },
      restrictOnlyFeatures: {
        remote_access: restriction({ webrtcDesktop: false, vncRelay: true, idleTimeoutMinutes: 15, maxSessionDurationHours: 10 }),
      },
      inheritanceChain: [],
    } as any);

    const { settings } = await resolveRemoteAccessForDevice(deviceId);
    expect(settings.webrtcDesktop).toBe(false);
    expect(settings.vncRelay).toBe(false);
    // 0 means "never idle out", so any positive timeout is the stricter one.
    expect(settings.idleTimeoutMinutes).toBe(15);
    expect(settings.maxSessionDurationHours).toBe(4);
  });

  it('never widens the winner: a restriction that allows more changes nothing', async () => {
    const deviceId = `test-device-restrict-widen-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {
        remote_access: {
          featureType: 'remote_access',
          inlineSettings: { webrtcDesktop: false, clipboardHostToViewer: false },
          sourcePolicyName: 'Org default',
          sourcePolicyId: 'policy-org',
        },
      },
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: true, clipboardHostToViewer: true }) },
      inheritanceChain: [],
    } as any);

    const { settings } = await resolveRemoteAccessForDevice(deviceId);
    expect(settings.webrtcDesktop).toBe(false);
    expect(settings.clipboardHostToViewer).toBe(false);
  });

  it('denies a capability the restriction turns off and names the restricting policy', async () => {
    const deviceId = `test-device-restrict-deny-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {
        remote_access: {
          featureType: 'remote_access',
          inlineSettings: { webrtcDesktop: true },
          sourcePolicyName: 'Org default',
          sourcePolicyId: 'policy-org',
        },
      },
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: false }) },
      inheritanceChain: [],
    } as any);

    await expect(checkRemoteAccess(deviceId, 'webrtcDesktop')).resolves.toMatchObject({
      allowed: false,
      policyId: 'policy-kiosk',
      policyName: 'Kiosk lock-down',
    });
  });

  it('denies the network proxy when the restriction turns it off, over a winner that allows it', async () => {
    const deviceId = `test-device-restrict-proxy-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {
        remote_access: {
          featureType: 'remote_access',
          inlineSettings: { enableProxy: true, autoEnableProxy: true },
          sourcePolicyName: 'Org default',
          sourcePolicyId: 'policy-org',
        },
      },
      restrictOnlyFeatures: { remote_access: restriction({ enableProxy: false, autoEnableProxy: false }) },
      inheritanceChain: [],
    } as any);

    await expect(checkRemoteAccess(deviceId, 'proxy')).resolves.toMatchObject({
      allowed: false,
      policyId: 'policy-kiosk',
    });
    const { settings } = await resolveRemoteAccessForDevice(deviceId);
    expect(settings.enableProxy).toBe(false);
    expect(settings.autoEnableProxy).toBe(false);
  });

  it('treats a malformed restriction as the most restrictive settings, never as the open baseline', async () => {
    const deviceId = `test-device-restrict-malformed-${Date.now()}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: 'yes', maxSessionDurationHours: -3 }) },
      inheritanceChain: [],
    } as any);

    const { settings } = await resolveRemoteAccessForDevice(deviceId);
    expect(settings).toMatchObject({
      webrtcDesktop: false,
      vncRelay: false,
      remoteTools: false,
      clipboardHostToViewer: false,
      audioHostToViewer: false,
      clipboardViewerToHost: false,
      enableProxy: false,
      autoEnableProxy: false,
      defaultAllowedPorts: [],
      maxConcurrentTunnels: 0,
    });
    await expect(checkRemoteAccess(deviceId, 'remoteTools')).resolves.toMatchObject({
      allowed: false,
      policyId: 'policy-kiosk',
    });
    warn.mockRestore();
  });

  it('records an unreadable restriction in the audit log and marks it unreadable', async () => {
    const deviceId = `test-device-restrict-journal-${Date.now()}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      restrictOnlyFeatures: {
        remote_access: { ...restriction({ webrtcDesktop: 'yes' }), featureLinkId: 'link-kiosk', deviceOrgId: 'org-1' },
      },
      inheritanceChain: [],
    } as any);

    const resolved = await resolveRemoteAccessForDevice(deviceId);
    expect(resolved.restriction).toMatchObject({ policyId: 'policy-kiosk', unreadable: true });
    expect(reportInvalidStoredSettings).toHaveBeenCalledTimes(1);
    expect(reportInvalidStoredSettings).toHaveBeenCalledWith({
      feature: 'remote_access',
      orgId: 'org-1',
      deviceId,
      featureLinkId: 'link-kiosk',
      sourcePolicyId: 'policy-kiosk',
      issues: ['webrtcDesktop'],
      fallback: 'every remote capability turned off',
    });
    warn.mockRestore();
  });

  it('records nothing for a readable restriction', async () => {
    const deviceId = `test-device-restrict-readable-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      restrictOnlyFeatures: {
        remote_access: { ...restriction({ webrtcDesktop: false }), featureLinkId: 'link-kiosk', deviceOrgId: 'org-1' },
      },
      inheritanceChain: [],
    } as any);

    const resolved = await resolveRemoteAccessForDevice(deviceId);
    expect(resolved.restriction).toMatchObject({ unreadable: false });
    expect(reportInvalidStoredSettings).not.toHaveBeenCalled();
  });

  it('ships the restricted clipboard and lifetime to the desktop session', async () => {
    const deviceId = `test-device-restrict-desktop-${Date.now()}`;
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce({
      deviceId,
      features: {},
      restrictOnlyFeatures: {
        remote_access: restriction({ clipboardViewerToHost: false, idleTimeoutMinutes: 10, maxSessionDurationHours: 2 }),
      },
      inheritanceChain: [],
    } as any);

    const policy = await resolveDesktopSessionPolicy(deviceId);
    expect(policy.clipboard.viewerToHost).toBe(false);
    expect(policy.idleTimeoutMinutes).toBe(10);
    expect(policy.maxSessionDurationHours).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 12 h hard cap — "0 = unlimited" is gone
// ---------------------------------------------------------------------------

describe('maxSessionDurationHours clamp [1, 12]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
    resetRemoteAccessClampWarningsForTests();
  });

  it('exposes the supported policy range', () => {
    expect(MIN_MAX_SESSION_DURATION_HOURS).toBe(1);
    expect(MAX_MAX_SESSION_DURATION_HOURS).toBe(12);
  });

  it('resolves a stored 0 ("unlimited") to the 12 h cap instead of no limit', () => {
    const clamped = clampSettings({
      ...getRemoteAccessBaseline(),
      maxSessionDurationHours: 0,
    });
    expect(clamped.maxSessionDurationHours).toBe(12);
  });

  it('clamps a stored value above 12 down to 12', () => {
    expect(
      clampSettings({ ...getRemoteAccessBaseline(), maxSessionDurationHours: 168 })
        .maxSessionDurationHours,
    ).toBe(12);
  });

  it('lets policy shorten the cap', () => {
    expect(
      clampSettings({ ...getRemoteAccessBaseline(), maxSessionDurationHours: 4 })
        .maxSessionDurationHours,
    ).toBe(4);
  });

  it('treats a negative or non-finite stored value as the cap, never as "disabled"', () => {
    expect(
      clampSettings({ ...getRemoteAccessBaseline(), maxSessionDurationHours: -1 })
        .maxSessionDurationHours,
    ).toBe(12);
    expect(
      clampSettings({ ...getRemoteAccessBaseline(), maxSessionDurationHours: Number.NaN })
        .maxSessionDurationHours,
    ).toBe(12);
  });

  it('keeps idleTimeoutMinutes = 0 meaning "disabled" (unchanged)', () => {
    expect(
      clampSettings({ ...getRemoteAccessBaseline(), idleTimeoutMinutes: 0 }).idleTimeoutMinutes,
    ).toBe(0);
  });

  it('logs the reconciliation warning once per policy, not on every resolve', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const settings = { ...getRemoteAccessBaseline(), maxSessionDurationHours: 0 };
    clampSettings(settings, { policyId: 'policy-a' });
    clampSettings(settings, { policyId: 'policy-a' });
    clampSettings(settings, { policyId: 'policy-b' });
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('keys the warning on the policy id alone, so many devices on one policy warn once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const settings = { ...getRemoteAccessBaseline(), maxSessionDurationHours: 0 };
    for (let i = 0; i < 50; i++) {
      clampSettings(settings, { policyId: 'policy-a', deviceId: `device-${i}` });
    }
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('warns at most once per process for policy-less resolves, never once per device', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const settings = { ...getRemoteAccessBaseline(), maxSessionDurationHours: 0 };
    clampSettings(settings, { deviceId: 'device-1' });
    clampSettings(settings, { deviceId: 'device-2' });
    clampSettings(settings, { policyId: null, deviceId: 'device-3' });
    clampSettings(settings);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does not warn for an in-range value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clampSettings({ ...getRemoteAccessBaseline(), maxSessionDurationHours: 8 }, { policyId: 'p' });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Devices parked in a holding org: no remote access, even with no policy rows
// ---------------------------------------------------------------------------

describe('checkRemoteAccess for a parked device', () => {
  const capabilities = ['webrtcDesktop', 'vncRelay', 'remoteTools', 'proxy'] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRemoteAccessCache();
    vi.mocked(resolveEffectiveConfig).mockResolvedValue({
      deviceId: 'any',
      features: {},
      inheritanceChain: [],
    });
  });

  for (const capability of capabilities) {
    for (const bypassCache of [false, true]) {
      it(`denies ${capability} (bypassCache=${bypassCache}) with no policy rows`, async () => {
        vi.mocked(isParkedDevice).mockResolvedValue(true);
        const result = await checkRemoteAccess('parked-device', capability, { bypassCache });
        expect(result.allowed).toBe(false);
        expect(result.code).toBe('DEVICE_PENDING_ASSIGNMENT');
        expect(result.reason).toMatch(/waiting to be assigned/i);
        expect(isParkedDevice).toHaveBeenCalledWith(expect.anything(), 'parked-device');
      });
    }
  }

  it('denies even when a cached allowed resolution exists for the device', async () => {
    vi.mocked(isParkedDevice).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(checkRemoteAccess('cached-device', 'remoteTools')).resolves.toEqual({ allowed: true });
    await expect(checkRemoteAccess('cached-device', 'remoteTools'))
      .resolves.toMatchObject({ allowed: false, code: 'DEVICE_PENDING_ASSIGNMENT' });
  });

  it('fails closed when the parked lookup errors', async () => {
    vi.mocked(isParkedDevice).mockRejectedValueOnce(new Error('db down'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await checkRemoteAccess('some-device', 'webrtcDesktop');
    expect(result.allowed).toBe(false);
    errSpy.mockRestore();
  });

  it('keeps a customer-org device with no policy rows allowed (control)', async () => {
    vi.mocked(isParkedDevice).mockResolvedValue(false);
    for (const capability of capabilities) {
      await expect(checkRemoteAccess('customer-device', capability)).resolves.toEqual({ allowed: true });
    }
  });
});

// ---------------------------------------------------------------------------
// #8053 — per-caller max age (heartbeat) and invalidation races
// ---------------------------------------------------------------------------

describe('remote access cache max age (#8053)', () => {
  const policy = (vncRelay: boolean) => ({
    deviceId: 'd',
    features: {
      remote_access: {
        inlineSettings: { vncRelay },
        sourcePolicyName: `relay ${vncRelay}`,
        sourcePolicyId: `policy-${vncRelay}`,
      },
    },
    inheritanceChain: [],
  }) as any;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-07T12:00:00Z'));
    invalidateRemoteAccessCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves the heartbeat across a 60 s beat while the default 30 s max age re-resolves', async () => {
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce(policy(true))
      .mockResolvedValueOnce(policy(false));

    await resolveRemoteAccessForDevice('beat-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    vi.setSystemTime(new Date('2026-10-07T12:01:01Z'));

    const heartbeat = await resolveRemoteAccessForDevice('beat-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    expect(heartbeat.settings.vncRelay).toBe(true);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(1);

    // A capability gate (default max age) never accepts that 61 s old entry.
    const gate = await resolveRemoteAccessForDevice('beat-device');
    expect(gate.settings.vncRelay).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });

  it('re-resolves for the heartbeat once its max age has passed', async () => {
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce(policy(true))
      .mockResolvedValueOnce(policy(false));

    await resolveRemoteAccessForDevice('aged-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    vi.setSystemTime(new Date(Date.parse('2026-10-07T12:00:00Z') + HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS));

    const result = await resolveRemoteAccessForDevice('aged-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    expect(result.settings.vncRelay).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });

  it('an explicit invalidation lands on the very next heartbeat read', async () => {
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce(policy(true))
      .mockResolvedValueOnce(policy(false));

    await resolveRemoteAccessForDevice('inv-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    invalidateRemoteAccessCache();

    const result = await resolveRemoteAccessForDevice('inv-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    expect(result.settings.vncRelay).toBe(false);
  });

  it('does not store a resolution that an invalidation raced (a pre-change read cannot repopulate)', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(resolveEffectiveConfig)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as any)
      .mockResolvedValueOnce(policy(false));

    const inFlight = resolveRemoteAccessForDevice('race-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    invalidateRemoteAccessCache(); // the policy write lands while the read is in flight
    release(policy(true));
    // The in-flight caller still gets its own (pre-change) answer...
    expect((await inFlight).settings.vncRelay).toBe(true);

    // ...but it was not cached: the next read resolves the post-change policy.
    const next = await resolveRemoteAccessForDevice('race-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    expect(next.settings.vncRelay).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });

  it('drops again after the writer commits, so a read of pre-commit rows cannot outlive the change', async () => {
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce(policy(true)) // a concurrent heartbeat, still seeing pre-commit rows
      .mockResolvedValueOnce(policy(false)); // after COMMIT

    // The policy route invalidates from inside its own transaction...
    dbState.inContext = true;
    invalidateRemoteAccessCache();
    dbState.inContext = false;
    // ...a heartbeat resolves before that COMMIT lands and caches the old policy...
    await resolveRemoteAccessForDevice('commit-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    // ...and the deferred second drop, run once the transaction settles, removes it.
    for (const work of dbState.deferred.splice(0)) work();

    const after = await resolveRemoteAccessForDevice('commit-device', { maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS });
    expect(after.settings.vncRelay).toBe(false);
  });

  it('clamps a caller max age to the retention window (an entry is never served past it)', async () => {
    vi.mocked(resolveEffectiveConfig)
      .mockResolvedValueOnce(policy(true))
      .mockResolvedValueOnce(policy(false));

    await resolveRemoteAccessForDevice('clamp-device', { maxAgeMs: 1e9 });
    vi.setSystemTime(new Date(Date.parse('2026-10-07T12:00:00Z') + HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS));

    const result = await resolveRemoteAccessForDevice('clamp-device', { maxAgeMs: 1e9 });
    expect(result.settings.vncRelay).toBe(false);
  });
});

describe('cluster cache binding (#8636)', () => {
  const NAME = 'device-remote-access-policy';
  const policy = (vncRelay: boolean) => ({
    deviceId: 'd',
    features: {
      remote_access: {
        inlineSettings: { vncRelay },
        sourcePolicyName: `relay ${vncRelay}`,
        sourcePolicyId: `policy-${vncRelay}`,
      },
    },
    inheritanceChain: [],
  }) as any;
  let published: Array<[string, string | null]>;

  beforeEach(() => {
    vi.clearAllMocks();
    published = [];
    const bus = new ClusterCacheBus({ origin: 'unit', getPublisher: () => null, createSubscriber: () => null });
    vi.spyOn(bus, 'publish').mockImplementation(async (cache: string, key: string | null) => {
      published.push([cache, key]);
      return 'published';
    });
    __setClusterCacheBusForTests(bus);
    invalidateRemoteAccessCache();
    published.length = 0;
  });
  afterEach(() => __setClusterCacheBusForTests(null));

  it('a remote drop for one device makes the next read re-resolve', async () => {
    vi.mocked(resolveEffectiveConfig).mockResolvedValueOnce(policy(true)).mockResolvedValueOnce(policy(false));
    expect((await resolveRemoteAccessForDevice('bus-device')).settings.vncRelay).toBe(true);
    expect((await resolveRemoteAccessForDevice('bus-device')).settings.vncRelay).toBe(true);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(1);

    getClusterCacheTarget(NAME)!.invalidate('bus-device');

    expect((await resolveRemoteAccessForDevice('bus-device')).settings.vncRelay).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });

  it('a remote drop with no key clears every device', async () => {
    vi.mocked(resolveEffectiveConfig).mockResolvedValue(policy(true));
    await resolveRemoteAccessForDevice('bus-a');
    await resolveRemoteAccessForDevice('bus-b');
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);

    getClusterCacheTarget(NAME)!.invalidate();

    await resolveRemoteAccessForDevice('bus-a');
    await resolveRemoteAccessForDevice('bus-b');
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(4);
  });

  it('the writer call publishes [name, deviceId] and the global one [name, null]', () => {
    invalidateRemoteAccessCache('bus-device');
    expect(published).toEqual([[NAME, 'bus-device']]);
    published.length = 0;
    invalidateRemoteAccessCache();
    expect(published).toEqual([[NAME, null]]);
  });

  it('a resolution in flight when a remote drop lands answers its caller but is not cached', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(resolveEffectiveConfig)
      .mockImplementationOnce(async () => { await gate; return policy(true); })
      .mockResolvedValueOnce(policy(false));
    const inFlight = resolveRemoteAccessForDevice('race-device');

    getClusterCacheTarget(NAME)!.invalidate('race-device');
    release();
    expect((await inFlight).settings.vncRelay).toBe(true);

    expect((await resolveRemoteAccessForDevice('race-device')).settings.vncRelay).toBe(false);
    expect(resolveEffectiveConfig).toHaveBeenCalledTimes(2);
  });
});
