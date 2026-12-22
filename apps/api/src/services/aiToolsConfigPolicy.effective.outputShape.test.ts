// #6745 (A-W05 follow-up): get_effective_configuration output shape.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { expectDefaultPageFits } from './aiToolOutputBudget.testkit';
import { CONFIG_FEATURE_TYPES } from '@breeze/shared/constants';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn() },
}));
const { resolveEffectiveConfigMock, previewEffectiveConfigMock } = vi.hoisted(() => ({
  resolveEffectiveConfigMock: vi.fn(),
  previewEffectiveConfigMock: vi.fn(),
}));
vi.mock('./configurationPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configurationPolicy')>()),
  resolveEffectiveConfig: resolveEffectiveConfigMock,
  previewEffectiveConfig: previewEffectiveConfigMock,
}));

const { describeAppliedRestrictionsMock } = vi.hoisted(() => ({
  describeAppliedRestrictionsMock: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));
vi.mock('./effectiveConfigRestrictions', () => ({
  describeAppliedRestrictions: describeAppliedRestrictionsMock,
}));

import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { db } from '../db';
import { registerConfigPolicyTools } from './aiToolsConfigPolicy';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';

function tool(): AiTool {
  const reg = new Map<string, AiTool>();
  registerConfigPolicyTools(reg);
  return reg.get('get_effective_configuration')!;
}
const auth = () => ({
  user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
  token: {}, partnerId: 'p1', orgId: 'org-1', scope: 'organization', accessibleOrgIds: ['org-1'],
  orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
}) as unknown as AuthContext;

// Realistic inline settings: a patch/monitoring-style jsonb blob per feature.
const SETTINGS = {
  schedule: { frequency: 'weekly', dayOfWeek: 'tuesday', time: '02:00', timezone: 'America/Chicago' },
  thresholds: { cpuWarning: 80, cpuCritical: 95, ramWarning: 85, ramCritical: 95, diskWarning: 85, diskCritical: 95 },
  exclusions: ['KB5005565', 'KB5006670', 'KB5007186', 'KB5008212'],
  notify: { onFailure: true, onSuccess: false, recipients: ['helpdesk@example.com', 'noc@example.com'] },
  rebootPolicy: 'if_required', maintenanceWindowId: POLICY_ID,
};

function effective() {
  const features: Record<string, unknown> = {};
  for (const ft of CONFIG_FEATURE_TYPES) {
    features[ft] = {
      featureType: ft, featurePolicyId: POLICY_ID, inlineSettings: SETTINGS,
      sourceLevel: 'organization', sourceTargetId: POLICY_ID, sourcePolicyId: POLICY_ID,
      sourcePolicyName: 'Standard Workstation Baseline', sourcePriority: 10,
      inheritedFromPolicyId: null, inheritedFromPolicyName: null,
    };
  }
  return {
    deviceId: DEVICE_ID,
    features,
    inheritanceChain: [
      { level: 'organization', targetId: POLICY_ID, policyId: POLICY_ID, policyName: 'Standard Workstation Baseline', priority: 10, featureTypes: [...CONFIG_FEATURE_TYPES] },
      { level: 'partner', targetId: POLICY_ID, policyId: POLICY_ID, policyName: 'MSP Default', priority: 100, featureTypes: [...CONFIG_FEATURE_TYPES].slice(0, 5) },
    ],
  };
}

/** Each authoring policy id this caller can read, with its owner (org_id NULL = partner-wide). */
function policyOwnerRows(rows: Array<{ id: string; orgId: string | null }>) {
  vi.mocked(db.select).mockImplementation((() => ({
    from: () => ({ where: () => Promise.resolve(rows) }),
  })) as never);
}

describe('get_effective_configuration output shape (#6745)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEffectiveConfigMock.mockResolvedValue(effective());
    policyOwnerRows([{ id: POLICY_ID, orgId: 'org-1' }]);
  });

  it('omits inlineSettings by default, reports which features carry them, and fits the budget', async () => {
    const raw = await tool().handler({ deviceId: DEVICE_ID }, auth());
    const out = JSON.parse(raw) as Record<string, any>;
    const first = out.features[CONFIG_FEATURE_TYPES[0]];
    expect(first.inlineSettings).toBeUndefined();
    expect(first.hasInlineSettings).toBe(true);
    expect(out.settingsOmitted).toBe(true);
    expect(out.note).toMatch(/includeSettings/);
    expect(Object.keys(out.features)).toHaveLength(CONFIG_FEATURE_TYPES.length);
    expectDefaultPageFits('get_effective_configuration', raw);
  });

  it('hasInlineSettings is false for empty or null settings', async () => {
    const cfg = effective();
    const [a, b] = CONFIG_FEATURE_TYPES;
    (cfg.features[a!] as Record<string, unknown>).inlineSettings = {};
    (cfg.features[b!] as Record<string, unknown>).inlineSettings = null;
    resolveEffectiveConfigMock.mockResolvedValue(cfg);
    const out = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
    expect(out.features[a!].hasInlineSettings).toBe(false);
    expect(out.features[b!].hasInlineSettings).toBe(false);
  });

  it('includeSettings + featureType returns that one feature with its settings', async () => {
    const ft = CONFIG_FEATURE_TYPES[0];
    const raw = await tool().handler({ deviceId: DEVICE_ID, includeSettings: true, featureType: ft }, auth());
    const out = JSON.parse(raw) as Record<string, any>;
    expect(Object.keys(out.features)).toEqual([ft]);
    expect(out.features[ft].inlineSettings).toEqual(SETTINGS);
    expect(out.settingsOmitted).toBeUndefined();
    expect(out.inheritanceChain.every((e: { featureTypes: string[] }) => e.featureTypes.includes(ft))).toBe(true);
    expectDefaultPageFits('get_effective_configuration', raw);
  });

  // #10397: a blank windowStart was echoed raw and read as "never opens", and
  // nothing told the model that weekly means Sunday. The resolved schedule
  // rides next to the stored settings.
  it('maintenance with includeSettings carries the resolved schedule beside the stored settings', async () => {
    const cfg = effective();
    const maintenance = {
      recurrence: 'weekly', windowStart: '', durationHours: 2, timezone: 'America/Denver',
      suppressAlerts: true, suppressPatching: true, suppressAutomations: false, suppressScripts: false,
      rebootIfPending: true, notifyBeforeMinutes: 15, notifyOnStart: true, notifyOnEnd: true,
    };
    (cfg.features.maintenance as Record<string, unknown>).inlineSettings = maintenance;
    resolveEffectiveConfigMock.mockResolvedValue(cfg);
    const raw = await tool().handler({ deviceId: DEVICE_ID, includeSettings: true, featureType: 'maintenance' }, auth());
    const out = JSON.parse(raw) as Record<string, any>;
    expect(out.features.maintenance.inlineSettings).toEqual(maintenance);
    expect(out.features.maintenance.effectiveSchedule).toMatchObject({
      recurrence: 'weekly', opensOn: 'Sunday', startTime: '00:00', startTimeSource: 'default_midnight',
      durationHours: 2, timezone: 'America/Denver',
    });
    expect(out.features.maintenance.effectiveSchedule.nextWindow.startsAt).toMatch(/Z$/);
    expectDefaultPageFits('get_effective_configuration', raw);
  });

  it('only the maintenance feature, and only with includeSettings, carries effectiveSchedule', async () => {
    // A maintenance-shaped blob on EVERY feature: only the maintenance slot may be described.
    const cfg = effective();
    const maintenanceShaped = { recurrence: 'weekly', windowStart: '02:00', durationHours: 2, timezone: 'UTC' };
    for (const feature of Object.values(cfg.features)) (feature as Record<string, unknown>).inlineSettings = maintenanceShaped;
    resolveEffectiveConfigMock.mockResolvedValue(cfg);
    const all = JSON.parse(await tool().handler({ deviceId: DEVICE_ID, includeSettings: true }, auth())) as Record<string, any>;
    for (const [featureType, feature] of Object.entries(all.features)) {
      if (featureType === 'maintenance') expect((feature as any).effectiveSchedule?.opensOn).toBe('Sunday');
      else expect((feature as any).effectiveSchedule, featureType).toBeUndefined();
    }
    const compact = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
    expect(compact.features.maintenance.effectiveSchedule).toBeUndefined();
  });

  describe('a remote-access row that applies as a restriction', () => {
    const RESTRICTION = {
      featureType: 'remote_access',
      sourcePolicyId: POLICY_ID,
      sourcePolicyName: 'Kiosk lock-down',
      sourceLevel: 'device_group',
      sourceTargetId: 'grp-1',
      sourceTargetName: 'Kiosks',
      appliedSettings: { webrtcDesktop: false, sessionPromptMode: 'consent' },
    };

    it('names the restricting policy and group on every page, and shows what the device gets with includeSettings', async () => {
      describeAppliedRestrictionsMock.mockResolvedValue({ remote_access: RESTRICTION });

      const compact = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
      expect(compact.restrictions.remote_access).toMatchObject({
        sourcePolicyName: 'Kiosk lock-down',
        sourceTargetId: 'grp-1',
        sourceTargetName: 'Kiosks',
      });
      expect(compact.restrictions.remote_access.appliedSettings).toBeUndefined();
      expect(compact.restrictions.remote_access.note).toMatch(/stricter/i);

      const full = JSON.parse(await tool().handler({ deviceId: DEVICE_ID, includeSettings: true, featureType: 'remote_access' }, auth())) as Record<string, any>;
      expect(full.restrictions.remote_access.appliedSettings).toEqual(RESTRICTION.appliedSettings);
    });

    it('says on every page when the restricting settings could not be read, and why every remote capability is off', async () => {
      describeAppliedRestrictionsMock.mockResolvedValue({
        remote_access: { ...RESTRICTION, appliedSettings: { webrtcDesktop: false, remoteTools: false, restrictionUnreadable: true } },
      });
      const compact = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
      expect(compact.restrictions.remote_access.restrictionUnreadable).toBe(true);
      expect(compact.restrictions.remote_access.unreadableNote).toMatch(/could not be read/i);
      expect(compact.restrictions.remote_access.appliedSettings).toBeUndefined();

      describeAppliedRestrictionsMock.mockResolvedValue({ remote_access: RESTRICTION });
      const readable = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
      expect(readable.restrictions.remote_access).not.toHaveProperty('restrictionUnreadable');
      expect(readable.restrictions.remote_access).not.toHaveProperty('unreadableNote');
    });

    it('narrows restrictions with featureType and omits the key when nothing restricts', async () => {
      describeAppliedRestrictionsMock.mockResolvedValue({ remote_access: RESTRICTION });
      const other = JSON.parse(await tool().handler({ deviceId: DEVICE_ID, featureType: 'patch' }, auth())) as Record<string, any>;
      expect(other.restrictions).toBeUndefined();

      describeAppliedRestrictionsMock.mockResolvedValue({});
      const none = JSON.parse(await tool().handler({ deviceId: DEVICE_ID }, auth())) as Record<string, any>;
      expect(none.restrictions).toBeUndefined();
    });
  });
});

