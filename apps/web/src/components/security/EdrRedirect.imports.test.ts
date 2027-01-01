import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// `/security/edr` navigates on its own, so nothing that the page loads may reach
// the auth store or what is built on it: a navigation that cuts off a token
// refresh can sign the person out (#9476; AutomationsRedirect.imports.test.ts).
const SRC = resolve(__dirname, '../..');
const PAGE = join(SRC, 'pages/security/edr.astro');
const FORBIDDEN = /^stores\/(auth|featuresStore)(\/index)?$/;
const ASSET = /\.(css|scss|svg|png|jpe?g|gif|webp|ico|woff2?|json)(\?.*)?$/;
const SPECIFIER = /(?:import|export)\s([^'"`;]*?)from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

const code = (file: string): string =>
  readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\w])\/\/.*$/gm, '$1');

function resolveLocal(fromFile: string, spec: string): string | null {
  if ((!spec.startsWith('.') && !spec.startsWith('@/')) || ASSET.test(spec)) return null;
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : resolve(dirname(fromFile), spec);
  const found = [base, `${base}.ts`, `${base}.tsx`, `${base}.astro`, join(base, 'index.ts'), join(base, 'index.tsx')]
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
    for (const [, names, from, bare, dynamic] of code(file).matchAll(SPECIFIER)) {
      if (names?.trimStart().startsWith('type ')) continue;
      const target = resolveLocal(file, (from ?? bare ?? dynamic)!);
      if (target) queue.push(target);
    }
  }
  return [...seen].map((file) => relative(SRC, file).replace(/\.(tsx?|astro)$/, ''));
}

const forbiddenIn = (graph: string[]) => graph.filter((path) => FORBIDDEN.test(path));

describe('/security/edr starts no token refresh', () => {
  it('the walk sees a store that is loaded', () => {
    expect(forbiddenIn(importGraph(join(SRC, 'components/auth/AdminSessionManager.tsx')))).toContain('stores/auth');
  });

  it('nothing the page loads reaches the sign-in store', () => {
    const graph = importGraph(PAGE);
    expect(graph).toEqual(expect.arrayContaining(['components/security/EdrRedirect', 'components/security/threats/oldThreatLinks', 'layouts/RedirectLayout']));
    expect(forbiddenIn(graph)).toEqual([]);
  });

  it('the page has a plain link for a browser without JavaScript', () => {
    expect(code(PAGE)).toMatch(/<noscript><a href="\/security\/threats">/);
  });
});
