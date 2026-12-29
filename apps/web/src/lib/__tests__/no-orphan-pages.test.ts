/**
 * Guard (rule 11): every page outside pages/settings is in the nav registry
 * (the `topLevelNav` / `navSections` arrays in components/layout/Sidebar.tsx)
 * or is a redirect. Settings pages are covered by settingsPageRegistry.test.ts.
 *
 * Read as source text, like settingsPageRegistry.test.ts, so the test does not
 * import the React sidebar. A page is "in the registry" when a nav `href` or
 * `activePaths` entry (hash and query stripped) equals its route, or the route
 * is the Home route. Record pages with a dynamic segment (`[id]`) are reached
 * from their list, not the nav, and are exempt. Redirect = `Astro.redirect(`.
 * Baseline: baselines/no-orphan-pages.txt (shrink-only), paths relative to
 * apps/web/src, i.e. the page files under pages/.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { WEB_SRC, compareToBaseline, readBaseline, type GuardSpec } from './uiCoherenceGuard';

const PAGES = join(WEB_SRC, 'pages');

function pageFiles(dir = PAGES): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) out.push(...pageFiles(full));
    else if (e.endsWith('.astro')) out.push(relative(WEB_SRC, full).split(sep).join('/'));
  }
  return out.sort();
}

export function routeOf(file: string): string {
  const r = file.replace(/^pages/, '').replace(/\.astro$/, '').replace(/\/index$/, '');
  return r === '' ? '/' : r;
}

export function navRoutes(sidebarSrc: string): Set<string> {
  const routes = new Set<string>(['/']);
  const strip = (p: string) => p.split(/[#?]/)[0].replace(/\/$/, '') || '/';
  // Not stripComments(): nav strings such as '/x/*' would open a block comment.
  const src = sidebarSrc.split('\n').filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join('\n');
  for (const m of src.matchAll(/\b(?:href|hrefWhenFlows)\s*:\s*['"`]([^'"`]+)['"`]/g)) routes.add(strip(m[1]));
  for (const m of src.matchAll(/activePaths\s*:\s*\[([^\]]*)\]/g)) {
    for (const p of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) routes.add(strip(p[1]));
  }
  return routes;
}

const spec: GuardSpec = {
  name: 'no-orphan-pages',
  rule: 'rule 11',
  problem: 'page that is neither in the nav registry nor a redirect',
  useInstead: 'a nav entry in components/layout/Sidebar.tsx (or Astro.redirect to the page that has one)',
  offends: () => false,
};

function orphans(): string[] {
  const nav = navRoutes(readFileSync(join(WEB_SRC, 'components/layout/Sidebar.tsx'), 'utf8'));
  return pageFiles().filter((f) => {
    if (f.startsWith('pages/settings/')) return false;
    if (/\[[^\]]+\]/.test(f)) return false; // record page, reached from its list
    if (nav.has(routeOf(f))) return false;
    return !/Astro\.redirect\(/.test(readFileSync(join(WEB_SRC, f), 'utf8'));
  });
}

describe('no-orphan-pages', () => {
  it('has no new orphan page and no stale baseline entry', () => {
    expect(compareToBaseline(spec, orphans(), readBaseline(spec.name)).join('\n\n')).toBe('');
  }, 30_000);

  it('reads nav routes from hrefs and activePaths (helper self-check)', () => {
    const r = navRoutes(`{ href: '/jobs', hrefWhenFlows: '/flows', activePaths: ['/jobs', '/x/y'] }, { href: '/tickets#type=a' }`);
    expect([...r].sort()).toEqual(['/', '/flows', '/jobs', '/tickets', '/x/y']);
    expect(routeOf('pages/devices/index.astro')).toBe('/devices');
    expect(routeOf('pages/index.astro')).toBe('/');
  });
});
