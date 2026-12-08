import { describe, expect, it, vi } from 'vitest';

vi.mock('../../middleware/auth', () => ({
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

import {
  automationWriteActsOnDevicesBeyond as actsBeyond,
  checkAutomationExecuteAllowed,
  checkAutomationLinkWrite,
} from './automationExecuteGate';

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
