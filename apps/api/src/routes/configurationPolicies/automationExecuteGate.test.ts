import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import {
  AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE,
  automationOverrideDeleteActsBeyond,
  automationSettingsActOnDevices,
  automationWriteActsOnDevicesBeyond as actsBeyond,
  checkAutomationExecuteAllowed,
  checkAutomationLinkWrite,
  checkAutomationReachAllowed,
  policyRunsDeviceActingAutomation,
} from './automationExecuteGate';

// The gate imports the automation runtime lazily on the first device-acting
// item. Cold, that import can outlast the 5 s test timeout on a loaded host, so
// it is warmed once here instead of inside whichever test runs first.
beforeAll(async () => {
  await import('../../services/automationRuntime');
}, 60_000);

const SCRIPT_ID = '66666666-6666-6666-6666-666666666666';
const command = (cmd = 'whoami') => ({ type: 'execute_command', command: cmd, shell: 'powershell' });
const notify = { type: 'send_notification', notificationChannelId: 'chan-1' };
const item = (actions: unknown[], over: Record<string, unknown> = {}) => ({
  name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC', actions, onFailure: 'stop', ...over,
});
const settings = (...items: unknown[]) => ({ items });
const perms = (...pairs: Array<[string, string]>) =>
  ({ permissions: pairs.map(([resource, action]) => ({ resource, action })), partnerId: null, orgId: 'o', roleId: 'r', scope: 'organization' }) as any;

