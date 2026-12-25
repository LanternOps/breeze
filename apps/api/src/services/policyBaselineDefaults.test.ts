import { describe, it, expect, vi } from 'vitest';
import { CONFIG_FEATURE_TYPES, RETIRED_CONFIG_FEATURE_TYPES } from './configFeatureTypes';
import { getPolicyBaselineDefaults, getRemoteAccessBaseline, getPamBaseline } from './policyBaselineDefaults';
import { PAM_DEFAULTS } from '../routes/agents/pamSettings';
import { configFeatureTypeEnum } from '../db/schema/configurationPolicies';
import { TIME_SYNC_DEFAULTS, WORKLOAD_INVENTORY_DEFAULTS } from '@breeze/shared';

describe('policyBaselineDefaults', () => {
  it('has exactly one entry per ConfigFeatureType', () => {
    const entries = getPolicyBaselineDefaults();
    const types = entries.map((e) => e.featureType).sort();
    expect(types).toEqual([...CONFIG_FEATURE_TYPES].sort());
    expect(entries.length).toBe(CONFIG_FEATURE_TYPES.length);
  });

  it('marks remote_access as applied with desktop/vnc/tools ON', () => {
    const entry = getPolicyBaselineDefaults().find((e) => e.featureType === 'remote_access')!;
    expect(entry.applied).toBe(true);
    expect(entry.inlineSettings).toMatchObject({ webrtcDesktop: true, vncRelay: true, remoteTools: true });
  });

  it('marks pam as applied with UAC interception OFF (opt-in)', () => {
    const entry = getPolicyBaselineDefaults().find((e) => e.featureType === 'pam')!;
    expect(entry.applied).toBe(true);
    expect(entry.inlineSettings).toEqual({ uacInterceptionEnabled: false });
  });

  it('describes containment fixed defaults without claiming policy enforcement', () => {
    expect(getPolicyBaselineDefaults().find(entry => entry.featureType === 'containment')).toEqual({
      featureType: 'containment', label: 'Containment', applied: false, inlineSettings: null,
      behavior: 'Not enforced — isolation uses the fixed defaults: 72 h TTL, remote relay on, no extra permits, no dead-man.',
    });
  });

  it('describes vendor updates as never running without a policy (#11065)', () => {
    expect(getPolicyBaselineDefaults().find(entry => entry.featureType === 'oem_updates')).toEqual({
      featureType: 'oem_updates', label: 'Vendor Updates', applied: false, inlineSettings: null,
      behavior: 'Not enforced — no vendor (Dell, Surface, HP, Lenovo) updates are scheduled for these devices.',
    });
  });

  it('describes wake on LAN as always showing the button without a policy (#10838)', () => {
    expect(getPolicyBaselineDefaults().find(entry => entry.featureType === 'wake_on_lan')).toEqual({
      featureType: 'wake_on_lan', label: 'Wake on LAN', applied: false, inlineSettings: null,
      behavior: "Not enforced — Wake button shows on every offline device; Breeze doesn't check or change WOL settings.",
    });
  });

  it('marks patch (and other unenforced features) as not applied', () => {
    const entry = getPolicyBaselineDefaults().find((e) => e.featureType === 'patch')!;
    expect(entry.applied).toBe(false);
    expect(entry.inlineSettings).toBeNull();
    expect(entry.behavior.length).toBeGreaterThan(0);
  });

  it('getRemoteAccessBaseline returns the full settings shape', () => {
    const s = getRemoteAccessBaseline();
    expect(s.webrtcDesktop).toBe(true);
    expect(s.maxConcurrentTunnels).toBe(5);
    // #10422: 5 min tore down MSP sessions that were watching an install.
    expect(s.idleTimeoutMinutes).toBe(30);
    expect(s.maxSessionDurationHours).toBe(8);
  });

  it('getPamBaseline returns UAC off', () => {
    expect(getPamBaseline()).toEqual({ uacInterceptionEnabled: false });
  });

  it('shows disabled time management as the baseline without sharing mutable defaults', () => {
    const first = getPolicyBaselineDefaults().find(
      (x) => x.featureType === 'time_sync',
    )!;
    expect(first).toMatchObject({
      applied: false,
      inlineSettings: TIME_SYNC_DEFAULTS,
    });
    (first.inlineSettings!.ntpServers as string[]).push('pool.ntp.org');
    expect(
      getPolicyBaselineDefaults().find((x) => x.featureType === 'time_sync')!
        .inlineSettings,
    ).toEqual(TIME_SYNC_DEFAULTS);
  });

  it('shows workload inventory as off by default and detection-only', () => {
    const entry = getPolicyBaselineDefaults().find((x) => x.featureType === 'workload_inventory')!;
    expect(entry).toMatchObject({ applied: false, inlineSettings: WORKLOAD_INVENTORY_DEFAULTS });
    expect(entry.behavior).toMatch(/off by default/i);
  });
});

