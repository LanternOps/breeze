import { describe, expect, it } from 'vitest';
import { BILLABLE_DEVICE_ROLES } from '@breeze/shared/validators';
import { shouldAutoApplyAgentReportedDeviceRole } from './helpers';
import { resolveAgentReportedDeviceRole } from '../../services/agentReportedDeviceRole';

describe('resolveAgentReportedDeviceRole', () => {
  const auto = (deviceRole: string | null) => ({ deviceRole, deviceRoleSource: 'auto' });

  // `unknown` is what an agent sends when it cannot classify the machine, and
  // what an install that sends no role is taken to report. It is not a role,
  // so a device keeps the role it has.
  it.each(BILLABLE_DEVICE_ROLES)('a reported unknown leaves the stored role %s unchanged', (stored) => {
    expect(resolveAgentReportedDeviceRole(auto(stored), 'unknown')).toEqual({ kind: 'unchanged' });
  });

  it.each([undefined, null, ''])('no reported role (%s) leaves the stored role unchanged', (reported) => {
    expect(resolveAgentReportedDeviceRole(auto('workstation'), reported)).toEqual({ kind: 'unchanged' });
  });

  it('a reported unknown over a stored unknown is unchanged', () => {
    expect(resolveAgentReportedDeviceRole(auto('unknown'), 'unknown')).toEqual({ kind: 'unchanged' });
  });

  it('a reported unknown over a stored null is written', () => {
    expect(resolveAgentReportedDeviceRole(auto(null), 'unknown')).toEqual({ kind: 'apply', deviceRole: 'unknown' });
  });

  it.each([
    ['unknown', 'workstation'],
    [null, 'workstation'],
    ['unknown', 'nas'],
    ['workstation', 'nas'],
  ])('a stored %s takes the non-privileged report %s', (stored, reported) => {
    expect(resolveAgentReportedDeviceRole(auto(stored), reported)).toEqual({ kind: 'apply', deviceRole: reported });
  });

  it.each([
    ['workstation', 'server'],
    ['unknown', 'server'],
    [null, 'server'],
    ['server', 'workstation'],
    ['server', 'nas'],
  ])('a report moving a stored %s to %s is withheld', (stored, reported) => {
    expect(resolveAgentReportedDeviceRole(auto(stored), reported)).toEqual({ kind: 'withheld', from: stored, reported });
  });

  it('a server that reports server is unchanged', () => {
    expect(resolveAgentReportedDeviceRole(auto('server'), 'server')).toEqual({ kind: 'unchanged' });
  });

  it.each(['manual', 'discovery', 'ai'])('a role set by %s stays, whatever the agent reports', (deviceRoleSource) => {
    for (const reported of ['unknown', 'nas', 'server']) {
      expect(resolveAgentReportedDeviceRole({ deviceRole: 'workstation', deviceRoleSource }, reported)).toEqual({ kind: 'unchanged' });
    }
  });
});

describe('shouldAutoApplyAgentReportedDeviceRole', () => {
  it('auto-applies a flip between two non-privileged roles', () => {
    expect(shouldAutoApplyAgentReportedDeviceRole('workstation', 'nas')).toBe(true);
  });

  it('auto-applies the unchanged steady-state re-report', () => {
    expect(shouldAutoApplyAgentReportedDeviceRole('workstation', 'workstation')).toBe(true);
  });

  it('withholds an agent-reported flip from a non-privileged role into a privileged one', () => {
    expect(shouldAutoApplyAgentReportedDeviceRole('workstation', 'server')).toBe(false);
  });

  it('withholds an agent-reported flip from unknown into a privileged one', () => {
    expect(shouldAutoApplyAgentReportedDeviceRole('unknown', 'server')).toBe(false);
  });

  it('still applies a re-report of an already-privileged role (no elevation happening)', () => {
    expect(shouldAutoApplyAgentReportedDeviceRole('server', 'server')).toBe(true);
  });

  // Per-role contract lines and role-targeted groups both read the stored
  // role, so the agent's own report does not move a device out of `server`
  // either; an admin pins the new role instead.
  it.each(['workstation', 'nas', 'unknown'])('withholds an agent-reported flip from a privileged role to %s', (reported) => {
    expect(shouldAutoApplyAgentReportedDeviceRole('server', reported)).toBe(false);
  });
});