describe('effective configuration reads are display-safe for organization scope', () => {
  const PARTNER_POLICY = '55555555-5555-4555-8555-555555555555';
  const ORG_POLICY = '66666666-6666-4666-8666-666666666666';
  const PARENT = '77777777-7777-4777-8777-777777777777';
  const automation = (settings: unknown) => ({ automations: [{ name: 'Fix', actions: [settings] }] });
  const feature = (featureType: string, sourcePolicyId: string, inlineSettings: unknown, inheritedFromPolicyId: string | null = null) => ({
    featureType, featurePolicyId: null, inlineSettings, sourceLevel: 'organization', sourceTargetId: 't',
    sourcePolicyId, sourcePolicyName: 'P', sourcePriority: 0, inheritedFromPolicyId, inheritedFromPolicyName: null,
  });
  const config = () => ({
    deviceId: DEVICE_ID,
    features: {
      automation: feature('automation', PARTNER_POLICY, automation({ type: 'execute_command', command: 'net user svc x /add', shell: 'cmd' })),
      patch: feature('patch', ORG_POLICY, { command: 'org-owned text', parameters: ['p'] }),
      backup: feature('backup', ORG_POLICY, { scriptContent: 'inherited text', retention: 7 }, PARENT),
    },
    inheritanceChain: [],
  });
  const partnerAuth = () => ({ ...auth(), scope: 'partner', orgId: null }) as unknown as AuthContext;
  const getTool = (name: string) => {
    const reg = new Map<string, AiTool>();
    registerConfigPolicyTools(reg);
    return reg.get(name)!;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveEffectiveConfigMock.mockResolvedValue(config());
    previewEffectiveConfigMock.mockResolvedValue({ current: config(), proposed: config() });
    policyOwnerRows([
      { id: PARTNER_POLICY, orgId: null },
      { id: ORG_POLICY, orgId: 'org-1' },
      { id: PARENT, orgId: null },
    ]);
  });

  it("get_effective_configuration withholds a partner-wide policy's command text from organization scope", async () => {
    const out = JSON.parse(await getTool('get_effective_configuration').handler({ deviceId: DEVICE_ID, includeSettings: true }, auth()));
    const action = out.features.automation.inlineSettings.automations[0].actions[0];
    expect(action).not.toHaveProperty('command');
    expect(action).toMatchObject({ type: 'execute_command', shell: 'cmd' });
    // Inherited from a partner-wide parent: withheld too.
    expect(out.features.backup.inlineSettings).not.toHaveProperty('scriptContent');
    expect(out.features.backup.inlineSettings).toMatchObject({ retention: 7 });
    // The organization's own policy stays in full.
    expect(out.features.patch.inlineSettings).toMatchObject({ command: 'org-owned text', parameters: ['p'] });
  });

  it('get_effective_configuration gives a partner-scope reader the settings in full', async () => {
    const out = JSON.parse(await getTool('get_effective_configuration').handler({ deviceId: DEVICE_ID, includeSettings: true }, partnerAuth()));
    expect(out.features.automation.inlineSettings.automations[0].actions[0]).toMatchObject({ command: 'net user svc x /add' });
  });

  it('preview_configuration_change withholds the same values in current and proposed', async () => {
    const raw = await getTool('preview_configuration_change').handler({ deviceId: DEVICE_ID, add: [] }, auth());
    expect(raw).not.toContain('net user svc x /add');
    expect(raw).not.toContain('inherited text');
    expect(raw).toContain('org-owned text');
  });
});
