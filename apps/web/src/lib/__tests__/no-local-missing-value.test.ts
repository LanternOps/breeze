/**
 * Guard (rule 15): a local dash for a missing value, as a constant, a helper or
 * a small component, found by name or by what it holds: a dash and nothing else.
 * Inline `?? '—'` fallbacks, and a dash in one branch of a larger component, are
 * not covered.
 * Baseline: baselines/no-local-missing-value.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, stripComments, type GuardSpec } from './uiCoherenceGuard';

// `DASH`, `EM_DASH`, `dash`, `orDash`; not `dashboard`, `updateDashboard` or `strokeDash`.
const NAME = String.raw`(?:\w*DASH|dash|orDash)`;
const CONSTANT = new RegExp(String.raw`\b(?:const|let|var)\s+${NAME}\s*(?::[^=;]+)?=(?!=)`);
const HELPER = new RegExp(String.raw`\bfunction\s+${NAME}\s*[(<]`);

// What it holds: a dash alone, as a string or in one element.
const DASH = String.raw`(?:[\u2014\u2013-]|&[mn]dash;|\\u201[34])`;
const QUOTED = String.raw`(?:'${DASH}'|"${DASH}"|\`${DASH}\`)`;
const ELEMENT = String.raw`<(?:\w[^<>]*)?>\s*(?:${DASH}|\{\s*${QUOTED}\s*\})\s*</\w*>`;
const VALUE = String.raw`(?:${QUOTED}|${ELEMENT})`;
const ONLY_VALUE = String.raw`(?:${VALUE}|\(\s*${VALUE}\s*\))`;
// A body whose one `return` is the dash; hooks may come before it.
const BODY = String.raw`\{(?:(?!\breturn\b|\bif\b)[^]){0,300}?\breturn\s*${ONLY_VALUE}\s*;?\s*\}`;
const ARROW = String.raw`(?:\([^()]*\)|\w+)\s*(?::[^=;{]+)?=>\s*`;
const DASH_CONSTANT = new RegExp(
  String.raw`\b(?:const|let|var)\s+\w+\s*(?::[^=;]+)?=\s*(?:${ARROW}(?:${ONLY_VALUE}|${BODY})|${ONLY_VALUE})(?!\s*[+.?\[])`,
);
const DASH_COMPONENT = new RegExp(String.raw`\bfunction\s+\w+\s*\([^()]*\)\s*(?::[^{;]+)?${BODY}`);

const spec: GuardSpec = {
  name: 'no-local-missing-value',
  rule: 'rule 15',
  problem: 'local dash for a missing value',
  useInstead: 'MissingValue from components/shared/states',
  offends: (src) => [CONSTANT, HELPER, DASH_CONSTANT, DASH_COMPONENT].some((pattern) => pattern.test(src)),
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
    ["const na = '—';"],
    ["const emDash = '\\u2014';"],
    ["const NONE: string = '&mdash;';"],
    ["const FALLBACK_LABEL = '-';"],
    ["const unknown = <span aria-label={t('states.unknown')}>{'—'}</span>;"],
    ["function Dash() { return <span className=\"x\">—</span>; }"],
    ["export function UnknownValue() {\n  const { t } = useTranslation('common');\n  return <span aria-label={t('states.unknown')}>—</span>;\n}"],
    ["const Blank = () => (\n  <span>–</span>\n);"],
    ["const Blank = () => { return <>—</>; };"],
    ["function none() { return '—'; }"],
  ])('catches %s', (src) => {
    expect(spec.offends(src, 'components/x.tsx')).toBe(true);
  });

  it.each([
    ['<MissingValue reason="notReported" />'],
    ['const dashboard = useDashboardGroups();'],
    ['const updateDashboard = () => {}; function dashboardFor(id) {}'],
    ["// const DASH = '—';"],
    ["if (value === DASH) return dash(value);"],
    ["const label = value ?? '—';"],
    ["const title = '— ' + name;"],
    ["function Cell({ v }) { if (!v) return <span>—</span>; return <b>{v}</b>; }"],
    ["const range = <span>{from} — {to}</span>;"],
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
