import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// A page that only moves on to the new address builds it with these modules,
// and such a page must start no token refresh: a navigation that cuts one off
// can sign the person out (`AutomationsRedirect.imports.test.ts` has the why).
// So nothing they load may reach the auth store or what is built on it.
const SRC = resolve(__dirname, '../../..');
const LINK_MODULES = ['oldThreatLinks', 'findingLinks', 'findingFilters'];
const FORBIDDEN = [/^stores\/auth(\/index)?$/, /^stores\/featuresStore(\/index)?$/];
const ASSET = /\.(css|scss|svg|png|jpe?g|gif|webp|ico|woff2?|json)(\?.*)?$/;
const SPECIFIER = /(?:import|export)\s([^'"`;]*?)from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\w])\/\/.*$/gm, '$1');

function resolveLocal(fromFile: string, spec: string): string | null {
  if ((!spec.startsWith('.') && !spec.startsWith('@/')) || ASSET.test(spec)) return null;
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : resolve(dirname(fromFile), spec);
  const found = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  // An import the walk cannot follow could be the one that loads the store.
  if (!found) throw new Error(`${relative(SRC, fromFile)}: cannot resolve import '${spec}'`);
  return found;
}

/** Every local module that loading `entry` loads. `import type` loads nothing. */
function importGraph(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, names, from, bare, dynamic] of stripComments(readFileSync(file, 'utf8')).matchAll(SPECIFIER)) {
      if (names?.trimStart().startsWith('type ')) continue;
      const target = resolveLocal(file, (from ?? bare ?? dynamic)!);
      if (target) queue.push(target);
    }
  }
  return [...seen].map((file) => relative(SRC, file).replace(/\.tsx?$/, ''));
}

const forbiddenIn = (graph: string[]) => graph.filter((path) => FORBIDDEN.some((re) => re.test(path)));

describe('the three link modules never reach stores/auth', () => {
  it('the walk sees a store that is loaded', () => {
    expect(forbiddenIn(importGraph(join(SRC, 'components/security/threats/FindingList.tsx')))).toContain('stores/auth');
  });

  it.each(LINK_MODULES)('%s', (name) => {
    const graph = importGraph(join(__dirname, `${name}.ts`));
    expect(graph).toContain(`components/security/threats/${name}`);
    expect(forbiddenIn(graph)).toEqual([]);
  });

  it.each(LINK_MODULES)('%s takes single files, not the barrel of the shared list or filter', (name) => {
    const graph = importGraph(join(__dirname, `${name}.ts`));
    expect(graph.filter((path) => /^components\/shared\/(list|filter)\/index$/.test(path))).toEqual([]);
  });
});
