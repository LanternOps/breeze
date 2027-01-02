/**
 * Guard (rule 13): a record page that draws its own header, tabs and states.
 * Unlike the other guards it does not scan every file: `recordRoots.ts` names
 * the pages, and every `[param]` route has to be in it, as a record or not.
 * Baseline: baselines/record-pages-use-record-layout.txt (shrink-only). Helper: uiCoherenceGuard.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOT_RECORDS, RECORD_ROOTS } from '../../components/shared/record/recordRoots';
import { WEB_SRC, compareToBaseline, listSourceFiles, readBaseline, stripComments, type GuardSpec } from './uiCoherenceGuard';

const IMPORT = /\bimport\s+(?!type\b)([^'";]*?)\s+from\s*['"][^'"]*\/shared\/record(?:\/[^'"]*)?['"]/g;

/**
 * A record draws `RecordPage`. A variant keeps its own body, so the shell's header
 * is what it has to draw: `RecordHeader`, or `RecordPage` with a `body`.
 */
const usesLayout = (src: string, variant: boolean): boolean =>
  (variant ? ['RecordPage', 'RecordHeader'] : ['RecordPage']).some(
    (part) =>
      [...src.matchAll(IMPORT)].some(([, names]) => new RegExp(String.raw`\b${part}\b`).test(names!)) &&
      new RegExp(String.raw`<${part}\b`).test(src),
  );

const ROOTS = new Map(RECORD_ROOTS.map((r) => [r.root, r.variant !== undefined]));
const spec: GuardSpec = {
  name: 'record-pages-use-record-layout',
  rule: 'rule 13',
  problem: 'record page with a layout of its own',
  useInstead: 'RecordPage (a variant: at least RecordHeader) from components/shared/record',
  offends: (src, rel) => ROOTS.has(rel) && !usesLayout(src, ROOTS.get(rel)!),
};

const read = (rel: string): string => stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'));
const paramRoutes = listSourceFiles(['.astro'])
  .filter((rel) => rel.startsWith('pages/') && rel.includes('['))
  .map((rel) => rel.slice('pages/'.length, -'.astro'.length));

/** The `[param]` routes on neither side of the registry, and the entries with no route. */
function unregistered(routes: readonly string[], records: readonly string[], others: readonly string[]) {
  const known = new Set([...records, ...others]);
  return {
    missing: routes.filter((r) => !known.has(r)),
    gone: [...known].filter((r) => !routes.includes(r)),
    both: records.filter((r) => others.includes(r)),
  };
}

/** Whether `from` imports the module of `rel`, by its name. */
const imports = (from: string, rel: string): boolean =>
  new RegExp(String.raw`from\s*['"][^'"]*/${basename(rel, '.tsx')}['"]`).test(from);

describe('record-pages-use-record-layout', () => {
  it('every root draws the shell, a variant at least its header, or is in the baseline', () => {
    const baseline = readBaseline(spec.name);
    const offenders = [...ROOTS.keys()].filter((rel) => spec.offends(read(rel), rel)).sort();
    expect(compareToBaseline(spec, offenders, baseline).join('\n\n')).toBe('');
    expect(baseline).toEqual([...new Set(baseline)].sort());
  });

  it('every [param] route is a registered root or is listed as not a record', () => {
    expect(paramRoutes.length).toBeGreaterThan(0);
    expect(unregistered(paramRoutes, RECORD_ROOTS.map((r) => r.route), Object.keys(NOT_RECORDS))).toEqual({
      missing: [],
      gone: [],
      both: [],
    });
  });

  it.each(RECORD_ROOTS.map((r) => [r.route, r.root] as const))('%s mounts %s', (route, root) => {
    expect(existsSync(join(WEB_SRC, root))).toBe(true);
    const page = read(`pages/${route}.astro`);
    // Straight from the page, or through the component the page mounts.
    const mounted = [...page.matchAll(/from\s*['"]([^'"]*\/components\/[^'"]+)['"]/g)]
      .map(([, path]) => join(dirname(`pages/${route}`), `${path}.tsx`).split('\\').join('/'))
      .filter((rel) => existsSync(join(WEB_SRC, rel)));
    expect(imports(page, root) || mounted.some((rel) => imports(read(rel), root))).toBe(true);
  });

  it.each([
    [false, "import { RecordPage } from '@/components/shared/record';\n<RecordPage<Site> />"],
    [false, "import { useRecordSource, RecordPage, type RecordTab } from '../../shared/record';\n<RecordPage {...p} />"],
    [true, "import {\n  RecordHeader,\n} from '../shared/record/RecordHeader';\n<RecordHeader />"],
    // A variant with a body: the page draws the shell's header.
    [true, "import { RecordPage } from '../shared/record';\n<RecordPage body={b} />"],
  ])('sees the layout (variant: %s) in %s', (variant, src) => {
    expect(usesLayout(src, variant)).toBe(true);
  });

  it.each([
    ['only the facts list, for a record', false, "import { RecordFacts } from '../shared/record';\n<RecordFacts />"],
    ['only the facts list, for a variant', true, "import { RecordFacts } from '../shared/record';\n<RecordFacts />"],
    ['only the header, for a record that is no variant', false, "import { RecordHeader } from '../shared/record';\n<RecordHeader />"],
    ['an import that is not drawn', false, "import { RecordPage } from '../shared/record';\nexport const x = RecordPage;"],
  ])('is not satisfied by %s', (_name, variant, src) => {
    expect(usesLayout(src, variant)).toBe(false);
  });

  it.each([
    ["import type { RecordHeaderSpec } from '@/components/shared/record';"],
    ["import { type RecordTab } from '@/components/shared/record';"],
    ["import { RECORD_ROOTS } from '../shared/record/recordRoots';"],
    ["import { RecordPage } from './RecordPage';"],
    ["import { a } from 'x';\nconst RecordPage = 1; import { b } from '@/components/shared/record';"],
  ])('does not see it in %s', (src) => {
    expect(usesLayout(`${src}\n<RecordPage /><RecordHeader />`, true)).toBe(false);
  });

  it('reports a new route, a stale entry and a route on both sides (self-check)', () => {
    expect(unregistered(['a/[id]', 'new/[id]'], ['a/[id]', 'gone/[id]'], ['a/[id]'])).toEqual({
      missing: ['new/[id]'],
      gone: ['gone/[id]'],
      both: ['a/[id]'],
    });
  });
});
