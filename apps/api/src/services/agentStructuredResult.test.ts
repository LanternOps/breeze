import { describe, expect, it } from 'vitest';
import { STRUCTURED_RESULT_COMMAND_TYPES, structuredAgentResult, withStructuredAgentResult } from './agentStructuredResult';

describe('structuredAgentResult', () => {
  it('prefers a result the agent sent explicitly over its output', () => {
    expect(structuredAgentResult({ result: { a: 1 }, stdout: '{"a":2}' })).toEqual({ a: 1 });
    // Falsy values are results too; only nil is absent.
    expect(structuredAgentResult({ result: false, stdout: '{"a":2}' })).toBe(false);
    expect(structuredAgentResult({ result: { a: 1 }, stdout: '{"a":2}', error: 'refused' })).toEqual({ a: 1 });
  });

  it('reads JSON output when there is no result', () => {
    expect(structuredAgentResult({ stdout: '{"snapshotId":"s1"}' })).toEqual({ snapshotId: 's1' });
    expect(structuredAgentResult({ result: null, stdout: '[1]', error: '' })).toEqual([1]);
  });

  it('decodes once, so double-encoded output is the string the WebSocket delivers', () => {
    expect(structuredAgentResult({ stdout: JSON.stringify('{"queued":true}') })).toBe('{"queued":true}');
  });

  it('has no result for an errored command, empty output, JSON null or anything that is not JSON', () => {
    expect(structuredAgentResult({ stdout: '{"a":1}', error: 'disk full' })).toBeUndefined();
    for (const stdout of [undefined, '', 'null', 'Backup finished', '{"a":']) {
      expect(structuredAgentResult({ stdout })).toBeUndefined();
    }
  });
});

describe('withStructuredAgentResult', () => {
  const data = { status: 'completed' as const, stdout: '{"a":1}' };

  it.each(['mssql_backup', 'hyperv_backup', 'network_discovery', 'network_discovery_guarded', 'snmp_poll'])(
    'fills in the result of %s', (type) => {
      expect(withStructuredAgentResult(type, data, data.stdout)).toEqual({ ...data, result: { a: 1 } });
    });

  it('reads the redacted output it is given, not the raw one', () => {
    expect(withStructuredAgentResult<{ status: string; stdout: string; result?: unknown }>('snmp_poll', data, '{"a":"[REDACTED]"}').result).toEqual({ a: '[REDACTED]' });
  });

  it.each([
    'script', 'script_cancel', 'caller_verify', 'oem_update_run', 'oem_update_release', 'oem_observe', 'wake_on_lan',
    'system_cleanup_run', 'file_delete', 'notify_user', 'retract_message', 'chat_open', 'chat_message',
    'execute_containment', 'release_containment', 'vault_configure', 'bare_metal_rebuild', 'collect_audit_policy',
    'apply_audit_policy_baseline', 'install_patches', 'verify_packages', 'repair_package',
  ])('hands %s exactly what it got before', (type) => {
    expect(STRUCTURED_RESULT_COMMAND_TYPES.has(type)).toBe(false);
    expect(withStructuredAgentResult(type, data, data.stdout)).toBe(data);
  });

  it('leaves the object alone when there is nothing to add', () => {
    const plain = { stdout: 'not json' };
    expect(withStructuredAgentResult('snmp_poll', plain, plain.stdout)).toBe(plain);
  });
});
