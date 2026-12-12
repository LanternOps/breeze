/**
 * Guard (rule 14): hand-written fixed inset-0 overlay.
 * Baseline: baselines/no-fixed-inset-overlay.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, type GuardSpec } from './uiCoherenceGuard';

const spec: GuardSpec = {
  name: 'no-fixed-inset-overlay',
  rule: 'rule 14',
  problem: 'hand-written fixed inset-0 overlay',
  useInstead: 'Dialog or Drawer from components/shared',
  offends: (src) => /\bfixed\b[^"'`\n]*\binset-0\b|\binset-0\b[^"'`\n]*\bfixed\b/.test(src),
  exempt: (rel) => rel.startsWith('components/shared/'),
};

describe('no-fixed-inset-overlay', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 14');
  });
});
