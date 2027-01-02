import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(process.cwd(), 'src');
const layout = (name: string) => readFileSync(join(src, 'layouts', name), 'utf8');
/** The page as it is sent: without the script part and its comments. */
const markup = (name: string) => layout(name).split(/^---$/m).slice(2).join('---');

const pagesOf = (name: string): string[] => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.astro') ? [path] : [];
  });
  return walk(join(src, 'pages')).map((path) => readFileSync(path, 'utf8')).filter((page) => page.includes(`<${name}`));
};

describe('the layouts of the sign-in and set-up pages', () => {
  it.each(['AuthLayout.astro', 'SetupLayout.astro', 'AuthShellBranded.astro'])('%s has one main part, with the page in it', (name) => {
    const page = markup(name);
    expect(page.match(/<main\b/g)).toHaveLength(1);
    expect(page.match(/<main\b[\s\S]*<\/main>/)![0]).toContain('<slot />');
  });

  it.each(['AuthLayout.astro', 'SetupLayout.astro', 'AuthShellBranded.astro'])('%s does not call every page "Breeze"', (name) => {
    expect(markup(name)).not.toMatch(/<h1[^>]*>\s*Breeze/);
  });

  it('the title of the page is the first heading, inside the main part', () => {
    expect(markup('AuthLayout.astro')).toMatch(/<main\b[\s\S]*<h1[^>]*>\{pageTitle\}<\/h1>[\s\S]*<slot \/>/);
    expect(markup('SetupLayout.astro')).toMatch(/<main\b[\s\S]*<h1[^>]*>\{pageTitle\}<\/h1>[\s\S]*<slot \/>/);
  });

  // ForcedMfaSetupPage and ConnectSsoLoginPage draw their own h1.
  it('leaves the heading to the pages that have their own, and to no other', () => {
    const own = [...layout('AuthLayout.astro').match(/OWN_HEADING = new Set\(\[([^\]]*)\]\)/)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    const withHeading = pagesOf('AuthLayout').filter((page) => {
      const island = page.match(/import \w+ from '[./]*(components\/[^']+)'/)?.[1];
      return island !== undefined && /<h1\b/.test(readFileSync(join(src, `${island}.tsx`), 'utf8'));
    }).map((page) => page.match(/titleKey="([^"]+)"/)![1]).sort();
    expect(own).toEqual(withHeading);
    expect(withHeading).toHaveLength(2);
  });
});

describe('the main part of every page', () => {
  /** Without comments: several of them speak of `<main>`. */
  const code = (path: string) => readFileSync(path, 'utf8').replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const drawsMain = (path: string) => (code(path).match(/<main\b/g) ?? []).length;
  const files = (dir: string, end: string): string[] => readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path, end) : path.endsWith(end) && !/\.test\./.test(path) ? [path] : [];
  });
  const imported = (path: string) => [...code(path).matchAll(/import (\w+) from '(\.[^']+)'/g)]
    .map(([, name, from]) => ({ name, path: [from, `${from}.tsx`].map((end) => join(dirname(path), end)).find((file) => /\.(astro|tsx)$/.test(file) && existsSync(file)) }))
    .filter((found): found is { name: string; path: string } => found.path !== undefined);

  /** How many a page, or a layout, sends with everything that it is built on. */
  const mains = (path: string): number => imported(path).reduce((sum, { name, path: part }) => {
    const use = code(path).match(new RegExp(`<${name}\\b[^>]*>`))?.[0];
    if (use === undefined) return sum;
    // The one in Layout.astro is there unless who uses it draws its own.
    if (part === join(src, 'layouts/Layout.astro')) return sum + (/\sownMain\b/.test(use) ? 0 : 1);
    // A component that draws one draws it in each of its states, so it counts once.
    return sum + (part.endsWith('.tsx') ? Math.min(drawsMain(part), 1) : mains(part));
  }, drawsMain(path));

  const page = (name: string) => join(src, 'pages', name);

  it('Layout.astro draws it unless it is told not to', () => {
    expect(markup('Layout.astro')).toMatch(/\{ownMain \? <slot \/> : <main id=\{MAIN_ID\} class=\"focus:outline-hidden\"><slot \/><\/main>\}/);
    expect(layout('Layout.astro')).toMatch(/const \{[^}]*\bownMain = false\b[^}]*\} = Astro\.props;/);
  });

  it.each([
    ['a dashboard page', 'index.astro'],
    ['a settings page', 'settings/profile.astro'],
    ['an account page', 'account/delete.astro'],
    ['the browser desktop page', 'remote/desktop/[deviceId].astro'],
    ['a sign-in page', 'login.astro'],
  ])('%s has exactly one', (_what, name) => {
    expect(mains(page(name))).toBe(1);
  });

  it('every layout that is built on Layout.astro leaves exactly one', () => {
    const built = files(join(src, 'layouts'), '.astro').filter((path) => imported(path).some((part) => part.path === join(src, 'layouts/Layout.astro')));
    expect(built.map((path) => basename(path))).toContain('DashboardLayout.astro');
    expect(built.filter((path) => mains(path) !== 1)).toEqual([]);
  });

  it('so does every page that is drawn with a layout', () => {
    const drawn = files(join(src, 'pages'), '.astro').filter((path) => imported(path).some((part) => part.path.startsWith(join(src, 'layouts')) && basename(part.path) !== 'RedirectLayout.astro'));
    expect(drawn.length).toBeGreaterThan(100);
    expect(drawn.filter((path) => mains(path) !== 1).map((path) => relative(src, path))).toEqual([]);
  });

  // `mains` reads what a page imports itself. A <main> further down would go unseen.
  it('only the browser desktop page draws one in a component', () => {
    expect(files(join(src, 'components'), '.tsx').filter(drawsMain).map((path) => relative(join(src, 'components'), path)).sort())
      .toEqual(['remote/desktop/BrowserDesktopPage.tsx', 'remote/desktop/StateCard.tsx']);
  });
});
