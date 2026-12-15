import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, promptMock, peripheralRulesMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  promptMock: vi.fn(),
  peripheralRulesMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: selectMock },
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../db/schema', () => ({
  deviceGroups: { id: 'id', name: 'name' },
}));
vi.mock('./configurationPolicy', () => ({ resolveEffectiveConfig: vi.fn() }));
vi.mock('../routes/remote/helpers', () => ({ promptConfigFromEffective: promptMock }));
vi.mock('./peripheralEffectivePolicy', () => ({ loadPeripheralClassRulesForDevice: peripheralRulesMock }));

import { beforeAll } from 'vitest';
import { describeAppliedRestrictions } from './effectiveConfigRestrictions';

// The module imports its enforcement helpers lazily; load them once up front so
// a cold transform under load does not count against one test's timeout.
beforeAll(async () => {
  await import('./remoteAccessPolicy');
  await import('./containmentRestriction');
}, 60_000);

const DEVICE_ID = 'device-1';

function groupNames(rows: Array<{ id: string; name: string }>) {
  selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve(rows) }) });
}

const winner = (inlineSettings: Record<string, unknown>, sourceLevel = 'organization') => ({
  featureType: 'remote_access',
  featurePolicyId: null,
  inlineSettings,
  sourceLevel,
  sourceTargetId: 'org-1',
  sourcePolicyId: sourceLevel === 'default' ? 'breeze-defaults' : 'policy-org',
  sourcePolicyName: sourceLevel === 'default' ? 'Breeze Defaults' : 'Org default',
  sourcePriority: 10,
  inheritedFromPolicyId: null,
  inheritedFromPolicyName: null,
});

const restriction = (inlineSettings: Record<string, unknown>) => ({
  ...winner(inlineSettings, 'device_group'),
  sourceTargetId: 'grp-kiosk',
  sourcePolicyId: 'policy-kiosk',
  sourcePolicyName: 'Kiosk lock-down',
});

const PROMPT = {
  mode: 'consent',
  consentUnavailableBehavior: 'block',
  notifyOnEnd: true,
  showIndicator: true,
  identityLevel: 'name',
  allowUserEndSession: true,
};

