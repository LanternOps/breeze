import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dlpConfigSchema,
  dlpCustomRuleSchema,
  isRetryablePatternCheckReason,
  onlyRetryablePatternCheckIssues,
  validateDlpPattern,
  validateRegexSafety,
} from './clientAiDlp';
import { scriptVerificationClaimSchema } from './scriptProposals';

/**
 * The pattern safety check executes the pattern against short probe strings.
 * That execution must stop at a hard deadline: a short pattern that passes
 * the structural checks can backtrack for hours on a 25-character probe, and
 * the check runs on threads that serve other requests (API schema parsing,
 * the verification worker). These tests hold the check to a fixed time bound
 * whether it refuses the pattern or not.
 */

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLIENT_AI_DLP = path.join(PACKAGE_ROOT, 'src/validators/clientAiDlp.ts');
const SCRIPT_PROPOSALS = path.join(PACKAGE_ROOT, 'src/validators/scriptProposals.ts');

/** Per-call bound, including the first call's helper start-up. */
const CALL_BOUND_MS = 1_000;
/**
 * Tighter bound for one in-process refusal (50 ms stop plus a helper
 * restart). Patterns in SECONDS_PATTERNS take longer than this on their own
 * on any host, so the test cannot pass without the stop.
 */
const REFUSAL_BOUND_MS = 300;
/** Bound for one schema parse holding many patterns that each need the stop. */
const PARSE_BOUND_MS = 1_500;

/** Let the current turn end, as it does between two requests. */
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Patterns that backtrack on the probes. The first two finish on their own
 * in seconds; the rest run for hours or longer on an unbounded engine. All of
 * them must be refused within the bound. Most pass the structural checks, so
 * only the deadline refuses them (`pattern_too_slow`); the two that repeat a
 * branch (`a` twice) are refused earlier by the structural check, which is
 * also fine — the requirement is the bound, not the reason.
 */
const SECONDS_PATTERNS = ['(a+|b)+d', '(a|[a])+$'];
const UNBOUNDED_PATTERNS = [
  '((a+|b)+|c)+d',
  '(a|[a]|\\x61)+$',
  '((a|[a])+|b)+$',
  '(((a+|b)+|c)+|e)+d',
  '(a|[a]|\\x61|[\\x61])+$',
  '(a|[a]|\\x61|\\w|[^!]|\\p{L}|[\\x61]|[^\\W]|[a-z])+$',
  '(a|[a]|\\x61|a)+$',
  '(a|[a]|\\x61|a|\\w|[^!]|\\p{L}|[\\x61]|[^\\W]|[a-z])+$',
];
const STRUCTURALLY_REFUSED = new Set(['(a|[a]|\\x61|a)+$', '(a|[a]|\\x61|a|\\w|[^!]|\\p{L}|[\\x61]|[^\\W]|[a-z])+$']);

/**
 * Runs `body` in a separate Node process that is killed at `boundMs`, so a
 * call that never returns fails this test instead of hanging the suite.
 */
