import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: { select: vi.fn() } }));

import {
  type RemediationApprovalSubject,
  type RemediationScriptMaterial,
  remediationApprovalDigest,
  remediationApprovalError,
  remediationApprovalMatch,
  remediationParametersChanged,
} from './remediationApprovalBinding';

const DEVICE = '44444444-4444-4444-8444-444444444444';
const suggestion: RemediationApprovalSubject = {
  id: '22222222-2222-4222-8222-222222222222',
  targetType: 'script',
  scriptId: '55555555-5555-4555-8555-555555555555',
  builtinAction: null,
  parameters: { path: 'C:\\Temp', depth: 2 },
};
const script: RemediationScriptMaterial = {
  contentDigest: 'a'.repeat(64), language: 'powershell', runAs: 'system', timeoutSeconds: 300, parameterDefinitions: '[]', variables: [],
  parameterValues: { ok: true, values: [] },
};

describe('remediationApprovalDigest', () => {
  it('ignores parameter key order', () => {
    expect(remediationApprovalDigest({ ...suggestion, parameters: { depth: 2, path: 'C:\\Temp' } }, DEVICE, script))
      .toBe(remediationApprovalDigest(suggestion, DEVICE, script));
  });

  type Change = { suggestion?: RemediationApprovalSubject; device?: string; script?: RemediationScriptMaterial };
  it.each<[string, Change]>([
    ['a parameter', { suggestion: { ...suggestion, parameters: { path: 'D:\\' } } }],
    ['the device', { device: '66666666-6666-4666-8666-666666666666' }],
    ['the script body', { script: { ...script, contentDigest: 'b'.repeat(64) } }],
    ['the run-as account', { script: { ...script, runAs: 'user' } }],
    ['the timeout', { script: { ...script, timeoutSeconds: 3600 } }],
    ['the parameter definitions', { script: { ...script, parameterDefinitions: '[{"name":"path"}]' } }],
    ['the script', { suggestion: { ...suggestion, scriptId: '77777777-7777-4777-8777-777777777777' } }],
    ['the suggestion', { suggestion: { ...suggestion, id: '88888888-8888-4888-8888-888888888888' } }],
  ])('changes with %s', (_label, change) => {
    expect(remediationApprovalDigest(change.suggestion ?? suggestion, change.device ?? DEVICE, change.script ?? script))
      .not.toBe(remediationApprovalDigest(suggestion, DEVICE, script));
  });

  it('ignores script material for a built-in action', () => {
    const builtin = { ...suggestion, targetType: 'builtin_action', scriptId: null, builtinAction: 'reboot' };
    expect(remediationApprovalDigest(builtin, DEVICE, script)).toBe(remediationApprovalDigest(builtin, DEVICE, null));
  });
});

describe('remediationApprovalMatch', () => {
  const digest = remediationApprovalDigest(suggestion, DEVICE, script);
  const metadata = { remediationSuggestionId: suggestion.id, remediationApprovalDigest: digest };

  it('matches the digest recorded for the same suggestion', () => {
    expect(remediationApprovalMatch(metadata, suggestion.id, digest)).toBe('matches');
    expect(remediationApprovalError('matches')).toBeNull();
  });

  it.each([
    ['changed', metadata, 'f'.repeat(64)],
    ['other_suggestion', { ...metadata, remediationSuggestionId: 'other' }, digest],
    ['not_recorded', { remediationSuggestionId: suggestion.id }, digest],
    ['not_recorded', null, digest],
    ['not_recorded', [], digest],
  ])('reports %s', (expected, recorded, current) => {
    const match = remediationApprovalMatch(recorded, suggestion.id, current);
    expect(match).toBe(expected);
    expect(remediationApprovalError(match)).toMatch(/request approval again/);
  });
});