describe('describeAppliedRestrictions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    groupNames([{ id: 'grp-kiosk', name: 'Kiosks' }]);
    promptMock.mockResolvedValue(PROMPT);
  });

  it('returns nothing when no row applies as a restriction', async () => {
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { remote_access: winner({ webrtcDesktop: false }) },
      inheritanceChain: [],
    } as any);
    expect(out).toEqual({});
    expect(selectMock).not.toHaveBeenCalled();
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('names the restricting policy and group and shows what the device gets, setting by setting', async () => {
    const effective = {
      deviceId: DEVICE_ID,
      features: { remote_access: winner({ webrtcDesktop: true, vncRelay: false, maxSessionDurationHours: 6 }) },
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: false, vncRelay: true, maxSessionDurationHours: 2 }) },
      inheritanceChain: [],
    } as any;

    const out = await describeAppliedRestrictions(effective);

    expect(out.remote_access).toMatchObject({
      featureType: 'remote_access',
      sourcePolicyId: 'policy-kiosk',
      sourcePolicyName: 'Kiosk lock-down',
      sourceLevel: 'device_group',
      sourceTargetId: 'grp-kiosk',
      sourceTargetName: 'Kiosks',
    });
    expect(out.remote_access!.appliedSettings).toMatchObject({
      webrtcDesktop: false,
      vncRelay: false,
      maxSessionDurationHours: 2,
      sessionPromptMode: 'consent',
      consentUnavailableBehavior: 'block',
      technicianIdentityLevel: 'name',
    });
    expect(promptMock).toHaveBeenCalledWith(DEVICE_ID, expect.objectContaining({ restrictOnlyFeatures: effective.restrictOnlyFeatures }));
  });

  it('treats the synthesized defaults layer as "no winner", the way enforcement does', async () => {
    await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { remote_access: winner({ webrtcDesktop: true }, 'default') },
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: false }) },
      inheritanceChain: [],
    } as any);
    const passed = promptMock.mock.calls[0]![1];
    expect(passed.features.remote_access).toBeUndefined();
  });

  it('says the prompt settings could not be read rather than guessing them', async () => {
    promptMock.mockRejectedValueOnce(new Error('settings row missing'));
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ remoteTools: false }) },
      inheritanceChain: [],
    } as any);
    expect(out.remote_access!.appliedSettings).toMatchObject({ remoteTools: false, promptSettingsUnreadable: true });
    expect(out.remote_access!.appliedSettings).not.toHaveProperty('sessionPromptMode');
  });

  it('says an unreadable remote-access restriction turns every remote capability off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { remote_access: winner({ webrtcDesktop: true }) },
      restrictOnlyFeatures: { remote_access: restriction({ webrtcDesktop: 'yes' }) },
      inheritanceChain: [],
    } as any);
    expect(out.remote_access!.appliedSettings).toMatchObject({ webrtcDesktop: false, remoteTools: false, restrictionUnreadable: true });
    warn.mockRestore();
  });

  it('does not mark a readable remote-access restriction unreadable', async () => {
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ remoteTools: false }) },
      inheritanceChain: [],
    } as any);
    expect(out.remote_access!.appliedSettings).not.toHaveProperty('restrictionUnreadable');
  });

  it('still shows the restriction when the group names cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selectMock.mockReturnValue({ from: () => ({ where: () => Promise.reject(new Error('read failed')) }) });
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ remoteTools: false }) },
      inheritanceChain: [],
    } as any);
    expect(out.remote_access).toMatchObject({ sourcePolicyId: 'policy-kiosk', sourceTargetId: 'grp-kiosk', sourceTargetName: null });
    warn.mockRestore();
  });

  it('keeps the group id when its name is not readable', async () => {
    groupNames([]);
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { remote_access: restriction({ remoteTools: false }) },
      inheritanceChain: [],
    } as any);
    expect(out.remote_access).toMatchObject({ sourceTargetId: 'grp-kiosk', sourceTargetName: null });
  });

  it('shows a restricting containment row: only the permits both allow, and a release token either asks for', async () => {
    const A = { host: 'a.example.test', proto: 'tcp', ports: [443], label: 'A' };
    const B = { host: 'b.example.test', proto: 'tcp', ports: [443], label: 'B' };
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { containment: { ...winner({ version: 1, extraAllow: [A, B], deadManMinutes: 30 }), featureType: 'containment' } },
      restrictOnlyFeatures: {
        containment: { ...restriction({ version: 1, extraAllow: [A], requireSignedReleaseToken: true }), featureType: 'containment' },
      },
      inheritanceChain: [],
    } as any);
    expect(out.containment).toMatchObject({
      featureType: 'containment',
      sourcePolicyName: 'Kiosk lock-down',
      sourceTargetName: 'Kiosks',
      // The restriction leaves the dead-man window at its default, off, so off it is.
      appliedSettings: { extraAllow: [A], requireSignedReleaseToken: true, deadManMinutes: 0 },
    });
    expect(out.remote_access).toBeUndefined();
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('shows an unreadable containment restriction as no extra permits', async () => {
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { containment: { ...restriction({ version: 9 }), featureType: 'containment' } },
      inheritanceChain: [],
    } as any);
    expect(out.containment!.appliedSettings).toMatchObject({ extraAllow: [], requireSignedReleaseToken: true, restrictionUnreadable: true });
  });
});

