/**
 * Guard (rule 13): hand-written role="tablist".
 * Baseline: baselines/no-handwritten-tablist.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, type GuardSpec } from './uiCoherenceGuard';

const spec: GuardSpec = {
  name: 'no-handwritten-tablist',
  rule: 'rule 13',
  problem: 'hand-written role="tablist"',
  useInstead: 'OverflowTabs from components/shared',
  offends: (src) => /\brole\s*=\s*(?:\{\s*)?["']tablist["']/.test(src),
  exempt: (rel) => rel === 'components/shared/OverflowTabs.tsx',
};

describe('no-handwritten-tablist', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 13');
  });
});