function runIsolated(body: string, boundMs: number) {
  const script = `
    const dlp = await import(${JSON.stringify(CLIENT_AI_DLP)});
    const proposals = await import(${JSON.stringify(SCRIPT_PROPOSALS)});
    const out = [];
    ${body}
    process.stdout.write(JSON.stringify(out));
  `;
  const started = Date.now();
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: PACKAGE_ROOT,
    timeout: boundMs,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
  });
  return { elapsedMs: Date.now() - started, signal: res.signal, status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('validateRegexSafety — probes stop at a hard deadline', () => {
  it.each(SECONDS_PATTERNS)('refuses %s within the bound', async (pattern) => {
    validateRegexSafety('warm-up-[0-9]+'); // helper start-up is not what this measures
    await nextTurn();
    const started = Date.now();
    const verdict = validateRegexSafety(pattern);
    const elapsed = Date.now() - started;
    expect(verdict).toEqual({ ok: false, reason: 'pattern_too_slow' });
    expect(elapsed).toBeLessThan(REFUSAL_BOUND_MS);
  });

  it('refuses every long-running pattern, each within the bound, through every schema that uses the check', () => {
    const res = runIsolated(
      `
      for (const pattern of ${JSON.stringify(UNBOUNDED_PATTERNS)}) {
        // One pattern per turn, like one request at a time.
        await new Promise((resolve) => setImmediate(resolve));
        let t = Date.now();
        const verdict = dlp.validateRegexSafety(pattern);
        const gateMs = Date.now() - t;
        t = Date.now();
        const claim = proposals.scriptVerificationClaimSchema.safeParse({ kind: 'output_matches', regex: pattern });
        const claimMs = Date.now() - t;
        t = Date.now();
        const rule = dlp.validateDlpPattern(pattern);
        const ruleMs = Date.now() - t;
        out.push({ pattern, verdict, gateMs, claimOk: claim.success, claimMs, rule, ruleMs });
      }
      `,
      20_000,
    );
    expect(res.signal, `isolated run did not finish: ${res.stderr}`).toBeNull();
    expect(res.status, res.stderr).toBe(0);
    const rows = JSON.parse(res.stdout) as Array<{
      pattern: string; verdict: unknown; gateMs: number; claimOk: boolean; claimMs: number; rule: unknown; ruleMs: number;
    }>;
    expect(rows.map((r) => r.pattern)).toEqual(UNBOUNDED_PATTERNS);
    for (const row of rows) {
      const reason = STRUCTURALLY_REFUSED.has(row.pattern) ? 'ambiguous_alternation' : 'pattern_too_slow';
      expect(row.verdict, row.pattern).toEqual({ ok: false, reason });
      expect(row.rule, row.pattern).toEqual({ ok: false, reason });
      expect(row.claimOk, row.pattern).toBe(false);
      expect(row.gateMs, row.pattern).toBeLessThan(CALL_BOUND_MS);
      expect(row.claimMs, row.pattern).toBeLessThan(CALL_BOUND_MS);
      expect(row.ruleMs, row.pattern).toBeLessThan(CALL_BOUND_MS);
    }
  });

  it('stops the probe work when it refuses, instead of leaving it running', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect(validateRegexSafety(`(((a+|b)+|c)+|e${i})+d`)).toEqual({ ok: false, reason: 'pattern_too_slow' });
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    // process.cpuUsage covers every thread of the process: a probe left
    // running after its refusal would show up here as a full core.
    const before = process.cpuUsage();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const used = process.cpuUsage(before);
    expect((used.user + used.system) / 1000).toBeLessThan(500);
  });

  it('still accepts ordinary patterns after a refusal', () => {
    expect(validateRegexSafety('(a|[a])+$')).toEqual({ ok: false, reason: 'pattern_too_slow' });
    const started = Date.now();
    expect(validateRegexSafety('Status\\s*:\\s*\\w+')).toEqual({ ok: true });
    expect(validateDlpPattern('EMP-\\d{6}')).toEqual({ ok: true });
    expect(
      scriptVerificationClaimSchema.safeParse({ kind: 'output_matches', regex: 'FreeGB' }).success,
    ).toBe(true);
    expect(
      dlpCustomRuleSchema.safeParse({
        id: '0b8f8f54-1111-4222-8333-444455556666',
        name: 'Employee id',
        pattern: 'EMP-\\d{6}',
        action: 'redact',
      }).success,
    ).toBe(true);
    expect(Date.now() - started).toBeLessThan(CALL_BOUND_MS);
  });

  it('keeps the structural refusals and the compile check', () => {
    expect(validateRegexSafety('(a+)+$')).toEqual({ ok: false, reason: 'nested_quantifier' });
    expect(validateRegexSafety('(abc)\\1')).toEqual({ ok: false, reason: 'backreference_not_allowed' });
    expect(validateRegexSafety('[unclosed')).toEqual({ ok: false, reason: 'invalid_regex' });
  });
});