describe('describeAppliedRestrictions — peripheral control (#14069)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    groupNames([{ id: 'grp-kiosk', name: 'Kiosks' }]);
  });

  const link = (featurePolicyId: string, over: Record<string, unknown> = {}) => ({
    ...winner({}, 'organization'),
    featureType: 'peripheral_control',
    featurePolicyId,
    inlineSettings: null,
    ...over,
  });
  const groupLink = (featurePolicyId: string, over: Record<string, unknown> = {}) => link(featurePolicyId, {
    sourceLevel: 'device_group',
    sourceTargetId: 'grp-kiosk',
    sourcePolicyId: 'policy-kiosk',
    sourcePolicyName: 'Kiosk lock-down',
    ...over,
  });

  it('names the group\'s link and lists the device\'s rule per class, marking the classes the group\'s link decides', async () => {
    peripheralRulesMock.mockResolvedValue([
      { deviceClass: 'all_usb', policyId: 'pp-group', policyName: 'Group USB', action: 'block' },
      { deviceClass: 'storage', policyId: 'pp-org', policyName: 'Org storage', action: 'read_only' },
    ]);
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { peripheral_control: link('pp-org') },
      restrictOnlyFeatures: { peripheral_control: groupLink('pp-group', { appliesAfterAdmission: true }) },
      inheritanceChain: [],
    } as any);
    expect(peripheralRulesMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(out.peripheral_control).toEqual({
      featureType: 'peripheral_control',
      sourcePolicyId: 'policy-kiosk',
      sourcePolicyName: 'Kiosk lock-down',
      sourceLevel: 'device_group',
      sourceTargetId: 'grp-kiosk',
      sourceTargetName: 'Kiosks',
      appliedSettings: {},
      appliesAfterAdmission: true,
      peripheralClasses: [
        { deviceClass: 'all_usb', policyId: 'pp-group', policyName: 'Group USB', action: 'block', fromRestriction: true },
        { deviceClass: 'storage', policyId: 'pp-org', policyName: 'Org storage', action: 'read_only', fromRestriction: false },
      ],
    });
  });

  it('a class whose policy is also the winner\'s does not come from the restriction', async () => {
    peripheralRulesMock.mockResolvedValue([{ deviceClass: 'storage', policyId: 'pp-same', policyName: null, action: 'block' }]);
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { peripheral_control: link('pp-same') },
      restrictOnlyFeatures: { peripheral_control: groupLink('pp-same') },
      inheritanceChain: [],
    } as any);
    expect(out.peripheral_control!.peripheralClasses).toEqual([
      { deviceClass: 'storage', policyId: 'pp-same', policyName: null, action: 'block', fromRestriction: false },
    ]);
    expect(out.peripheral_control).not.toHaveProperty('appliesAfterAdmission');
  });

  it('with only the Breeze Defaults layer as winner, the restriction\'s classes come from it', async () => {
    peripheralRulesMock.mockResolvedValue([{ deviceClass: 'storage', policyId: 'pp-group', policyName: 'Group', action: 'block' }]);
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { peripheral_control: { ...winner(null as never, 'default'), featureType: 'peripheral_control' } },
      restrictOnlyFeatures: { peripheral_control: groupLink('pp-group') },
      inheritanceChain: [],
    } as any);
    expect(out.peripheral_control!.peripheralClasses![0]!.fromRestriction).toBe(true);
  });

  it('says the per-class rule could not be read when the resolver fails, and logs why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    peripheralRulesMock.mockRejectedValue(new Error('connection reset'));
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { peripheral_control: groupLink('pp-group') },
      inheritanceChain: [],
    } as any);
    expect(out.peripheral_control).toMatchObject({ sourcePolicyId: 'policy-kiosk', peripheralClassesUnreadable: true });
    expect(out.peripheral_control).not.toHaveProperty('peripheralClasses');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(DEVICE_ID), 'connection reset');
    warn.mockRestore();
  });

  it('says the per-class rule could not be read when the device is gone', async () => {
    peripheralRulesMock.mockResolvedValue(null);
    const out = await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: {},
      restrictOnlyFeatures: { peripheral_control: groupLink('pp-group') },
      inheritanceChain: [],
    } as any);
    expect(out.peripheral_control).toMatchObject({ peripheralClassesUnreadable: true });
  });

  it('reads nothing for a device with no peripheral restriction', async () => {
    await describeAppliedRestrictions({
      deviceId: DEVICE_ID,
      features: { peripheral_control: link('pp-org') },
      inheritanceChain: [],
    } as any);
    expect(peripheralRulesMock).not.toHaveBeenCalled();
  });
});
