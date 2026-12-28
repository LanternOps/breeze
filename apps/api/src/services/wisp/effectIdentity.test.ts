/**
 * Wisp W02 Task 3 (R6, #12956) — the effect identity, the one service-name
 * rule and the lock keys. Pure functions: no database, no mocks.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  executeCommandDispatchPayload,
  WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES,
  wispCanonicalServiceName,
  wispServiceDispatchName,
  wispEffectIdentity,
  wispEffectLockKey,
  wispOperationLockKey,
  wispServiceNameRule,
  wispServiceNamesMatch,
  type WispNameRule,
} from './effectIdentity';

function effectKeyOf(toolName: string, args: Record<string, unknown>, rule: WispNameRule): string {
  const id = wispEffectIdentity(toolName, args, rule);
  if (!id.ok) throw new Error(`expected a keyed identity, got ${id.reason}`);
  return id.effectKey;
}

function restartKey(serviceName: unknown, osType: 'windows' | 'macos' | 'linux' | null): string {
  return effectKeyOf(
    'manage_services',
    { action: 'restart', deviceId: '11111111-1111-4111-8111-111111111111', serviceName },
    wispServiceNameRule(osType),
  );
}

describe('wispEffectIdentity', () => {
  it('platform rule', () => {
    expect(wispServiceNameRule('windows')).toBe('case_insensitive');
    expect(wispServiceNameRule('linux')).toBe('systemd_unit');
    expect(wispServiceNameRule('macos')).toBe('exact');
    expect(wispServiceNameRule(null)).toBe('exact');

    // Windows service names are case-insensitive: one effect.
    expect(restartKey('Spooler', 'windows')).toBe(restartKey('spooler', 'windows'));
    expect(restartKey('  Spooler ', 'windows')).toBe(restartKey('spooler', 'windows'));
    // Linux units and macOS labels are case-sensitive: two effects.
    expect(restartKey('Spooler', 'linux')).not.toBe(restartKey('spooler', 'linux'));
    expect(restartKey('Spooler', 'macos')).not.toBe(restartKey('spooler', 'macos'));
    // No device row: the exact rule.
    expect(restartKey('Spooler', null)).not.toBe(restartKey('spooler', null));
    // Every rule trims: padding is never part of the name the agent is sent (review A1).
    expect(restartKey(' spooler', 'linux')).toBe(restartKey('spooler', 'linux'));
    expect(restartKey('sshd ', 'macos')).toBe(restartKey('sshd', 'macos'));
    // Linux: one trailing `.service` is the same unit (the agent appends it).
    expect(restartKey('nginx.service', 'linux')).toBe(restartKey('nginx', 'linux'));
    // macOS and no device row: no suffix is removed.
    expect(restartKey('nginx.service', 'macos')).not.toBe(restartKey('nginx', 'macos'));
    expect(restartKey('nginx.service', null)).not.toBe(restartKey('nginx', null));

    // The same rule backs the comparison helper used by the guard, release check and watch.
    expect(wispCanonicalServiceName('  Spooler ', 'case_insensitive')).toBe('spooler');
    expect(wispCanonicalServiceName('  Spooler ', 'exact')).toBe('Spooler');
    expect(wispCanonicalServiceName(' nginx.service ', 'systemd_unit')).toBe('nginx');
    expect(wispServiceNamesMatch('Spooler', 'spooler', 'case_insensitive')).toBe(true);
    expect(wispServiceNamesMatch('Spooler', 'spooler', 'exact')).toBe(false);
    expect(wispServiceNamesMatch('sshd', 'sshd', 'exact')).toBe(true);
  });

  it('the name sent: trimmed, one trailing `.service` removed on Linux, other unit suffixes refused (review A1)', () => {
    expect(wispServiceDispatchName(' Spooler ', 'case_insensitive')).toEqual({ ok: true, name: 'Spooler' });
    expect(wispServiceDispatchName('nginx.service', 'systemd_unit')).toEqual({ ok: true, name: 'nginx' });
    expect(wispServiceDispatchName('nginx.service.service', 'systemd_unit')).toEqual({ ok: true, name: 'nginx.service' });
    expect(wispServiceDispatchName('nginx.service', 'exact')).toEqual({ ok: true, name: 'nginx.service' });
    for (const suffix of WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES) {
      expect(wispServiceDispatchName(`backup${suffix}`, 'systemd_unit'), suffix).toEqual({ ok: false, reason: 'unsupported_unit' });
      // Only Linux unit names carry unit suffixes.
      expect(wispServiceDispatchName(`backup${suffix}`, 'case_insensitive').ok, suffix).toBe(true);
    }
    expect(wispServiceDispatchName('   ', 'exact')).toEqual({ ok: false, reason: 'empty' });
    expect(wispServiceDispatchName('.service', 'systemd_unit')).toEqual({ ok: false, reason: 'empty' });
  });

  it('execute_command: the serviceName alias and payload.name are one effect, as the handler dispatches them (review A3)', () => {
    const call = (payload: Record<string, unknown>) => effectKeyOf(
      'execute_command', { deviceId: 'd-1', commandType: 'restart_service', payload }, 'case_insensitive',
    );
    expect(call({ serviceName: 'Spooler' })).toBe(call({ name: 'Spooler' }));
    // `name` wins when both are given, as in the handler.
    expect(call({ name: 'Spooler', serviceName: 'W32Time' })).toBe(call({ name: 'Spooler' }));
    expect(call({ serviceName: 'W32Time' })).not.toBe(call({ name: 'Spooler' }));
    // Only the three service commands fold the alias.
    const kill = (payload: Record<string, unknown>) => effectKeyOf(
      'execute_command', { deviceId: 'd-1', commandType: 'kill_process', payload }, 'case_insensitive',
    );
    expect(kill({ serviceName: 'x' })).not.toBe(kill({ name: 'x' }));
    expect(executeCommandDispatchPayload('restart_service', { serviceName: 'a' })).toEqual({ name: 'a' });
    expect(executeCommandDispatchPayload('file_read', { serviceName: 'a' })).toEqual({ serviceName: 'a' });
  });

  it('a restart is identified by its service alone, not by the other arguments', () => {
    const a = effectKeyOf('manage_services', { action: 'restart', serviceName: 'Spooler', deviceId: 'd-1' }, 'case_insensitive');
    const b = effectKeyOf('manage_services', { action: 'restart', serviceName: 'spooler', deviceId: 'd-2', note: 'x' }, 'case_insensitive');
    expect(a).toBe(b);
  });

  it('a restart without a string service name falls back to the full arguments', () => {
    const missing = effectKeyOf('manage_services', { action: 'restart', deviceId: 'd-1' }, 'exact');
    const otherDevice = effectKeyOf('manage_services', { action: 'restart', deviceId: 'd-2' }, 'exact');
    const numeric = effectKeyOf('manage_services', { action: 'restart', deviceId: 'd-1', serviceName: 42 }, 'exact');
    expect(missing).not.toBe(otherDevice);
    expect(numeric).not.toBe(missing);
  });

  it('two execute_command sub-operations give two keys', () => {
    const a = wispEffectIdentity('execute_command', { commandType: 'flush_dns', deviceId: 'd-1' }, 'exact');
    const b = wispEffectIdentity('execute_command', { commandType: 'renew_ip', deviceId: 'd-1' }, 'exact');
    expect(a).toMatchObject({ ok: true, opKey: 'execute_command:flush_dns' });
    expect(b).toMatchObject({ ok: true, opKey: 'execute_command:renew_ip' });
    if (!a.ok || !b.ok) throw new Error('expected keyed identities');
    expect(a.effectKey).not.toBe(b.effectKey);
  });

  it('a 255-character service name gives a bounded key', () => {
    const long = 'S'.repeat(255);
    const id = wispEffectIdentity('manage_services', { action: 'restart', serviceName: long }, 'exact');
    expect(id).toMatchObject({ ok: true, opKey: 'manage_services:restart' });
    if (!id.ok) throw new Error('expected a keyed identity');
    expect(id.effectKey).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(id.effectKey).toHaveLength(71);
    // Names that differ only past character 200 stay distinct (no truncation).
    const sibling = effectKeyOf('manage_services', { action: 'restart', serviceName: `${'S'.repeat(254)}T` }, 'exact');
    expect(sibling).not.toBe(id.effectKey);
  });

  it('an op key over 200 characters is refused', () => {
    // canonicalPolicyKey = `${tool}:${action}`; 'manage_services:' is 16 characters.
    const atLimit = wispEffectIdentity('manage_services', { action: 'a'.repeat(184) }, 'exact');
    expect(atLimit.ok).toBe(true);
    if (atLimit.ok) expect(atLimit.opKey).toHaveLength(200);

    const over = wispEffectIdentity('manage_services', { action: 'a'.repeat(185) }, 'exact');
    expect(over).toEqual({ ok: false, reason: 'op_key_too_long' });
  });

  it('redacted arguments give a different key from the full arguments', () => {
    // A refused row stores `{ action }` only; its key must not collide with the real effect.
    const full = effectKeyOf('manage_services', { action: 'restart', serviceName: 'Spooler', deviceId: 'd-1' }, 'case_insensitive');
    const redacted = effectKeyOf('manage_services', { action: 'restart' }, 'case_insensitive');
    expect(redacted).not.toBe(full);

    const fullPatch = effectKeyOf('manage_patches', { action: 'install', patchIds: ['p-1'], deviceId: 'd-1' }, 'exact');
    const redactedPatch = effectKeyOf('manage_patches', { action: 'install' }, 'exact');
    expect(redactedPatch).not.toBe(fullPatch);
  });

  it('the key does not depend on argument key order', () => {
    const a = effectKeyOf('manage_patches', { action: 'install', deviceId: 'd-1', options: { reboot: false, window: 'now' } }, 'exact');
    const b = effectKeyOf('manage_patches', { options: { window: 'now', reboot: false }, deviceId: 'd-1', action: 'install' }, 'exact');
    expect(a).toBe(b);
  });

  it('the key is sha256 over the JSON pair [op key, effect object]', () => {
    // Frozen format: stored keys and keys recomputed from stored arguments must agree.
    const expectedRestart = 'sha256:' + createHash('sha256')
      .update(JSON.stringify(['manage_services:restart', { serviceName: 'spooler' }]), 'utf8')
      .digest('hex');
    expect(effectKeyOf('manage_services', { action: 'restart', serviceName: 'Spooler' }, 'case_insensitive'))
      .toBe(expectedRestart);

    const expectedOther = 'sha256:' + createHash('sha256')
      .update(JSON.stringify(['manage_patches:install', { action: 'install', deviceId: 'd-1' }]), 'utf8')
      .digest('hex');
    expect(effectKeyOf('manage_patches', { deviceId: 'd-1', action: 'install' }, 'exact')).toBe(expectedOther);
  });
});

describe('Wisp lock keys', () => {
  it('lock key formats', () => {
    expect(wispEffectLockKey('org-1', 'dev-1', 'sha256:abc')).toBe('wisp-effect:org-1:dev-1:sha256:abc');
    expect(wispOperationLockKey('org-1', 'manage_services:restart')).toBe('wisp-operation:org-1:manage_services:restart');
  });
});
