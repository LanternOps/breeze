/**
 * Guard (rule 5, "Act on the set you see"): hand-written row selection.
 * A file that draws its own row checkboxes over a Set of selected ids must use the
 * shared list's selection (ObjectList / useListSelection in components/shared/list/).
 * Baseline: baselines/no-new-handwritten-selection.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, stripComments, type GuardSpec } from './uiCoherenceGuard';

// 1. a checkbox input: type="checkbox", type='checkbox', type={"checkbox"}, type={'checkbox'}
const CHECKBOX = /\btype\s*=\s*(?:\{\s*)?["']checkbox["']/;
// 2. a Set of selected ids held as React state: `const [selected*, set*] = useState(... new Set ...)`
//    (also `useState<Set<string>>(...)` / `useState<ReadonlySet<string>>(() => new Set())`). Arrays of
//    selected ids are deliberately not matched: the Set is the shared pattern in every list we migrate.
const SELECTED_SET = /\[\s*\w*[sS]elected\w*\s*,\s*set\w+\s*\]\s*=\s*useState\b[^;]{0,160}?\bnew\s+Set\b/;

const spec: GuardSpec = {
  name: 'no-new-handwritten-selection',
  rule: 'rule 5',
  problem: 'hand-written row selection (row checkboxes over a Set of selected ids)',
  useInstead: 'ObjectList / useListSelection from components/shared/list',
  offends: (src) => CHECKBOX.test(src) && SELECTED_SET.test(src),
  exempt: (rel) => rel.startsWith('components/shared/list/'),
};

const offends = (src: string, rel: string) => !spec.exempt?.(rel) && spec.offends(stripComments(src), rel);

const LIST_FIXTURE = `
export function FooList() {
  const [selectedIds, setSelectedIds] = useState(new Set<string>());
  return <table><tbody>{rows.map((r) => (
    <tr key={r.id}><td><input type="checkbox" checked={selectedIds.has(r.id)} onChange={() => toggle(r.id)} /></td></tr>
  ))}</tbody></table>;
}`;

const SETTINGS_FIXTURE = `
export function Prefs() {
  const [enabled, setEnabled] = useState(false);
  return <label><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /></label>;
}`;

describe('no-new-handwritten-selection', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it('reports a fixture list that ticks rows into a Set of selected ids', () => {
    expect(offends(LIST_FIXTURE, 'components/foo/FooList.tsx')).toBe(true);
    expect(offends(LIST_FIXTURE.replace('type="checkbox"', "type={'checkbox'}"), 'components/foo/FooList.tsx')).toBe(true);
  });

  it('ignores a plain settings checkbox and a commented-out list', () => {
    expect(offends(SETTINGS_FIXTURE, 'components/foo/Prefs.tsx')).toBe(false);
    expect(offends(`// ${LIST_FIXTURE.replace(/\n/g, '\n// ')}`, 'components/foo/Old.tsx')).toBe(false);
  });

  it('exempts the shared list parts themselves', () => {
    expect(offends(LIST_FIXTURE, 'components/shared/list/ObjectList.tsx')).toBe(false);
  });

  it('fails on a stale baseline entry', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 5');
  });
});