describe('automationWriteActsOnDevicesBeyond', () => {
  it('a device-acting automation in a new link (nothing stored) acts beyond', async () => {
    expect(await actsBeyond(null, settings(item([command()])))).toBe(true);
  });

  it('notification-only, alert-only and ai_triage automations never act on devices', async () => {
    expect(await actsBeyond(null, settings(item([notify, { type: 'create_alert', alertMessage: 'x' }, { type: 'ai_triage' }])))).toBe(false);
  });

  it('an unchanged device-acting automation does not act beyond the stored one, whatever its name or position', async () => {
    const stored = settings(item([notify], { name: 'N' }), item([command()], { name: 'C' }));
    expect(await actsBeyond(stored, settings(item([command()], { name: 'Renamed', sortOrder: 0 }), item([notify], { name: 'N2' })))).toBe(false);
  });

  it('a stored action written with an alias spelling matches its canonical form', async () => {
    const stored = settings(item([{ type: 'run_script', script_id: SCRIPT_ID }]));
    expect(await actsBeyond(stored, settings(item([{ type: 'run_script', scriptId: SCRIPT_ID }])))).toBe(false);
  });

  it('defaults match the write path: absent enabled, timezone and onFailure equal their stored defaults', async () => {
    const stored = settings(item([command()]));
    const next = settings({ name: 'A', triggerType: 'schedule', cronExpression: '0 2 * * *', actions: [command()] });
    expect(await actsBeyond(stored, next)).toBe(false);
  });

  it.each([
    ['command text', { actions: [command('hostname')] }],
    ['cron', { cronExpression: '*/5 * * * *' }],
    ['timezone', { timezone: 'Europe/Berlin' }],
    ['trigger type', { triggerType: 'event', eventType: 'device.offline' }],
    ['on-failure', { onFailure: 'continue' }],
    ['event type alone', { triggerType: 'event', eventType: 'device.offline' }, { triggerType: 'event', eventType: 'device.online' }],
    ['shell', { actions: [{ ...command(), shell: 'cmd' }] }],
    ['action order', { actions: [notify, command()] }, { actions: [command(), notify] }],
    ['a notification beside the command', { actions: [command(), notify] }],
  ])('changing the %s of a device-acting automation acts beyond', async (_name, over, storedOver: Record<string, unknown> = {}) => {
    expect(await actsBeyond(settings(item([command()], storedOver)), settings(item([command()], over)))).toBe(true);
  });

  describe('trigger list (#13837)', () => {
    const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const nightly = { id: KEY, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' };
    // A stored item as the save writes it: both shapes, agreeing.
    const storedBoth = () => settings(item([command()], { triggers: [nightly], quietPeriodMinutes: 60 }));

    it.each([
      ['trigger list alone (legacy fields kept)', { triggers: [{ ...nightly, cron: '*/5 * * * *' }] }],
      ['trigger list kind', { triggers: [{ id: KEY, kind: 'event', eventType: 'device.online' }] }],
      ['trigger list emptied', { triggers: [] }],
      ['quiet period', { quietPeriodMinutes: 0 }],
      ['legacy cron with the list sent back unchanged', { cronExpression: '*/5 * * * *' }],
    ])('changing the %s of a device-acting automation acts beyond', async (_name, over) => {
      expect(await actsBeyond(storedBoth(), settings(item([command()], { triggers: [nightly], quietPeriodMinutes: 60, ...over })))).toBe(true);
    });

    it('a list sent without legacy fields that changes the schedule acts beyond', async () => {
      const next = settings({ name: 'A', enabled: true, actions: [command()], triggers: [{ ...nightly, cron: '*/5 * * * *' }] });
      expect(await actsBeyond(storedBoth(), next)).toBe(true);
    });

    it('a list that is not schedules and events vouches for nothing', async () => {
      expect(await actsBeyond(storedBoth(), settings(item([command()], { triggers: 'nightly' })))).toBe(true);
      expect(await actsBeyond(storedBoth(), settings(item([command()], { triggers: [{ kind: 'webhook' }] })))).toBe(true);
    });

    it('an unchanged item does not act beyond: sent back as read, or with the list alone, or legacy alone over a stored list', async () => {
      expect(await actsBeyond(storedBoth(), storedBoth())).toBe(false);
      // Trigger ids, and the quiet period at its default, change nothing that runs.
      expect(await actsBeyond(storedBoth(), settings(item([command()], { triggers: [{ ...nightly, id: undefined }] })))).toBe(false);
      const listOnly = settings({ name: 'A', enabled: true, actions: [command()], onFailure: 'stop', triggers: [nightly] });
      expect(await actsBeyond(storedBoth(), listOnly)).toBe(false);
      // A link stored before trigger lists existed, saved with the same schedule as a list.
      expect(await actsBeyond(settings(item([command()])), listOnly)).toBe(false);
      expect(await actsBeyond(settings(item([command()])), storedBoth())).toBe(false);
    });
  });

  describe('a quiet period the caller did not send is the one the save keeps (#13824)', () => {
    const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stored = (over: Record<string, unknown> = {}) => settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 0, ...over }));

    it('renaming an item by its key, or saving it by its name, does not act beyond', async () => {
      expect(await actsBeyond(stored(), settings(item([command()], { itemKey: KEY, name: 'Renamed' })))).toBe(false);
      expect(await actsBeyond(stored(), settings(item([command()], { itemKey: KEY.toUpperCase() })))).toBe(false);
      expect(await actsBeyond(stored(), settings(item([command()])))).toBe(false);
    });

    it('the value kept is the stored one, whatever it is', async () => {
      const thirty = stored({ quietPeriodMinutes: 30 });
      expect(await actsBeyond(thirty, settings(item([command()], { itemKey: KEY })))).toBe(false);
      expect(await actsBeyond(thirty, settings(item([command()])))).toBe(false);
      expect(await actsBeyond(thirty, settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 0 })))).toBe(true);
    });

    it('a sent value is compared as sent', async () => {
      expect(await actsBeyond(stored(), settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 60 })))).toBe(true);
      expect(await actsBeyond(stored({ quietPeriodMinutes: 60 }), settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 0 })))).toBe(true);
    });

    it('an item the save stores as a new one has the default, not a stored item\'s value', async () => {
      const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      // Neither its key nor its name is a stored item's.
      expect(await actsBeyond(stored(), settings(item([command()], { itemKey: other, name: 'New' })))).toBe(true);
      // The second use of one key.
      expect(await actsBeyond(
        settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 0 }), item([command()], { itemKey: other, name: 'B', quietPeriodMinutes: 0 })),
        settings(item([command()], { itemKey: KEY }), item([command()], { itemKey: KEY, name: 'C' })),
      )).toBe(true);
    });
  });

  it('duplicating a device-acting automation acts beyond (each stored one vouches for one)', async () => {
    expect(await actsBeyond(settings(item([command()])), settings(item([command()]), item([command()], { name: 'B' })))).toBe(true);
  });

  it('enabling a stored disabled one acts beyond; disabling or removing one does not', async () => {
    const disabled = settings(item([command()], { enabled: false }));
    const enabled = settings(item([command()]));
    expect(await actsBeyond(disabled, enabled)).toBe(true);
    expect(await actsBeyond(enabled, disabled)).toBe(false);
    expect(await actsBeyond(enabled, settings())).toBe(false);
    expect(await actsBeyond(enabled, undefined)).toBe(false);
  });

  it('a stored automation that no longer normalizes vouches for nothing (fails closed)', async () => {
    const storedBroken = settings(item([{ type: 'run_script' }, command()]));
    expect(await actsBeyond(storedBroken, settings(item([{ type: 'run_script' }, command()])))).toBe(true);
  });

  it('a device-acting automation that does not normalize acts beyond (authorization before validation)', async () => {
    expect(await actsBeyond(settings(item([command()])), settings(item([{ type: 'deploy_software' }])))).toBe(true);
  });

  it('ignores non-object settings, items and actions', async () => {
    expect(await actsBeyond(null, 'x')).toBe(false);
    expect(await actsBeyond(null, { items: 'x' })).toBe(false);
    expect(await actsBeyond(null, settings(null, 'x', item(['x' as unknown])))).toBe(false);
  });
});

