/**
 * Guard (rule 6): a page's own search box over a list.
 * Baseline: baselines/no-handwritten-list-search.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { describe, expect, it } from 'vitest';
import { checkGuard, compareToBaseline, type GuardSpec } from './uiCoherenceGuard';

const LIST = /<(?:ObjectList|HistoryTable|ResponsiveTable|table)\b/;

/** The text of each `<input …>` tag, up to its `>` outside braces and quotes. */
function inputTags(src: string): string[] {
  return [...src.matchAll(/<input\b/g)].map(({ index }) => {
    let depth = 0;
    let quote = '';
    let i = index;
    for (; i < src.length; i++) {
      const c = src[i]!;
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) break;
    }
    return src.slice(index, i);
  });
}

const isSearchBox = (tag: string): boolean =>
  /\btype\s*=\s*(?:\{\s*)?["']search["']/.test(tag) || /\bplaceholder\s*=\s*(?:"[^"]*search|\{[^}]*search)/i.test(tag);

const spec: GuardSpec = {
  name: 'no-handwritten-list-search',
  rule: 'rule 6',
  problem: 'hand-written search box beside a list',
  useInstead: '`search` of FilterBar from components/shared/filter',
  offends: (src, rel) => rel.endsWith('.tsx') && LIST.test(src) && inputTags(src).some(isSearchBox),
  exempt: (rel) => rel.startsWith('components/shared/'),
};

describe('no-handwritten-list-search', () => {
  it('has no new offending file and no stale baseline entry', () => {
    expect(checkGuard(spec).join('\n\n')).toBe('');
  }, 30_000);

  it.each([
    ['type="search"', '<ObjectList /><input type="search" />', true],
    ['a search placeholder', `<table><input value={q} onChange={(e) => set(e.target.value)} placeholder={t('x.searchDevices')} />`, true],
    ['a plain placeholder', '<ResponsiveTable /><input placeholder="Search by name" />', true],
    ['another field', `<table><input value={search} placeholder={t('x.name')} />`, false],
    ['a search box without a list', '<input type="search" />', false],
  ])('knows %s', (_name, src, offends) => {
    expect(spec.offends(src, 'components/x/X.tsx')).toBe(offends);
  });

  it('reports a new file and a stale entry (helper self-check)', () => {
    const out = compareToBaseline(spec, ['a.tsx', 'new.tsx'], ['a.tsx', 'gone.tsx']).join('\n');
    expect(out).toContain('new.tsx');
    expect(out).toContain('gone.tsx');
    expect(out).toContain('rule 6');
  });
});
