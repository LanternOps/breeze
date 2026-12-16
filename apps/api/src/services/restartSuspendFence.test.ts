import { beforeEach, describe, expect, it, vi } from 'vitest';

// The shipped minimum is null (no agent release yet); the claim rule is
// exercised with one set here.
const minVersion = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    agentSupportsBitLockerSuspend: (v: string | null | undefined) => actual.agentVersionAtLeast(v, minVersion.value),
  };
});

import {
  payloadCarriesRestartSuspendKey,
  restartSuspendClaimRefusal,
  withRestartSuspendKey,
} from './restartSuspendFence';

// #12321 — the agent reads the BitLocker-suspend request as a top-level payload
// key. Until the server-side rules exist, no command may carry it, whatever its
// value: a `false` or `null` today is a `true` one edit later.
describe('payloadCarriesRestartSuspendKey', () => {
  it.each([
    ['true', { suspendBitLocker: true }],
    ['false', { suspendBitLocker: false }],
    ['null', { suspendBitLocker: null }],
    ['a string', { suspendBitLocker: 'yes' }],
    ['beside other keys', { delay: 0, suspendBitLocker: true }],
    // Go's struct decoding (encoding/json) matches field names without regard
    // to case and folds U+017F (long s) to "s" and U+212A (Kelvin sign) to "k",
    // so every spelling an agent could read as the key is refused.
    ['a differently cased key', { SuspendBitLocker: true }],
    ['an upper-case key', { SUSPENDBITLOCKER: true }],
    ['a lower-case key', { suspendbitlocker: true }],
    ['a long s (U+017F)', { '\u017FuspendBitLocker': true }],
    ['a Kelvin sign (U+212A)', { 'suspendBitLoc\u212Aer': true }],
  ])('flags a payload whose top level carries the key (%s)', (_label, payload) => {
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(true);
  });

  it.each([
    ['an empty object', {}],
    ['an ordinary restart payload', { delay: 5, source: 'mobile' }],
    ['undefined', undefined],
    ['null', null],
    ['an array', [{ suspendBitLocker: true }]],
    ['a string', 'suspendBitLocker'],
    // The agent reads only the top level; a script run's nested parameters
    // never reach a restart handler.
    ['a nested object', { parameters: { suspendBitLocker: true } }],
    ['a longer key', { suspendBitLockers: true }],
    ['a separated key', { suspend_bitlocker: true }],
  ])('passes a payload without the top-level key (%s)', (_label, payload) => {
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(false);
  });

  it('flags the key on an object with no prototype (as parsed JSON can be built)', () => {
    const payload = Object.create(null) as Record<string, unknown>;
    payload.suspendBitLocker = true;
    expect(payloadCarriesRestartSuspendKey(payload)).toBe(true);
  });
});

// #13202 — the one way the key is put on a command: the server's decision.
describe('withRestartSuspendKey', () => {
  it('adds the key as true and keeps the rest of the payload', () => {
    const out = withRestartSuspendKey({ delayMinutes: 15, reason: 'patch' });
    expect(out).toEqual({ delayMinutes: 15, reason: 'patch', suspendBitLocker: true });
    expect(payloadCarriesRestartSuspendKey(out)).toBe(true);
  });

  it('does not mutate its input', () => {
    const input = { source: 'mobile' };
    withRestartSuspendKey(input);
    expect(input).toEqual({ source: 'mobile' });
  });

  it('refuses a payload that already carries the key in any spelling', () => {
    expect(() => withRestartSuspendKey({ SuspendBitLocker: false })).toThrow();
  });
});

// #13202 — delivery: a row carrying the key reaches an agent only when the
// server marked it, it is a restart, the device is Windows and the agent can
// suspend.
describe('restartSuspendClaimRefusal', () => {
  const windows = { osType: 'windows', agentVersion: '0.140.0' };
  beforeEach(() => { minVersion.value = '0.140.0'; });

  it('passes a marked restart to a supported Windows agent', () => {
    for (const type of ['reboot', 'reboot_safe_mode', 'force_reboot', 'schedule_reboot']) {
      expect(restartSuspendClaimRefusal(windows, { type, bitlockerSuspend: true })).toBeNull();
    }
  });

  it('cancels an unmarked row', () => {
    expect(restartSuspendClaimRefusal(windows, { type: 'reboot', bitlockerSuspend: false }))
      .toBe('restart_suspend_not_allowed');
  });

  it('cancels a marked non-restart row', () => {
    expect(restartSuspendClaimRefusal(windows, { type: 'script', bitlockerSuspend: true }))
      .toBe('restart_suspend_not_allowed');
  });

  it('cancels a marked row for a device that is no longer Windows', () => {
    expect(restartSuspendClaimRefusal({ ...windows, osType: 'linux' }, { type: 'reboot', bitlockerSuspend: true }))
      .toBe('restart_suspend_not_allowed');
  });

  it.each(['0.139.0', '', 'dev', null])('cancels a marked row for agent %j as too old', (agentVersion) => {
    expect(restartSuspendClaimRefusal({ ...windows, agentVersion }, { type: 'reboot', bitlockerSuspend: true }))
      .toBe('restart_suspend_agent_too_old');
  });

  it('with no minimum set, every carrier is cancelled', () => {
    minVersion.value = null;
    expect(restartSuspendClaimRefusal(windows, { type: 'reboot', bitlockerSuspend: true }))
      .toBe('restart_suspend_agent_too_old');
  });
});