describe('checkAutomationExecuteAllowed', () => {
  const mfa = { token: { mfa: true } } as any;

  it('fails closed without resolved permissions', async () => {
    expect(checkAutomationExecuteAllowed(mfa, undefined)).toMatchObject({ allowed: false, body: { code: 'AUTOMATION_EXECUTE_REQUIRED' } });
  });

  it('refuses devices:write without devices:execute', async () => {
    expect(checkAutomationExecuteAllowed(mfa, perms(['devices', 'write']))).toMatchObject({ allowed: false, body: { code: 'AUTOMATION_EXECUTE_REQUIRED' } });
  });

  it('refuses devices:execute without an MFA-assured session', async () => {
    expect(checkAutomationExecuteAllowed({ token: { mfa: false } } as any, perms(['devices', 'execute'])))
      .toEqual({ allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } });
  });

  it('allows devices:execute with MFA', async () => {
    expect(checkAutomationExecuteAllowed(mfa, perms(['devices', 'execute']))).toEqual({ allowed: true });
  });

  it('checkAutomationLinkWrite reads no permissions when nothing new acts on devices', async () => {
    expect(await checkAutomationLinkWrite(mfa, undefined, null, settings(item([notify])))).toEqual({ allowed: true });
    expect(await checkAutomationLinkWrite(mfa, undefined, null, settings(item([command()])))).toMatchObject({ allowed: false });
  });
});

// Strix finding (round 2) on #13626: which devices an automation reaches is set
// by the policy's assignments, its status and inheritance, so those doors need
// to know whether the policy ends up with an enabled device-acting automation.
describe('automationSettingsActOnDevices', () => {
  it('an enabled automation with a device-acting action acts on devices', () => {
    expect(automationSettingsActOnDevices(settings(item([notify, command()])))).toBe(true);
    expect(automationSettingsActOnDevices(settings(item([{ type: 'run_script', scriptId: SCRIPT_ID }])))).toBe(true);
    expect(automationSettingsActOnDevices(settings(item([{ type: 'deploy_software', packageId: 'p' }])))).toBe(true);
  });

  it('an automation with no `enabled` field counts as enabled, as the write path decomposes it', () => {
    expect(automationSettingsActOnDevices(settings({ name: 'A', actions: [command()] }))).toBe(true);
  });

  it('a device-acting automation that does not normalize still counts (fails closed)', () => {
    expect(automationSettingsActOnDevices(settings(item([{ type: 'run_script' }])))).toBe(true);
  });

  it('disabled, notify-only, alert-only, ai_triage, empty and malformed settings do not', () => {
    expect(automationSettingsActOnDevices(settings(item([command()], { enabled: false })))).toBe(false);
    expect(automationSettingsActOnDevices(settings(item([notify, { type: 'create_alert', alertMessage: 'x' }, { type: 'ai_triage' }])))).toBe(false);
    expect(automationSettingsActOnDevices(settings())).toBe(false);
    expect(automationSettingsActOnDevices(null)).toBe(false);
    expect(automationSettingsActOnDevices({ items: 'x' })).toBe(false);
    expect(automationSettingsActOnDevices(settings(null, 'x', item(['x' as unknown])))).toBe(false);
  });
});