describe('remediationParametersChanged', () => {
  it('ignores key order and treats missing as empty', () => {
    expect(remediationParametersChanged({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
    expect(remediationParametersChanged(null, {})).toBe(false);
    expect(remediationParametersChanged({ a: 1 }, { a: 2 })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// What runs also depends on the tenant variables the script reads, and the
// risk tier decides which approval level is needed.
// ---------------------------------------------------------------------------

import type { ResolvedVariable, TenantVariableScope } from './tenantVariableResolution';
import {
  type RemediationParameterContext,
  type RemediationScriptRow,
  remediationApprovalDisplay,
  remediationApprovalRecord,
  remediationScriptMaterial,
} from './remediationApprovalBinding';

const ORG = '11111111-1111-4111-8111-111111111111';
const SECRET_VALUE = 'correct-horse-battery-staple';

/** What one device would hand the script: its row, its org and site names, and the suggestion's parameters. */
function on(overrides: Partial<RemediationParameterContext['device']> = {}, names: RemediationParameterContext['names'] = {}, callerParameters: Record<string, unknown> = {}): RemediationParameterContext {
  return {
    device: { id: DEVICE, orgId: ORG, hostname: 'FS-01', siteId: 'site-1', customFields: {}, ...overrides },
    names,
    callerParameters,
  };
}

function variable(overrides: Partial<ResolvedVariable> & { key: string }): ResolvedVariable {
  return { value: 'C:\\Temp', isSecret: false, variableId: 'var-1', version: 1, ownerScope: 'organization', ...overrides };
}

// Built by hand: the production accessors (resolveForOrg / unreadableForOrg) still run over it.
function scopeWith(present: ResolvedVariable[], unreadable: string[] = []): TenantVariableScope {
  return {
    orgIds: new Set([ORG]),
    byOrg: new Map([[ORG, new Map(present.map((v) => [v.key, v]))]]),
    unreadableKeysByOrg: new Map([[ORG, new Set(unreadable)]]),
  } as unknown as TenantVariableScope;
}

const scriptRow: RemediationScriptRow = {
  id: '55555555-5555-4555-8555-555555555555',
  orgId: ORG,
  name: 'Clear temp files',
  content: 'Remove-Item {{var.cleanup_path}}\\* -Recurse',
  language: 'powershell',
  runAs: 'system',
  timeoutSeconds: 300,
  parameters: [{ name: 'api_key', type: 'string', source: 'tenantSecret', variableKey: 'api_key', required: true }],
};

describe('remediationScriptMaterial', () => {
  const vars = [
    variable({ key: 'cleanup_path', variableId: 'var-path', version: 3 }),
    variable({ key: 'api_key', variableId: 'var-key', version: 7, isSecret: true, value: SECRET_VALUE }),
  ];

  it('pins each variable the script reads by identity and version', () => {
    const material = remediationScriptMaterial(scriptRow, scopeWith(vars), on());
    expect(material.variables).toEqual([
      expect.objectContaining({ key: 'api_key', state: 'present', variableId: 'var-key', version: 7, isSecret: true }),
      expect.objectContaining({ key: 'cleanup_path', state: 'present', variableId: 'var-path', version: 3, isSecret: false }),
    ]);
  });

  it('never carries a variable value', () => {
    const material = remediationScriptMaterial(scriptRow, scopeWith(vars), on());
    expect(JSON.stringify(material)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(material)).not.toContain('C:\\\\Temp');
  });

  type VarChange = [string, ResolvedVariable[], string[]?];
  it.each<VarChange>([
    ['a variable value changing (new version)', [vars[0]!, { ...vars[1]!, version: 8 }]],
    ['a secret rotating (new version)', [{ ...vars[0]!, version: 4 }, vars[1]!]],
    ['a variable being replaced by another row', [{ ...vars[0]!, variableId: 'var-other' }, vars[1]!]],
    ['a variable being deleted', [vars[1]!]],
    ['a variable becoming unreadable', [vars[1]!], ['cleanup_path']],
    ['a variable changing secret classification', [{ ...vars[0]!, isSecret: true }, vars[1]!]],
  ])('changes the digest on %s', (_label, changed, unreadable) => {
    const before = remediationApprovalDigest(suggestion, DEVICE, remediationScriptMaterial(scriptRow, scopeWith(vars), on()));
    const after = remediationApprovalDigest(suggestion, DEVICE, remediationScriptMaterial(scriptRow, scopeWith(changed, unreadable), on()));
    expect(after).not.toBe(before);
  });

  it('pins no variables for a script that reads none', () => {
    const plain: RemediationScriptRow = { ...scriptRow, content: 'Clear-RecycleBin -Force', parameters: [] };
    expect(remediationScriptMaterial(plain, scopeWith([]), on()).variables).toEqual([]);
  });
});

describe('remediationApprovalDigest and the risk tier', () => {
  it('changes when the risk tier changes (it decides the approval level)', () => {
    expect(remediationApprovalDigest({ ...suggestion, riskTier: 'critical' }, DEVICE, script))
      .not.toBe(remediationApprovalDigest({ ...suggestion, riskTier: 'high' }, DEVICE, script));
  });
});

describe('remediationApprovalRecord / remediationApprovalDisplay', () => {
  const vars = [
    variable({ key: 'cleanup_path', variableId: 'var-path', version: 3 }),
    variable({ key: 'api_key', variableId: 'var-key', version: 7, isSecret: true, value: SECRET_VALUE }),
  ];
  const material = remediationScriptMaterial(scriptRow, scopeWith(vars), on());
  const subject = { ...suggestion, riskTier: 'high' };

  it('records what the approver is shown, from the observation the digest was taken from', () => {
    const record = remediationApprovalRecord(subject, { deviceId: DEVICE, deviceHostname: 'FS-01' }, scriptRow, material);
    expect(record).toEqual({
      deviceId: DEVICE,
      deviceHostname: 'FS-01',
      targetType: 'script',
      scriptId: scriptRow.id,
      scriptName: 'Clear temp files',
      scriptLanguage: 'powershell',
      runAs: 'system',
      timeoutSeconds: 300,
      builtinAction: null,
      riskTier: 'high',
      parameters: { path: 'C:\\Temp', depth: 2 },
      variables: [
        { key: 'api_key', state: 'present', version: 7, isSecret: true },
        { key: 'cleanup_path', state: 'present', version: 3, isSecret: false },
      ],
      parameterValues: [{ name: 'api_key', source: 'tenantSecret', withheld: true, value: null }],
    });
    expect(JSON.stringify(record)).not.toContain(SECRET_VALUE);
  });

  it('records the built-in action for a built-in suggestion', () => {
    const builtin = { ...subject, targetType: 'builtin_action', scriptId: null, builtinAction: 'restart_service', parameters: { serviceName: 'Spooler' } };
    const record = remediationApprovalRecord(builtin, { deviceId: DEVICE, deviceHostname: null }, null, null);
    expect(record).toMatchObject({ targetType: 'builtin_action', builtinAction: 'restart_service', scriptName: null, runAs: null, variables: [], parameterValues: [] });
  });

  it('reads the record back from elevation metadata, and nothing from metadata without one', () => {
    const record = remediationApprovalRecord(subject, { deviceId: DEVICE, deviceHostname: 'FS-01' }, scriptRow, material);
    const metadata = { triggerSource: 'remediation_suggestion', remediationSuggestionId: subject.id, approvalRecord: record };
    expect(remediationApprovalDisplay(metadata)).toEqual(record);
    expect(remediationApprovalDisplay({ triggerSource: 'remediation_suggestion' })).toBeNull();
    expect(remediationApprovalDisplay({ triggerSource: 'uac_intercept', approvalRecord: record })).toBeNull();
    expect(remediationApprovalDisplay(null)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The values the script will receive, whatever their source
// ---------------------------------------------------------------------------

describe('the parameter values an approval covers', () => {
  const sourced: RemediationScriptRow = {
    ...scriptRow,
    content: 'Remove-Item $env:BREEZE_PARAM_TARGET -Recurse',
    parameters: [
      { name: 'target', type: 'string', source: 'deviceCustomField', fieldKey: 'cleanup_target', required: true },
      { name: 'host', type: 'string', source: 'builtin', builtinKey: 'device.hostname', required: true },
      { name: 'site', type: 'string', source: 'builtin', builtinKey: 'site.name', required: true },
      { name: 'depth', type: 'number', source: 'runtime', required: false },
      { name: 'api_key', type: 'string', source: 'tenantSecret', variableKey: 'api_key', required: true },
    ],
  };
  const vars = [variable({ key: 'api_key', variableId: 'var-key', version: 7, isSecret: true, value: SECRET_VALUE })];
  const device = on({ customFields: { cleanup_target: 'C:\\Temp' } }, { siteName: 'Head office' }, { depth: 2 });
  const material = () => remediationScriptMaterial(sourced, scopeWith(vars), device);
  const digestOf = (scope: TenantVariableScope, context: RemediationParameterContext) =>
    remediationApprovalDigest(suggestion, DEVICE, remediationScriptMaterial(sourced, scope, context));

  it('records the value of every parameter the script receives, with its source, and a keyed digest for a secret', () => {
    const values = material().parameterValues;
    expect(values).toEqual({
      ok: true,
      values: [
        { name: 'api_key', source: 'tenantSecret', withheld: true, digest: expect.stringMatching(/^fp1:/) },
        { name: 'depth', source: 'runtime', withheld: false, value: 2 },
        { name: 'host', source: 'builtin', withheld: false, value: 'FS-01' },
        { name: 'site', source: 'builtin', withheld: false, value: 'Head office' },
        { name: 'target', source: 'deviceCustomField', withheld: false, value: 'C:\\Temp' },
      ],
    });
    expect(JSON.stringify(values)).not.toContain(SECRET_VALUE);
  });

  it.each<[string, RemediationParameterContext]>([
    ['a device custom field', on({ customFields: { cleanup_target: 'C:\\Windows' } }, { siteName: 'Head office' }, { depth: 2 })],
    ['the device hostname', on({ customFields: { cleanup_target: 'C:\\Temp' }, hostname: 'DC-01' }, { siteName: 'Head office' }, { depth: 2 })],
    ['the site name', on({ customFields: { cleanup_target: 'C:\\Temp' } }, { siteName: 'Branch' }, { depth: 2 })],
  ])('changes the digest when %s changes', (_label, context) => {
    expect(digestOf(scopeWith(vars), context)).not.toBe(digestOf(scopeWith(vars), device));
  });

  it('changes the digest when a secret value changes even at the same version', () => {
    const rotatedInPlace = [{ ...vars[0]!, value: 'another-secret-value' }];
    expect(digestOf(scopeWith(rotatedInPlace), device)).not.toBe(digestOf(scopeWith(vars), device));
  });

  it('does not change with device fields the script does not read', () => {
    const other = on({ customFields: { cleanup_target: 'C:\\Temp', unrelated: 'x' }, siteId: 'site-1' }, { siteName: 'Head office' }, { depth: 2 });
    expect(digestOf(scopeWith(vars), other)).toBe(digestOf(scopeWith(vars), device));
  });

  it('withholds a value that comes from a tenant variable: only a keyed digest is bound, and the card shows no value', () => {
    const viaVariable: RemediationScriptRow = {
      ...scriptRow,
      content: 'Get-ChildItem $env:BREEZE_PARAM_ROOT',
      parameters: [{ name: 'root', type: 'string', source: 'tenantVariable', variableKey: 'share_root', required: true }],
    };
    const scope = (value: string) => scopeWith([variable({ key: 'share_root', variableId: 'var-root', version: 3, value })]);
    const m = remediationScriptMaterial(viaVariable, scope('D:\\Shares'), on());
    expect(m.parameterValues).toEqual({
      ok: true,
      values: [{ name: 'root', source: 'tenantVariable', withheld: true, digest: expect.stringMatching(/^fp1:/) }],
    });
    const record = remediationApprovalRecord(suggestion, { deviceId: DEVICE, deviceHostname: 'FS-01' }, viaVariable, m);
    expect(record.parameterValues).toEqual([{ name: 'root', source: 'tenantVariable', withheld: true, value: null }]);
    expect(JSON.stringify([m, record])).not.toContain('Shares');
    expect(remediationApprovalDigest(suggestion, DEVICE, remediationScriptMaterial(viaVariable, scope('E:\\Other'), on())))
      .not.toBe(remediationApprovalDigest(suggestion, DEVICE, m));
  });

  it('reports a parameter that cannot be resolved by key, never by value', () => {
    const values = remediationScriptMaterial(sourced, scopeWith(vars), on({}, { siteName: 'Head office' })).parameterValues;
    expect(values).toEqual({ ok: false, error: expect.stringContaining('"target"') });
  });

  it('shows the approver every value and a placeholder for a secret', () => {
    const m = material();
    const record = remediationApprovalRecord({ ...suggestion, riskTier: 'high' }, { deviceId: DEVICE, deviceHostname: 'FS-01' }, sourced, m);
    expect(record.parameterValues).toEqual([
      { name: 'api_key', source: 'tenantSecret', withheld: true, value: null },
      { name: 'depth', source: 'runtime', withheld: false, value: 2 },
      { name: 'host', source: 'builtin', withheld: false, value: 'FS-01' },
      { name: 'site', source: 'builtin', withheld: false, value: 'Head office' },
      { name: 'target', source: 'deviceCustomField', withheld: false, value: 'C:\\Temp' },
    ]);
    expect(JSON.stringify(record)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(record)).not.toContain('fp1:');
    const metadata = { triggerSource: 'remediation_suggestion', approvalRecord: record };
    expect(remediationApprovalDisplay(metadata)?.parameterValues).toEqual(record.parameterValues);
  });
});

// ---------------------------------------------------------------------------
// Whether a recorded request still matches what would run now (for the card)
// ---------------------------------------------------------------------------

import { db } from '../db';
import { remediationApprovalLiveMatch } from './remediationApprovalBinding';

describe('remediationApprovalLiveMatch', () => {
  const builtin = {
    id: suggestion.id, orgId: ORG, targetType: 'builtin_action', scriptId: null, builtinAction: 'restart_service',
    riskTier: 'high', parameters: { serviceName: 'Spooler' },
  };
  const metadataFor = (subject: typeof builtin) => ({
    triggerSource: 'remediation_suggestion',
    remediationSuggestionId: subject.id,
    remediationApprovalDigest: remediationApprovalDigest(subject, DEVICE, null),
    approvalRecord: remediationApprovalRecord(subject, { deviceId: DEVICE, deviceHostname: 'FS-01' }, null, null),
  });
  const suggestionRow = (row: Record<string, unknown> | undefined) => vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(row ? [row] : []) }) }),
  } as never);

  it('is true while the suggestion is as recorded', async () => {
    suggestionRow(builtin);
    expect(await remediationApprovalLiveMatch(metadataFor(builtin), ORG)).toBe(true);
  });

  it('is false once the suggestion changed, or is gone', async () => {
    suggestionRow({ ...builtin, parameters: { serviceName: 'W32Time' } });
    expect(await remediationApprovalLiveMatch(metadataFor(builtin), ORG)).toBe(false);
    suggestionRow(undefined);
    expect(await remediationApprovalLiveMatch(metadataFor(builtin), ORG)).toBe(false);
  });

  it('says nothing for an elevation that is not a recorded remediation request', async () => {
    expect(await remediationApprovalLiveMatch({ triggerSource: 'uac_intercept' }, ORG)).toBeNull();
    expect(await remediationApprovalLiveMatch(null, ORG)).toBeNull();
  });
});
