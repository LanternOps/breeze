import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guard: a site's record is at `/sites/<id>` in the web console, and a link the
 * API sends opens it there. The former address only redirects. The web console
 * and the shared package have the same guard (`lib/__tests__/sitesAddress.test.ts`).
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// A string, or the same address inside a regular expression.
const FORMER = /\\?\/settings\\?\/sites(?![\w-])/;
const SELF = '__tests__/sitesAddress.contract.test.ts';
// Built from the documentation by `scripts/build-docs-index.ts`, not written here.
const GENERATED = 'data/docsIndex.json';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?[jt]sx?|json)$/.test(entry) ? [relative(SRC, full).split(sep).join('/')] : [];
  });
}

describe('the address of sites', () => {
  it('no source of the API names the former address', () => {
    const files = sourceFiles(SRC).filter((f) => f !== SELF && f !== GENERATED);
    expect(files).toContain('routes/search.ts');
    expect(files.filter((f) => FORMER.test(readFileSync(join(SRC, f), 'utf8')))).toEqual([]);
  }, 60_000);

  it('finds the address in a string and in a regular expression, and no other page', () => {
    for (const hit of ['`/settings/sites/${row.id}`', '/^\\/settings\\/sites$/']) expect(hit).toMatch(FORMER);
    for (const miss of ["'/sites'", "'/settings/sites-map'"]) expect(miss).not.toMatch(FORMER);
  });
});
