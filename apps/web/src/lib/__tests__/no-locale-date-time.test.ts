/**
 * Guard (rule 4): toLocaleDateString/toLocaleTimeString call.
 * Baseline: baselines/no-locale-date-time.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, type GuardSpec } from './uiCoherenceGuard';

const spec: GuardSpec = {
  name: 'no-locale-date-time',
  rule: 'rule 4',
  problem: 'toLocaleDateString/toLocaleTimeString call',
  useInstead: 'lib/dateTimeFormat.ts or lib/i18n/format.ts',
  offends: (src) => /\.\s*toLocale(?:Date|Time)String\b/.test(src),
};

describe('no-locale-date-time', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 4');
  });
});