describe('policyRunsDeviceActingAutomation', () => {
  const link = (inlineSettings: unknown) => ({ id: 'auto-link', featureType: 'automation', inlineSettings });
  const ACTS = settings(item([command()]));
  const NOTIFY = settings(item([notify]));

  it("reads the policy's own automation link", () => {
    expect(policyRunsDeviceActingAutomation({ featureLinks: [link(ACTS)] })).toBe(true);
    expect(policyRunsDeviceActingAutomation({ featureLinks: [link(NOTIFY)] })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ featureLinks: [link(settings(item([command()], { enabled: false })))] })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ featureLinks: [] })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ featureLinks: [{ featureType: 'patch', inlineSettings: ACTS }] })).toBe(false);
  });

  it('without an own link, reads the inherited one', () => {
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(true);
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [], parentPolicy: { featureLinks: [link(NOTIFY)] } })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [], parentPolicy: { featureLinks: [] } })).toBe(false);
  });

  it('an own link wins whole over the inherited one, as the effective view resolves it', () => {
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [link(NOTIFY)], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [link(settings())], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(false);
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [link(ACTS)], parentPolicy: { featureLinks: [] } })).toBe(true);
  });

  it('a parent that is set but could not be read fails closed', () => {
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [], parentPolicy: null })).toBe(true);
    expect(policyRunsDeviceActingAutomation({ parentPolicyId: 'p', featureLinks: [] })).toBe(true);
  });
});

describe('automationOverrideDeleteActsBeyond', () => {
  const link = (inlineSettings: unknown) => ({ id: 'auto-link', featureType: 'automation', inlineSettings });
  const ACTS = settings(item([command()]));
  const NOTIFY = settings(item([notify]));

  it('a policy with no parent reverts to nothing: never beyond', async () => {
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: null, featureLinks: [link(NOTIFY)] })).toBe(false);
  });

  it('reverting a notify-only or empty override to a device-acting parent link acts beyond', async () => {
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(NOTIFY)], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(true);
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(settings())], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(true);
  });

  it('reverting to the same device-acting automation, or to a parent that runs none, does not', async () => {
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(ACTS)], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(false);
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(ACTS)], parentPolicy: { featureLinks: [link(NOTIFY)] } })).toBe(false);
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(ACTS)], parentPolicy: { featureLinks: [] } })).toBe(false);
  });

  it('compares the parent\'s automation as stored, not as an update of the deleted one', async () => {
    const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const own = settings(item([command()], { itemKey: KEY, quietPeriodMinutes: 0 }));
    // Same name, no value of its own: 60 by default, not the 0 of the override.
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(own)], parentPolicy: { featureLinks: [link(ACTS)] } })).toBe(true);
  });

  it('an unreadable parent fails closed', async () => {
    expect(await automationOverrideDeleteActsBeyond({ parentPolicyId: 'p', featureLinks: [link(NOTIFY)], parentPolicy: null })).toBe(true);
  });
});

describe('checkAutomationReachAllowed', () => {
  const mfa = { token: { mfa: true } } as any;

  it('refuses devices:write alone with the same code and a reach message', () => {
    expect(checkAutomationReachAllowed(mfa, perms(['devices', 'write']))).toEqual({
      allowed: false,
      body: { error: AUTOMATION_REACH_EXECUTE_REQUIRED_MESSAGE, code: 'AUTOMATION_EXECUTE_REQUIRED' },
    });
    expect(checkAutomationReachAllowed(mfa, undefined)).toMatchObject({ allowed: false, body: { code: 'AUTOMATION_EXECUTE_REQUIRED' } });
  });

  it('refuses execute without MFA, allows execute with MFA', () => {
    expect(checkAutomationReachAllowed({ token: { mfa: false } } as any, perms(['devices', 'execute'])))
      .toEqual({ allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } });
    expect(checkAutomationReachAllowed(mfa, perms(['devices', 'execute']))).toEqual({ allowed: true });
  });
});
