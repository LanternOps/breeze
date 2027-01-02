import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { summarizeToolInputForAudit } from './aiToolAuditInput';
import { hmacFingerprint } from './secretCrypto';

const MD5 = 'f'.repeat(32);

describe('summarizeToolInputForAudit (#6268)', () => {
  it('replaces ioc_hunt iocs with { count, kinds } and keeps the rest', () => {
    const input = {
      action: 'import_iocs', ruleSetId: 'set-1', label: 'Advisory 7',
      iocs: [{ kind: 'md5', value: MD5 }, { kind: 'domain', value: 'bad.example' }, { kind: 'md5', value: 'e'.repeat(32) }],
    };
    const out = summarizeToolInputForAudit('ioc_hunt', input);
    expect(out).toEqual({ action: 'import_iocs', ruleSetId: 'set-1', label: 'Advisory 7', iocs: { count: 3, kinds: ['domain', 'md5'] } });
    expect(JSON.stringify(out)).not.toContain(MD5);
    expect(JSON.stringify(out)).not.toContain('bad.example');
    // The caller's object is not mutated (the same input is executed / persisted elsewhere).
    expect(Array.isArray(input.iocs)).toBe(true);
  });

  it('tolerates a non-array or malformed iocs value without echoing it', () => {
    expect(summarizeToolInputForAudit('ioc_hunt', { action: 'import_iocs', iocs: 'md5:' + MD5 })).toEqual({ action: 'import_iocs', iocs: { count: 0, kinds: [] } });
    expect(summarizeToolInputForAudit('ioc_hunt', { action: 'import_iocs', iocs: [null, 5, { value: MD5 }] }))
      .toEqual({ action: 'import_iocs', iocs: { count: 3, kinds: [] } });
    expect(summarizeToolInputForAudit('ioc_hunt', { action: 'sweep_status', sweepId: 's-1' })).toEqual({ action: 'sweep_status', sweepId: 's-1' });
  });

  it('replaces the note of a fleet finding with whether one was given', () => {
    const input = { action: 'dismiss', findingId: 'f-1', notes: 'on HIDDEN-HOST only' };
    expect(summarizeToolInputForAudit('manage_fleet_findings', input))
      .toEqual({ action: 'dismiss', findingId: 'f-1', noteProvided: true });
    expect(summarizeToolInputForAudit('manage_fleet_findings', { action: 'reopen', findingId: 'f-1' }))
      .toEqual({ action: 'reopen', findingId: 'f-1', noteProvided: false });
    expect(input.notes).toBe('on HIDDEN-HOST only');
  });

  it('is the identity for every other tool', () => {
    const input = { action: 'scan', deviceId: 'd-1', iocs: [{ kind: 'md5', value: MD5 }] };
    expect(summarizeToolInputForAudit('security_scan', input)).toBe(input);
  });
});

describe('manage_policy_feature_link input in the generic tool audit row', () => {
  const input = () => ({
    action: 'update',
    configPolicyId: 'p-1',
    featureLinkId: 'l-1',
    inlineSettings: {
      enabled: true,
      items: [{ actions: [{ type: 'execute_command', command: 'net user svc value /add', parameters: { region: 'eu-x' }, headers: { 'X-Probe': 'probe-v' } }] }],
      smtpPassword: 'stored-value',
    },
  });

  it('records command text, parameters and headers only as a keyed digest and masks credential-like names', () => {
    const original = input();
    const out = summarizeToolInputForAudit('manage_policy_feature_link', original);
    const text = JSON.stringify(out);
    for (const raw of ['net user svc value /add', 'eu-x', 'X-Probe', 'probe-v', 'stored-value']) expect(text).not.toContain(raw);
    const action = (out as any).inlineSettings.items[0].actions[0];
    expect(action.type).toBe('execute_command');
    expect(action.command).toEqual({ redacted: true, fingerprint: expect.stringMatching(/^fp1:/) });
    expect((out as any).inlineSettings.smtpPassword).toBe('[REDACTED]');
    expect(out).toMatchObject({ action: 'update', configPolicyId: 'p-1', featureLinkId: 'l-1' });
    // The caller's object is not mutated (the same input is executed elsewhere).
    expect(original.inlineSettings.items[0]!.actions[0]!.command).toBe('net user svc value /add');
  });

  it('an input with no settings passes through unchanged', () => {
    expect(summarizeToolInputForAudit('manage_policy_feature_link', { action: 'list', configPolicyId: 'p-1' }))
      .toEqual({ action: 'list', configPolicyId: 'p-1' });
  });

  it('the digest is keyed: not a plain hash of the value', () => {
    const out = summarizeToolInputForAudit('manage_policy_feature_link', input()) as any;
    const fingerprint = out.inlineSettings.items[0].actions[0].command.fingerprint as string;
    expect(fingerprint).not.toContain(createHash('sha256').update(JSON.stringify('net user svc value /add')).digest('hex'));
    expect(fingerprint).not.toBe(hmacFingerprint(JSON.stringify('net user svc value /add')));
  });

  it('apply_script_code: the script text becomes its length and hash; the other fields stay', () => {
    const input = { code: 'Get-Process; $adminPassword = "marker"', language: 'powershell' };
    const out = summarizeToolInputForAudit('apply_script_code', input);
    expect(out).toEqual({ language: 'powershell', code: { length: input.code.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(JSON.stringify(out)).not.toContain('marker');
    expect(input.code).toContain('marker');
  });
});
