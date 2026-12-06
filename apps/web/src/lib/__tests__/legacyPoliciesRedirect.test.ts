import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The legacy /policies UI is gone; compliance policies are managed under
// Configuration Policies. The pages stay as redirects so old bookmarks work.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const REDIRECT_PAGES = ['index.astro', '[id].astro', 'new.astro', 'compliance.astro'];

const REMOVED_COMPONENTS = [
  'PoliciesPage',
  'PolicyEditPage',
  'PolicyForm',
  'PolicyList',
  'CompliancePage',
  'ComplianceDashboard',
];

const REMOVED_SCRIPT_NAMESPACES = [
  'policiesPage',
  'policyEditPage',
  'policyForm',
  'policyList',
  'compliancePage',
  'complianceDashboard',
];

const REMOVED_TITLE_KEYS = ['policies', 'policiesDetail', 'policiesNew', 'policiesCompliance'];

const LOCALES = readdirSync(join(SRC, 'locales'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const readLocale = (locale: string, file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(SRC, 'locales', locale, file), 'utf8'));

describe('legacy /policies pages', () => {
  it.each(REDIRECT_PAGES)('pages/policies/%s only redirects to Configuration Policies', (page) => {
    const source = readFileSync(join(SRC, 'pages', 'policies', page), 'utf8');
    expect(source.trim()).toBe("---\nreturn Astro.redirect('/configuration-policies', 301);\n---");
  });

  it.each(REMOVED_COMPONENTS)('components/automations/%s and its test are gone', (name) => {
    expect(existsSync(join(SRC, 'components', 'automations', `${name}.tsx`))).toBe(false);
    expect(existsSync(join(SRC, 'components', 'automations', `${name}.test.tsx`))).toBe(false);
  });

  it('covers all eight locales', () => {
    expect(LOCALES).toHaveLength(8);
  });

  it.each(LOCALES)('%s carries no strings for the removed pages', (locale) => {
    const scripts = readLocale(locale, 'scripts.json');
    expect(REMOVED_SCRIPT_NAMESPACES.filter((key) => key in scripts)).toEqual([]);
    const titles = readLocale(locale, 'pages.json').titles as Record<string, unknown>;
    expect(REMOVED_TITLE_KEYS.filter((key) => key in titles)).toEqual([]);
  });
});
