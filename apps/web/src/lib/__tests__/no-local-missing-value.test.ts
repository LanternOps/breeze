/**
 * Guard (rule 15): a local dash for a missing value, as a constant or a helper.
 * Inline `?? '—'` fallbacks are not covered.
 * Baseline: baselines/no-local-missing-value.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, stripComments, type GuardSpec } from './uiCoherenceGuard';

// `DASH`, `EM_DASH`, `dash`, `orDash`; not `dashboard`, `updateDashboard` or `strokeDash`.
const NAME = String.raw`(?:\w*DASH|dash|orDash)`;
const CONSTANT = new RegExp(String.raw`\b(?:const|let|var)\s+${NAME}\s*(?::[^=;]+)?=(?!=)`);
const HELPER = new RegExp(String.raw`\bfunction\s+${NAME}\s*[(<]`);

const spec: GuardSpec = {
  name: 'no-local-missing-value',
  rule: 'rule 15',
  problem: 'local dash for a missing value',
  useInstead: 'MissingValue from components/shared/states',
  offends: (src) => CONSTANT.test(src) || HELPER.test(src),
  exempt: (rel) => rel.startsWith('components/shared/'),
};

describe('no-local-missing-value', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it.each([
    ["const DASH = '—';"],
    ["export const EM_DASH: string = '—';"],
    ["const dash = <span className=\"text-muted-foreground\">-</span>;"],
    ['const dash = (hint?: string) => <span title={hint}>—</span>;'],
    ['export function dash(t: TFunction): ReactNode {'],
    ['const orDash = (value: number | null) => value ?? 0;'],
  ])('catches %s', (src) => {
    expect(spec.offends(src, 'components/x.tsx')).toBe(true);
  });

  it.each([
    ['<MissingValue reason="notReported" />'],
    ['const dashboard = useDashboardGroups();'],
    ['const updateDashboard = () => {}; function dashboardFor(id) {}'],
    ["// const DASH = '—';"],
    ["if (value === DASH) return dash(value);"],
  ])('passes %s', (src) => {
    expect(spec.offends(stripComments(src), 'components/x.tsx')).toBe(false);
  });

  it('exempts the shared parts and nothing beside them', () => {
    expect(spec.exempt?.('components/shared/states/MissingValue.tsx')).toBe(true);
    expect(spec.exempt?.('components/devices/list/deviceColumnCells.tsx')).toBe(false);
  });

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 15');
  });
});
