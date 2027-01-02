/**
 * Guard (rule 14): hand-written fixed inset-0 overlay.
 * Baseline: baselines/no-fixed-inset-overlay.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, stripComments, type GuardSpec } from './uiCoherenceGuard';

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

  it('stripComments keeps code after "/*" in a // comment and "//" in a string (helper self-check)', () => {
    const src = '// routes /alerts/:id/* here\nconst a = "x // y"; <div className="fixed inset-0" />\n/* fixed inset-0 */';
    const out = stripComments(src);
    expect(out).toContain('className="fixed inset-0"');
    expect(out).toContain('"x // y"');
    expect(out.match(/inset-0/g)).toHaveLength(1);
    expect(spec.offends(out, 'a.tsx')).toBe(true);
  });
});
