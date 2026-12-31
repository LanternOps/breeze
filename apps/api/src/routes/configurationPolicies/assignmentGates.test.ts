import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { canManagePartnerWideMock, mfaState } = vi.hoisted(() => ({
  canManagePartnerWideMock: vi.fn(),
  mfaState: { satisfied: true },
}));

// Mocked on the module the single POST's tests mock it on, so the gate module
// must read it from there too (a different import path would bypass the mock).
vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return { ...original, canManagePartnerWidePolicies: canManagePartnerWideMock };
});
vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));
const { executableRulesInForceMock } = vi.hoisted(() => ({ executableRulesInForceMock: vi.fn() }));
vi.mock('../../services/configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: executableRulesInForceMock,
}));
// What a linked software policy does by itself (configPolicyAutomaticSoftwareChange.test.ts reads the rows).
const { changes } = vi.hoisted(() => ({
  changes: {
    inForce: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    policyLinks: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    parentBrings: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    listBrings: vi.fn(async (..._args: unknown[]): Promise<'uninstall' | 'install' | null> => null),
  },
}));
vi.mock('../../services/configPolicyAutomaticSoftwareChange', () => ({
  softwarePolicyChangeInForce: changes.inForce,
  policyEffectiveSoftwareChange: changes.policyLinks,
  parentPolicySoftwareChange: changes.parentBrings,
  defaultListLinkSoftwareChange: changes.listBrings,
}));

import { checkAddArming, checkAddLevel, checkPolicyAssignableBy, policyArmsGatedFeature } from './assignmentGates';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/configurationPolicy';
import { HP_CMSL_EULA_ID } from '@breeze/shared/validators';


const ORG_ID = '11111111-1111-1111-1111-111111111111';
const PARTNER_ID = '66666666-6666-6666-6666-666666666666';

const AUTH = { scope: 'partner', partnerId: PARTNER_ID, orgId: null, user: { id: 'user-1' }, token: {} } as any;
const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
const EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }] } as any;

const BRANDED_HELPER = { featureType: 'helper', inlineSettings: { enabled: true, branding: { displayName: 'Example Assist' } } };
const COLLECTING_LINK = {
  id: 'link-1',
  featureType: 'warranty',
  inlineSettings: {
    hpCmsl: { enabled: true, consent: { acceptedByUserId: 'user-1', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } },
  },
};
const ARMED_OEM = {
  id: 'oem-link',
  featureType: 'oem_updates',
  inlineSettings: {
    version: 1, enabled: true,
    schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 },
    catchUpNights: 7, reboot: 'overnight',
    vendors: { dell: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
  },
};

const ENABLED_AGENTS = {
  id: 'agents-link',
  featureType: 'security_agents',
  inlineSettings: { version: 1, agents: [{ vendor: 'huntress', enabled: true }] },
};
const DISABLED_AGENTS = {
  id: 'agents-own',
  featureType: 'security_agents',
  inlineSettings: { version: 1, agents: [{ vendor: 'huntress', enabled: false }] },
};

function policy(over: Record<string, unknown> = {}): any {
  return {
    id: 'policy-1', orgId: ORG_ID, partnerId: null, name: 'P',
    parentPolicyId: null, parentPolicy: null, featureLinks: [], ...over,
  };
}

