import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WEB_SRC } from './uiCoherenceGuard';

/**
 * Guard: the list of sites is at `/sites` and a site's record at `/sites/<id>`.
 * The former address is named only by the rule that turns a stored address into
 * the new one, and by the tests of that rule and of the redirects (a redirect
 * page has the address in its file name, not in its text). Any other link over
 * it costs a redirect; use `entityHref('site', id)` or `lib/siteLinks.ts`.
 */
const REPO = resolve(WEB_SRC, '../../..');
const ROOTS = ['apps/web/src', 'packages/shared/src', 'apps/api/src'];
// A string, or the same address inside a regular expression.
const FORMER = /\\?\/settings\\?\/sites(?![\w-])/;

const ALLOWED = [
  // The stored-address rule.
  'apps/web/src/lib/siteAddress.ts',
  // Tests of both.
  'apps/web/src/components/layout/CommandPalette.sites.test.tsx',
  'apps/web/src/components/layout/Sidebar.structure.test.tsx',
  'apps/web/src/lib/__tests__/sitesAddress.test.ts',
  'apps/web/src/lib/navPins.test.ts',
  'apps/web/src/lib/siteAddress.test.ts',
  'apps/web/src/stores/recentsStore.test.ts',
];
// Built from the documentation by `docs:index`, not written here.
const GENERATED = ['apps/api/src/data/docsIndex.json'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    if (entry === 'node_modules' || entry === 'dist') return [];
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?[jt]sx?|astro|json)$/.test(entry) ? [relative(REPO, full).split(sep).join('/')] : [];
  });
}

describe('the address of sites', () => {
  it('the former address is named only by its redirects and the stored-address rule', () => {
    const files = ROOTS.flatMap((root) => sourceFiles(join(REPO, root))).filter((f) => !GENERATED.includes(f));
    for (const root of ROOTS) expect(files.filter((f) => f.startsWith(`${root}/`)).length, root).toBeGreaterThan(50);
    const naming = files.filter((f) => FORMER.test(readFileSync(join(REPO, f), 'utf8')));
    expect(naming.sort()).toEqual([...ALLOWED].sort());
  }, 60_000);

  it('finds the address in a string and in a regular expression, and no other page', () => {
    for (const hit of ["'/settings/sites'", '`/settings/sites/${id}`', '/^\\/settings\\/sites\\/[^/]+$/']) expect(hit).toMatch(FORMER);
    for (const miss of ["'/sites'", "'/settings/sites-map'", "'/settings/users'"]) expect(miss).not.toMatch(FORMER);
  });
});

/** Runs the front matter of a page that only redirects. */
function redirectOf(page: string, url: string, params: Record<string, string> = {}): unknown[] {
  const source = readFileSync(join(WEB_SRC, 'pages', page), 'utf8');
  const code = /^---\n([\s\S]*?)\n---\s*$/.exec(source)?.[1];
  if (code === undefined) throw new Error(`${page} has more than front matter`);
  const redirect = vi.fn();
  new Function('Astro', code)({ redirect, params, url: new URL(url, 'http://localhost') });
  expect(redirect).toHaveBeenCalledTimes(1);
  return redirect.mock.calls[0]!;
}

describe('the former addresses redirect for good', () => {
  it('the list, with its query', () => {
    expect(redirectOf('settings/sites/index.astro', '/settings/sites')).toEqual(['/sites', 301]);
    expect(redirectOf('settings/sites/index.astro', '/settings/sites?a=1')).toEqual(['/sites?a=1', 301]);
  });

  it('a record, with its id and its query', () => {
    expect(redirectOf('settings/sites/[id].astro', '/settings/sites/s1', { id: 's1' })).toEqual(['/sites/s1', 301]);
    expect(redirectOf('settings/sites/[id].astro', '/settings/sites/s1?a=1&b=2', { id: 's1' })).toEqual(['/sites/s1?a=1&b=2', 301]);
  });

  it('an id that is not one stays one segment of the address', () => {
    expect(redirectOf('settings/sites/[id].astro', '/settings/sites/x%3Fy', { id: 'x?y' })).toEqual(['/sites/x%3Fy', 301]);
  });
});

describe('both pages are at the new address', () => {
  it.each([
    ['sites/index.astro', 'titles.settingsSites', '<SitesPage client:load />'],
    ['sites/[id].astro', 'titles.settingsSitesDetail', '<SiteDetailPage siteId={id} client:load />'],
  ])('%s has the layout, the title and the component of before', (page, titleKey, component) => {
    const source = readFileSync(join(WEB_SRC, 'pages', page), 'utf8');
    expect(source).toContain(`<DashboardLayout titleKey="${titleKey}">`);
    expect(source).toContain(component);
  });
});