describe('pattern checks in one parse share a time budget', () => {
  const slowRules = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `0b8f8f54-1111-4222-8333-${String(i).padStart(12, '0')}`,
      name: `slow ${i}`,
      // Distinct patterns (so no cached verdict applies), each passing the
      // structural checks and needing the stop.
      pattern: `(?<g${i}>a|[a])+$`,
      action: 'redact' as const,
    }));

  it('refuses a config of 50 slow patterns within the bound', async () => {
    await nextTurn();
    const started = Date.now();
    const parsed = dlpConfigSchema.safeParse({ customRules: slowRules(50) });
    const elapsed = Date.now() - started;
    expect(parsed.success).toBe(false);
    expect(elapsed).toBeLessThan(PARSE_BOUND_MS);
  });

  it('gives the next turn a fresh budget', async () => {
    await nextTurn();
    dlpConfigSchema.safeParse({ customRules: slowRules(50) });
    await nextTurn();
    expect(validateRegexSafety('(?<fresh>a|[a])+$')).toEqual({ ok: false, reason: 'pattern_too_slow' });
  });

  it('accepts a config of 50 ordinary patterns in one parse', async () => {
    await nextTurn();
    const rules = Array.from({ length: 50 }, (_, i) => ({
      id: `0b8f8f54-2222-4222-8333-${String(i).padStart(12, '0')}`,
      name: `ref ${i}`,
      pattern: `REF${i}-[0-9]{4}`,
      action: 'redact' as const,
    }));
    expect(dlpConfigSchema.safeParse({ customRules: rules }).success).toBe(true);
  });
});

describe('a refusal because the turn budget is spent can be told apart and retried', () => {
  const exhaustTurn = () =>
    dlpConfigSchema.safeParse({
      customRules: Array.from({ length: 50 }, (_, i) => ({
        id: `0b8f8f54-3333-4222-8333-${String(i).padStart(12, '0')}`,
        name: `slow ${i}`,
        pattern: `(?<s${i}>a|[a])+$`,
        action: 'redact' as const,
      })),
    });
  const rule = (pattern: string) => ({
    id: '0b8f8f54-4444-4222-8333-000000000001',
    name: 'later request',
    pattern,
    action: 'redact' as const,
  });

  it('classifies only the spent-budget reason as retryable', () => {
    expect(isRetryablePatternCheckReason('pattern_check_budget_exceeded')).toBe(true);
    for (const reason of ['pattern_too_slow', 'nested_quantifier', 'invalid_regex', 'pattern_check_unavailable']) {
      expect(isRetryablePatternCheckReason(reason)).toBe(false);
    }
  });

  it('marks a config refused only for the spent budget as retryable, and the next turn accepts it', async () => {
    await nextTurn();
    exhaustTurn();
    const parsed = dlpConfigSchema.safeParse({ customRules: [rule('LATER-[0-9]{4}')] });
    expect(parsed.success).toBe(false);
    expect(onlyRetryablePatternCheckIssues(parsed.error!.issues)).toBe(true);
    await nextTurn();
    expect(dlpConfigSchema.safeParse({ customRules: [rule('LATER-[0-9]{4}')] }).success).toBe(true);
  });

  it('does not mark a config retryable when it also holds a pattern that is refused outright', async () => {
    await nextTurn();
    exhaustTurn();
    const parsed = dlpConfigSchema.safeParse({
      customRules: [rule('LATER2-[0-9]{4}'), { ...rule('(a+)+$'), id: '0b8f8f54-4444-4222-8333-000000000002' }],
    });
    expect(parsed.success).toBe(false);
    expect(onlyRetryablePatternCheckIssues(parsed.error!.issues)).toBe(false);
    await nextTurn();
  });

  it('does not mark an ordinary validation failure retryable', () => {
    const parsed = dlpConfigSchema.safeParse({ customRules: [rule('(a+)+$')] });
    expect(parsed.success).toBe(false);
    expect(onlyRetryablePatternCheckIssues(parsed.error!.issues)).toBe(false);
    expect(onlyRetryablePatternCheckIssues([])).toBe(false);
  });

  it('marks an output_matches claim refused only for the spent budget as retryable', async () => {
    await nextTurn();
    exhaustTurn();
    const parsed = scriptVerificationClaimSchema.safeParse({ kind: 'output_matches', regex: 'CLAIM-[0-9]{3}' });
    expect(parsed.success).toBe(false);
    expect(onlyRetryablePatternCheckIssues(parsed.error!.issues)).toBe(true);
    await nextTurn();
    expect(scriptVerificationClaimSchema.safeParse({ kind: 'output_matches', regex: 'CLAIM-[0-9]{3}' }).success).toBe(true);
  });
});