describe('assignment gates (one module for the single POST and Apply)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    canManagePartnerWideMock.mockReturnValue(true);
    executableRulesInForceMock.mockReset().mockResolvedValue(false);
  });

  describe('checkPolicyAssignableBy', () => {
    it('refuses a partner-owned policy without full partner access', () => {
      canManagePartnerWideMock.mockReturnValue(false);
      const result = checkPolicyAssignableBy(AUTH, policy({ orgId: null, partnerId: PARTNER_ID }));
      expect(result).toEqual({ ok: false, status: 403, body: { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE } });
      expect(canManagePartnerWideMock).toHaveBeenCalledWith(AUTH);
    });

    it('admits a partner-owned policy with full partner access', () => {
      expect(checkPolicyAssignableBy(AUTH, policy({ orgId: null, partnerId: PARTNER_ID }))).toEqual({ ok: true });
    });

    it('never consults the partner capability for an org-owned policy', () => {
      canManagePartnerWideMock.mockReturnValue(false);
      expect(checkPolicyAssignableBy(AUTH, policy())).toEqual({ ok: true });
      expect(canManagePartnerWideMock).not.toHaveBeenCalled();
    });
  });

  describe('checkAddLevel (helper branding)', () => {
    it.each(['site', 'device_group', 'device'] as const)('refuses a %s add on a branded policy with 409', (level) => {
      const result = checkAddLevel(policy({ featureLinks: [BRANDED_HELPER] }), level);
      expect(result).toMatchObject({ ok: false, status: 409 });
      if (!result.ok) expect(result.body.error).toMatch(/Helper branding/);
    });

    it.each(['partner', 'organization'] as const)('admits a %s add on a branded policy', (level) => {
      expect(checkAddLevel(policy({ featureLinks: [BRANDED_HELPER] }), level)).toEqual({ ok: true });
    });

    it('admits a site add when the helper link carries no branding', () => {
      const helper = { featureType: 'helper', inlineSettings: { enabled: true } };
      expect(checkAddLevel(policy({ featureLinks: [helper] }), 'site')).toEqual({ ok: true });
    });
  });

  describe('checkAddArming', () => {
    it('admits a policy that arms nothing for a write-only caller', async () => {
      expect(await checkAddArming(AUTH, WRITE_ONLY, policy())).toEqual({ ok: true });
    });

    it('refuses an own HP CMSL collecting link without execute', async () => {
      const result = await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [COLLECTING_LINK] }));
      expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'HP_CMSL_EXECUTE_REQUIRED' } });
    });

    it('refuses an inherited HP CMSL collecting link without execute', async () => {
      const result = await checkAddArming(AUTH, WRITE_ONLY, policy({
        parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [COLLECTING_LINK] },
      }));
      expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'HP_CMSL_EXECUTE_REQUIRED' } });
    });

    it('an own collection-off warranty link overrides a collecting parent', async () => {
      const own = { id: 'own', featureType: 'warranty', inlineSettings: { hpCmsl: { enabled: false } } };
      expect(await checkAddArming(AUTH, WRITE_ONLY, policy({
        parentPolicyId: 'parent', featureLinks: [own], parentPolicy: { id: 'parent', featureLinks: [COLLECTING_LINK] },
      }))).toEqual({ ok: true });
    });

    it('an unresolvable parent fails closed', async () => {
      const result = await checkAddArming(AUTH, WRITE_ONLY, policy({ parentPolicyId: 'parent', parentPolicy: null }));
      expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'HP_CMSL_EXECUTE_REQUIRED' } });
    });

    it('refuses armed oem_updates without execute', async () => {
      const result = await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [ARMED_OEM] }));
      expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'oem_updates_execute_required' } });
    });

    it('refuses armed oem_updates with execute but no MFA', async () => {
      mfaState.satisfied = false;
      const result = await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [ARMED_OEM] }));
      expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'MFA_REQUIRED' } });
    });

    it('admits armed oem_updates and HP CMSL with execute and MFA', async () => {
      expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [ARMED_OEM, COLLECTING_LINK] }))).toEqual({ ok: true });
    });

    it('fails closed when permissions were never resolved', async () => {
      const result = await checkAddArming(AUTH, undefined, policy({ featureLinks: [ARMED_OEM] }));
      expect(result).toMatchObject({ ok: false, status: 403 });
    });

    describe('security agents (an enabled vendor installs on every device reached)', () => {
      it('refuses an own link with an enabled vendor without execute', async () => {
        const result = await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [ENABLED_AGENTS] }));
        expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'security_agents_execute_required' } });
      });

      it('refuses an inherited link with an enabled vendor without execute', async () => {
        const result = await checkAddArming(AUTH, WRITE_ONLY, policy({
          parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [ENABLED_AGENTS] },
        }));
        expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'security_agents_execute_required' } });
      });

      it('an own link with every vendor disabled overrides an enabled parent', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({
          parentPolicyId: 'parent', featureLinks: [DISABLED_AGENTS], parentPolicy: { id: 'parent', featureLinks: [ENABLED_AGENTS] },
        }))).toEqual({ ok: true });
      });

      it('an own link with every vendor disabled arms nothing', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [DISABLED_AGENTS] }))).toEqual({ ok: true });
      });

      it('refuses with execute but no MFA', async () => {
        mfaState.satisfied = false;
        const result = await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [ENABLED_AGENTS] }));
        expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'MFA_REQUIRED' } });
      });

      it('admits with execute and MFA', async () => {
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [ENABLED_AGENTS] }))).toEqual({ ok: true });
      });
    });

    describe('BitLocker suspension before restarts (#13202, a patch link with rebootSuspendBitLocker on)', () => {
      const patchLink = (rebootSuspendBitLocker: boolean) => ({
        id: 'patch-link', featureType: 'patch', inlineSettings: { rebootPolicy: 'always', rebootSuspendBitLocker },
      });

      it('refuses an own or inherited "on" without execute', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [patchLink(true)] })))
          .toMatchObject({ ok: false, status: 403, body: { code: 'patch_bitlocker_execute_required' } });
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({
          parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [patchLink(true)] },
        }))).toMatchObject({ ok: false, status: 403, body: { code: 'patch_bitlocker_execute_required' } });
      });

      it('an own link with it off overrides a parent with it on, and arms nothing', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({
          parentPolicyId: 'parent', featureLinks: [patchLink(false)], parentPolicy: { id: 'parent', featureLinks: [patchLink(true)] },
        }))).toEqual({ ok: true });
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [patchLink(false)] }))).toEqual({ ok: true });
      });

      it('refuses with execute but no MFA; admits with both', async () => {
        mfaState.satisfied = false;
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [patchLink(true)] })))
          .toMatchObject({ ok: false, status: 403, body: { code: 'MFA_REQUIRED' } });
        mfaState.satisfied = true;
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [patchLink(true)] }))).toEqual({ ok: true });
      });

      it('a setup door with no person behind it treats an "on" as gated', async () => {
        expect(await policyArmsGatedFeature(policy({ featureLinks: [patchLink(true)] }))).toBe(true);
        expect(await policyArmsGatedFeature(policy({ parentPolicyId: 'parent', parentPolicy: { featureLinks: [patchLink(true)] } }))).toBe(true);
        expect(await policyArmsGatedFeature(policy({ featureLinks: [patchLink(false)] }))).toBe(false);
      });
    });

    describe('a linked software policy whose executable rules are in force (they decide elevation requests)', () => {
      const SW_ID = '77777777-7777-7777-7777-777777777777';
      const swLink = (featurePolicyId: string | null) => ({ id: 'sw-link', featureType: 'software_policy', featurePolicyId });
      const PAM = { permissions: [{ resource: 'devices', action: 'execute' }, { resource: 'pam', action: 'manage_policy' }] } as any;

      it('refuses a caller with devices.execute but no pam.manage_policy', async () => {
        executableRulesInForceMock.mockResolvedValue(true);
        const result = await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [swLink(SW_ID)] }));
        expect(result).toMatchObject({ ok: false, status: 403, body: { code: 'PAM_MANAGE_POLICY_REQUIRED' } });
        expect(executableRulesInForceMock).toHaveBeenCalledWith(SW_ID);
      });

      it('refuses a link inherited from the parent, and fails closed on an unresolvable parent', async () => {
        executableRulesInForceMock.mockResolvedValue(true);
        expect(await checkAddArming(AUTH, EXECUTE, policy({
          parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [swLink(SW_ID)] },
        }))).toMatchObject({ ok: false, body: { code: 'PAM_MANAGE_POLICY_REQUIRED' } });
        executableRulesInForceMock.mockResolvedValue(false);
        expect(await checkAddArming(AUTH, EXECUTE, policy({ parentPolicyId: 'parent', parentPolicy: null })))
          .toMatchObject({ ok: false, body: { code: 'PAM_MANAGE_POLICY_REQUIRED' } });
      });

      it('admits a linked policy whose executable rules are not in force, and never reads without a link', async () => {
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [swLink(SW_ID)] }))).toEqual({ ok: true });
        executableRulesInForceMock.mockClear();
        expect(await checkAddArming(AUTH, EXECUTE, policy())).toEqual({ ok: true });
        expect(executableRulesInForceMock).not.toHaveBeenCalled();
      });

      it('admits pam.manage_policy with MFA; without MFA it is refused', async () => {
        executableRulesInForceMock.mockResolvedValue(true);
        expect(await checkAddArming(AUTH, PAM, policy({ featureLinks: [swLink(SW_ID)] }))).toEqual({ ok: true });
        mfaState.satisfied = false;
        expect(await checkAddArming(AUTH, PAM, policy({ featureLinks: [swLink(SW_ID)] })))
          .toMatchObject({ ok: false, body: { code: 'MFA_REQUIRED' } });
      });
    });

    describe('a linked software policy that uninstalls software by itself', () => {
      const SW_ID = '77777777-7777-7777-7777-777777777777';
      const swLink = { id: 'sw-link', featureType: 'software_policy', featurePolicyId: SW_ID };
      beforeEach(() => {
        executableRulesInForceMock.mockResolvedValue(false);
        changes.inForce.mockResolvedValue('uninstall');
      });
      afterEach(() => { changes.inForce.mockReset().mockResolvedValue(null); });

      it('own or inherited, it needs devices.execute and MFA', async () => {
        const doors = [
          policy({ featureLinks: [swLink] }),
          policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [swLink] } }),
          policy({ orgId: null, partnerId: PARTNER_ID, featureLinks: [swLink] }),
        ];
        for (const door of doors) {
          mfaState.satisfied = true;
          expect(await checkAddArming(AUTH, WRITE_ONLY, door))
            .toMatchObject({ ok: false, status: 403, body: { code: 'ARM_REMOVE_EXECUTE_DENIED' } });
          expect(await checkAddArming(AUTH, undefined, door)).toMatchObject({ ok: false, status: 403 });
          expect(await checkAddArming(AUTH, EXECUTE, door)).toEqual({ ok: true });
          mfaState.satisfied = false;
          expect(await checkAddArming(AUTH, EXECUTE, door)).toMatchObject({ ok: false, body: { code: 'MFA_REQUIRED' } });
        }
        expect(changes.inForce).toHaveBeenCalledWith(SW_ID);
      });

      it('one that installs software by itself needs the same right, with a refusal of its own', async () => {
        changes.inForce.mockResolvedValue('install');
        for (const door of [
          policy({ featureLinks: [swLink] }),
          policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [swLink] } }),
        ]) {
          mfaState.satisfied = true;
          const denied = await checkAddArming(AUTH, WRITE_ONLY, door);
          expect(denied).toMatchObject({ ok: false, status: 403, body: { code: 'DEVICES_EXECUTE_REQUIRED' } });
          expect((denied as unknown as { body: { error: string } }).body.error).toMatch(/installs software automatically/);
          expect(await checkAddArming(AUTH, EXECUTE, door)).toEqual({ ok: true });
          mfaState.satisfied = false;
          expect(await checkAddArming(AUTH, EXECUTE, door)).toMatchObject({ ok: false, body: { code: 'MFA_REQUIRED' } });
          expect(await policyArmsGatedFeature(door)).toBe(true);
        }
      });

      it('one that changes nothing by itself needs nothing more', async () => {
        changes.inForce.mockResolvedValue(null);
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [swLink] }))).toEqual({ ok: true });
      });

      it('policyArmsGatedFeature names it, so a setup flow does not assign it', async () => {
        expect(await policyArmsGatedFeature(policy({ featureLinks: [swLink] }))).toBe(true);
        changes.inForce.mockResolvedValue(null);
        expect(await policyArmsGatedFeature(policy({ featureLinks: [swLink] }))).toBe(false);
      });
    });

    // Strix finding (round 2) on #13626: an assignment is how a policy's
    // device-acting automation reaches devices.
    describe('device-acting automation', () => {
      const command = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
      const auto = (actions: unknown[], over: Record<string, unknown> = {}) => ({
        id: 'auto-link',
        featureType: 'automation',
        inlineSettings: { items: [{ name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions, ...over }] },
      });
      const RUNS = auto([command]);
      const NOTIFY = auto([{ type: 'send_notification', notificationChannelId: 'chan-1' }]);

      it('refuses an own enabled device-acting automation without execute', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks: [RUNS] })))
          .toMatchObject({ ok: false, status: 403, body: { code: 'AUTOMATION_EXECUTE_REQUIRED' } });
      });

      it('refuses an inherited one without execute', async () => {
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [RUNS] } })))
          .toMatchObject({ ok: false, status: 403, body: { code: 'AUTOMATION_EXECUTE_REQUIRED' } });
      });

      it('refuses with execute but no MFA', async () => {
        mfaState.satisfied = false;
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [RUNS] })))
          .toMatchObject({ ok: false, status: 403, body: { code: 'MFA_REQUIRED' } });
      });

      it('admits with execute and MFA', async () => {
        expect(await checkAddArming(AUTH, EXECUTE, policy({ featureLinks: [RUNS] }))).toEqual({ ok: true });
      });

      it('admits a disabled, notify-only or absent automation, own or inherited, for a write-only caller', async () => {
        for (const featureLinks of [[auto([command], { enabled: false })], [NOTIFY], []]) {
          expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ featureLinks }))).toEqual({ ok: true });
          expect(await checkAddArming(AUTH, WRITE_ONLY, policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks } })))
            .toEqual({ ok: true });
        }
        // An own notify-only link shields the inherited device-acting one.
        expect(await checkAddArming(AUTH, WRITE_ONLY, policy({
          parentPolicyId: 'parent', featureLinks: [NOTIFY], parentPolicy: { id: 'parent', featureLinks: [RUNS] },
        }))).toEqual({ ok: true });
      });
    });
  });
});