describe('pam defaults single source of truth', () => {
  it('PAM_DEFAULTS equals the canonical pam baseline', () => {
    expect(PAM_DEFAULTS).toEqual(getPamBaseline());
  });
});

describe('getRemoteAccessBaseline IS_HOSTED sound branching', () => {
  it.each([
    ['true', false],
    [undefined, true],
  ])('audioHostToViewer with IS_HOSTED=%s is %s', async (hosted, expected) => {
    vi.stubEnv('IS_HOSTED', hosted);
    vi.resetModules();
    try {
      const { getRemoteAccessBaseline: fresh } = await import('./policyBaselineDefaults');
      expect(fresh().audioHostToViewer).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('getRemoteAccessBaseline IS_HOSTED clipboard branching', () => {
  it('clipboardHostToViewer is false when IS_HOSTED=true', async () => {
    const saved = process.env.IS_HOSTED;
    try {
      process.env.IS_HOSTED = 'true';
      vi.resetModules();
      const { getRemoteAccessBaseline: fresh } = await import('./policyBaselineDefaults');
      const s = fresh();
      expect(s.clipboardHostToViewer).toBe(false);
      expect(s.clipboardViewerToHost).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.IS_HOSTED;
      else process.env.IS_HOSTED = saved;
      vi.resetModules();
    }
  });

  it('clipboardHostToViewer is true when IS_HOSTED is unset', async () => {
    const saved = process.env.IS_HOSTED;
    try {
      delete process.env.IS_HOSTED;
      vi.resetModules();
      const { getRemoteAccessBaseline: fresh } = await import('./policyBaselineDefaults');
      const s = fresh();
      expect(s.clipboardHostToViewer).toBe(true);
      expect(s.clipboardViewerToHost).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.IS_HOSTED;
      else process.env.IS_HOSTED = saved;
      vi.resetModules();
    }
  });
});

describe('CONFIG_FEATURE_TYPES parity with DB enum (W05d: canonical ∪ retired)', () => {
  it('canonical plus retired matches configFeatureTypeEnum.enumValues exactly', () => {
    expect([...CONFIG_FEATURE_TYPES, ...RETIRED_CONFIG_FEATURE_TYPES].sort())
      .toEqual([...configFeatureTypeEnum.enumValues].sort());
  });
  it('security_agents (#6960) is in the DB enum and has a not-enforced baseline', () => {
    expect([...configFeatureTypeEnum.enumValues]).toContain('security_agents');
    const entry = getPolicyBaselineDefaults().find((e) => e.featureType === 'security_agents');
    expect(entry).toMatchObject({ applied: false, inlineSettings: null });
  });
  it('the two lists are disjoint and retired types have no baseline entry', () => {
    const baseline = getPolicyBaselineDefaults().map((e) => e.featureType);
    for (const t of RETIRED_CONFIG_FEATURE_TYPES) {
      expect(CONFIG_FEATURE_TYPES as readonly string[]).not.toContain(t);
      expect(baseline).not.toContain(t);
    }
  });
});
