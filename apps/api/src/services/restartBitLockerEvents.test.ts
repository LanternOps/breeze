import { describe, expect, it } from 'vitest';
import {
  RESTART_BITLOCKER_OUTCOMES,
  parseRestartBitLockerEvent,
  restartBitLockerAuditAction,
  restartBitLockerAuditResult,
} from './restartBitLockerEvents';

const ID = 'a'.repeat(32);

const event = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  operation: 'b'.repeat(32),
  outcome: 'suspended',
  atUnixMs: 1796431784663,
  source: 'reboot',
  owner: '9d0662ea-7fc2-4b77-a08b-b45b53acbd6a',
  ...overrides,
});

describe('restartBitLockerAuditAction', () => {
  it.each([
    ['suspended', 'device.reboot.bitlocker_suspended'],
    ['not_needed', 'device.reboot.bitlocker_not_needed'],
    ['not_protected', 'device.reboot.bitlocker_not_needed'],
    ['unavailable', 'device.reboot.bitlocker_not_needed'],
    ['already_suspended', 'device.reboot.bitlocker_not_needed'],
    ['failed', 'device.reboot.bitlocker_suspend_failed'],
    ['resumed_after_restart', 'device.reboot.bitlocker_resumed'],
    ['resumed_by_windows', 'device.reboot.bitlocker_resumed'],
    ['resumed_no_restart', 'device.reboot.bitlocker_resumed'],
    ['resumed_deadline', 'device.reboot.bitlocker_resumed'],
    ['released', 'device.reboot.bitlocker_released'],
    ['resume_failed', 'device.reboot.bitlocker_resume_failed'],
    ['something_new', 'device.reboot.bitlocker_other'],
  ])('%s -> %s', (outcome, action) => {
    expect(restartBitLockerAuditAction(outcome)).toBe(action);
  });

  it('maps every agent outcome to a specific action', () => {
    for (const outcome of RESTART_BITLOCKER_OUTCOMES) {
      expect(restartBitLockerAuditAction(outcome)).not.toBe('device.reboot.bitlocker_other');
    }
    expect(RESTART_BITLOCKER_OUTCOMES).toHaveLength(12);
  });

  it('marks only a failed suspend and a failed switch-back as failures', () => {
    expect(restartBitLockerAuditResult('failed')).toBe('failure');
    expect(restartBitLockerAuditResult('resume_failed')).toBe('failure');
    expect(restartBitLockerAuditResult('suspended')).toBe('success');
    expect(restartBitLockerAuditResult('released')).toBe('success');
  });
});

describe('parseRestartBitLockerEvent', () => {
  it('accepts an event as the agent sends it', () => {
    expect(parseRestartBitLockerEvent(event())).toEqual({ kind: 'valid', event: event() });
  });

  it('accepts an event without the optional members', () => {
    const minimal = { id: ID, outcome: 'already_suspended', atUnixMs: 1 };
    expect(parseRestartBitLockerEvent(minimal)).toEqual({ kind: 'valid', event: minimal });
  });

  it('truncates nothing and keeps a 500-character error', () => {
    const e = event({ outcome: 'failed', error: 'x'.repeat(500) });
    expect(parseRestartBitLockerEvent(e)).toEqual({ kind: 'valid', event: e });
  });

  it.each([
    ['an outcome with capitals', { outcome: 'Suspended' }],
    ['a negative time', { atUnixMs: -1 }],
    ['a fractional time', { atUnixMs: 1.5 }],
    ['an error over 500 characters', { error: 'x'.repeat(501) }],
    ['an owner over 64 characters', { owner: 'o'.repeat(65) }],
    ['a bad operation id', { operation: 'not-hex' }],
    ['a bad source', { source: 'Reboot!' }],
  ])('rejects %s but keeps the readable id', (_name, overrides) => {
    const parsed = parseRestartBitLockerEvent(event(overrides));
    expect(parsed).toMatchObject({ kind: 'rejected', id: ID });
    expect(parsed.kind === 'rejected' && parsed.reason.length).toBeGreaterThan(0);
    expect(parsed.kind === 'rejected' && parsed.reason.length).toBeLessThanOrEqual(64);
  });

  it.each([
    ['no id', { id: undefined }],
    ['a short id', { id: 'abc' }],
    ['an uppercase id', { id: 'A'.repeat(32) }],
  ])('cannot acknowledge an event with %s', (_name, overrides) => {
    expect(parseRestartBitLockerEvent(event(overrides))).toEqual({ kind: 'unreadable' });
  });

  it.each([null, 'text', 42, ['array']])('treats %p as unreadable', (raw) => {
    expect(parseRestartBitLockerEvent(raw)).toEqual({ kind: 'unreadable' });
  });

  it('accepts an outcome the server does not know yet (audited as other)', () => {
    expect(parseRestartBitLockerEvent(event({ outcome: 'protection_restored' })))
      .toMatchObject({ kind: 'valid' });
  });
});