describe('assigning or activating a policy that carries a pam link (it decides elevation capture on every device reached)', () => {
  const WRITE = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
  const PAM = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'pam', action: 'manage_policy' }] } as any;
  const pamLink = (uacInterceptionEnabled: boolean) => ({ id: 'pam-link', featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled } });

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    canManagePartnerWideMock.mockReturnValue(true);
    executableRulesInForceMock.mockReset().mockResolvedValue(false);
  });

  it('refuses a caller with devices.write and MFA but no pam.manage_policy, whichever way the link is set', async () => {
    for (const on of [true, false]) {
      expect(await checkAddArming(AUTH, WRITE, policy({ featureLinks: [pamLink(on)] })))
        .toMatchObject({ ok: false, status: 403, body: { code: 'PAM_MANAGE_POLICY_REQUIRED' } });
    }
  });

  it('refuses a pam link inherited from the parent, and fails closed on an unresolvable parent', async () => {
    expect(await checkAddArming(AUTH, WRITE, policy({
      parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [pamLink(true)] },
    }))).toMatchObject({ ok: false, status: 403, body: { code: 'PAM_MANAGE_POLICY_REQUIRED' } });
    expect(await checkAddArming(AUTH, WRITE, policy({ parentPolicyId: 'parent', parentPolicy: null })))
      .toMatchObject({ ok: false, status: 403 });
  });

  it('admits pam.manage_policy with MFA; without MFA it is refused', async () => {
    expect(await checkAddArming(AUTH, PAM, policy({ featureLinks: [pamLink(true)] }))).toEqual({ ok: true });
    mfaState.satisfied = false;
    expect(await checkAddArming(AUTH, PAM, policy({ featureLinks: [pamLink(true)] })))
      .toMatchObject({ ok: false, body: { code: 'MFA_REQUIRED' } });
  });

  it('a policy with no pam link, own or inherited, is unaffected for the same caller', async () => {
    const lifecycle = { id: 'l', featureType: 'device_lifecycle', inlineSettings: {} };
    expect(await checkAddArming(AUTH, WRITE, policy({ featureLinks: [lifecycle] }))).toEqual({ ok: true });
    expect(await checkAddArming(AUTH, WRITE, policy({
      parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [lifecycle] },
    }))).toEqual({ ok: true });
  });

  it('a setup door with no person behind it treats a pam link as gated', async () => {
    expect(await policyArmsGatedFeature(policy({ featureLinks: [pamLink(false)] }))).toBe(true);
    expect(await policyArmsGatedFeature(policy({ parentPolicyId: 'parent', parentPolicy: { featureLinks: [pamLink(true)] } }))).toBe(true);
    expect(await policyArmsGatedFeature(policy())).toBe(false);
  });

  it('a setup door with no person behind it treats a device-acting automation as gated', async () => {
    const automationLink = (actions: unknown[]) => ({
      id: 'auto-link',
      featureType: 'automation',
      inlineSettings: { items: [{ name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions }] },
    });
    const runs = automationLink([{ type: 'execute_command', command: 'whoami', shell: 'powershell' }]);
    const notify = automationLink([{ type: 'send_notification', notificationChannelId: 'chan-1' }]);
    expect(await policyArmsGatedFeature(policy({ featureLinks: [runs] }))).toBe(true);
    expect(await policyArmsGatedFeature(policy({ parentPolicyId: 'parent', parentPolicy: { featureLinks: [runs] } }))).toBe(true);
    expect(await policyArmsGatedFeature(policy({ featureLinks: [notify] }))).toBe(false);
  });
});
