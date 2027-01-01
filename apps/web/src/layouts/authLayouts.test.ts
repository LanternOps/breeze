import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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

describe('Layout.astro', () => {
  const withOwnMain = () => pagesOf('Layout ').filter((page) => {
    const islands = [...page.matchAll(/import \w+ from '[./]*(components\/[^']+)'/g)].map((m) => join(src, `${m[1]}.tsx`));
    return /<main\b/.test(page) || islands.some((path) => existsSync(path) && /<main\b/.test(readFileSync(path, 'utf8')));
  }).map((page) => page.match(/titleKey="([^"]+)"/)![1]).sort();

  it('puts the page into one main part, but for a page that draws its own', () => {
    expect(markup('Layout.astro')).toMatch(/\{ownMain \? <slot \/> : <main><slot \/><\/main>\}/);
    const own = [...layout('Layout.astro').match(/OWN_MAIN = new Set\(\[([^\]]*)\]\)/)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(own).toEqual(withOwnMain());
    expect(own).toEqual(['titles.remoteDesktopDevice']);
  });
});
