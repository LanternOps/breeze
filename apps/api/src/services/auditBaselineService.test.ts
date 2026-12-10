import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { compareAuditPolicySettings, getTemplateSettings } from './auditBaselineService';

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AUDIT_BASELINE_SERVICE = path.join(API_ROOT, 'src/services/auditBaselineService.ts');

describe('auditBaselineService.compareAuditPolicySettings', () => {
  it('returns compliant when all expected settings match', () => {
    const result = compareAuditPolicySettings(
      {
        'auditpol:logon': 'success_and_failure',
        'auditpol:account lockout': 'success_and_failure',
      },
      {
        'auditpol:logon': 'success_and_failure',
        'auditpol:account lockout': 'success_and_failure',
      }
    );

    expect(result.compliant).toBe(true);
    expect(result.score).toBe(100);
    expect(result.deviations).toHaveLength(0);
  });

  it('marks missing settings as deviations', () => {
    const result = compareAuditPolicySettings(
      {
        'auditpol:logon': 'success_and_failure',
      },
      {
        'auditpol:logon': 'success_and_failure',
        'auditpol:system integrity': 'success',
      }
    );

    expect(result.compliant).toBe(false);
    expect(result.deviations).toEqual([
      expect.objectContaining({
        setting: 'auditpol:system integrity',
        reason: 'missing',
      }),
    ]);
    expect(result.score).toBe(50);
  });

  it('supports rule-based comparisons', () => {
    const result = compareAuditPolicySettings(
      {
        'audit_control.flags': 'lo,aa,ad',
        'audit_control.filesz': '12',
        'auditd.max_log_file_action': 'keep_logs',
      },
      {
        'audit_control.flags': { op: 'includes', value: 'aa' },
        'audit_control.filesz': { op: 'gte', value: 10 },
        'auditd.max_log_file_action': { op: 'in', values: ['keep_logs', 'rotate'] },
      }
    );

    expect(result.compliant).toBe(true);
    expect(result.score).toBe(100);
  });
});

describe('auditBaselineService.compareAuditPolicySettings — regex rules are time-bounded', () => {
  // A baseline's `regex` value is written by the tenant and the subject is a
  // device-reported setting. The match runs on threads that serve other
  // organisations (the drift evaluator, the command-result route), so it must
  // stop at a deadline. A rule that cannot finish in time is reported as not
  // evaluated: it is neither a match nor a drift.
  const CALL_BOUND_MS = 1_000;

  it('reports a long-running regex rule as not evaluated and returns within the bound', () => {
    const started = Date.now();
    const result = compareAuditPolicySettings(
      { 'auditpol:logon': `${'a'.repeat(24)}!` },
      { 'auditpol:logon': { op: 'regex', value: '(a|[a])+$' } }
    );
    expect(Date.now() - started).toBeLessThan(CALL_BOUND_MS);
    expect(result.compliant).toBe(true);
    expect(result.notEvaluated).toBe(1);
    expect(result.deviations).toEqual([
      expect.objectContaining({ setting: 'auditpol:logon', reason: 'not_evaluated' }),
    ]);
  });

  it('returns within the bound for a rule that would run for hours', () => {
    // Isolated process killed at a fixed bound, so a call that never returns
    // fails here instead of hanging the suite.
    const script = `
      const { compareAuditPolicySettings } = await import(${JSON.stringify(AUDIT_BASELINE_SERVICE)});
      const t = Date.now();
      const result = compareAuditPolicySettings(
        { 'auditpol:logon': ${JSON.stringify(`${'a'.repeat(24)}!`)} },
        { 'auditpol:logon': { op: 'regex', value: ${JSON.stringify('(a|[a]|\\x61)+$')} } }
      );
      process.stdout.write('\\n' + JSON.stringify({ ms: Date.now() - t, notEvaluated: result.notEvaluated }) + '\\n');
      process.exit(0);
    `;
    const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: API_ROOT,
      timeout: 30_000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    });
    expect(res.signal, `isolated run did not finish: ${res.stderr}`).toBeNull();
    expect(res.status, res.stderr).toBe(0);
    const last = res.stdout.trim().split('\n').pop() ?? '';
    const parsed = JSON.parse(last) as { ms: number; notEvaluated: number };
    expect(parsed.notEvaluated).toBe(1);
    expect(parsed.ms).toBeLessThan(CALL_BOUND_MS);
  }, 40_000);

  it('bounds the whole comparison, not just each rule, when a baseline holds many slow regex rules', () => {
    const actual: Record<string, string> = {};
    const expected: Record<string, unknown> = {};
    for (let i = 0; i < 20; i += 1) {
      actual[`auditpol:setting ${i}`] = `${'a'.repeat(24)}!`;
      expected[`auditpol:setting ${i}`] = { op: 'regex', value: `(a|[a])+$|z${i}` };
    }
    // Ordinary rules after the slow ones are still evaluated normally, and a
    // real drift is still reported as one.
    actual['auditpol:logon'] = 'success';
    expected['auditpol:logon'] = 'success';
    actual['auditpol:account lockout'] = 'no_auditing';
    expected['auditpol:account lockout'] = 'success_and_failure';

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const started = Date.now();
      const result = compareAuditPolicySettings(actual, expected);
      expect(Date.now() - started).toBeLessThan(CALL_BOUND_MS);
      expect(result.deviations).toHaveLength(21);
      expect(result.notEvaluated).toBe(20);
      expect(result.compliant).toBe(false);
      expect(result.deviations.filter((d) => d.reason === 'not_evaluated')).toHaveLength(20);
      expect(result.deviations.filter((d) => d.reason === 'mismatch').map((d) => d.setting))
        .toEqual(['auditpol:account lockout']);
      expect(result.deviations.some((d) => d.setting === 'auditpol:logon')).toBe(false);
      // Score counts only the rules that ran: 1 of 2 matched.
      expect(result.score).toBe(50);
      // One log line for the whole comparison, not one per rule.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps case-insensitive regex matching and invalid-pattern handling', () => {
    expect(
      compareAuditPolicySettings(
        { 'auditpol:logon': 'Success_And_Failure' },
        { 'auditpol:logon': { op: 'regex', value: '^success_and_(failure|none)$' } }
      ).compliant
    ).toBe(true);
    expect(
      compareAuditPolicySettings(
        { 'auditpol:logon': 'no_auditing' },
        { 'auditpol:logon': { op: 'regex', value: '^success' } }
      ).compliant
    ).toBe(false);
    expect(
      compareAuditPolicySettings(
        { 'auditpol:logon': 'success' },
        { 'auditpol:logon': { op: 'regex', value: '[unclosed' } }
      ).compliant
    ).toBe(false);
  });
});

describe('auditBaselineService.getTemplateSettings', () => {
  it('returns CIS template settings for known OS/profile pairs', () => {
    const settings = getTemplateSettings('windows', 'cis_l1');

    expect(settings).toHaveProperty('auditpol:logon');
    expect(settings).toHaveProperty('auditpol:security state change');
  });
});
