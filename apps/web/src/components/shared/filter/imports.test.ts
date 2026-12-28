import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The bar serves every object's list. A device catalog, preview or group menu
 * comes to it as a prop from the device preset, never by an import.
 */
const DIR = dirname(fileURLToPath(import.meta.url));

describe('filter bar imports', () => {
  it('no file of the bar imports device code', () => {
    const files = readdirSync(DIR).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
    expect(files).toContain('FilterBar.tsx');
    const offenders = files.flatMap((name) =>
      [...readFileSync(join(DIR, name), 'utf8').matchAll(/(?:from|import\()\s*['"`]([^'"`]+)['"`]/g)]
        .map((match) => match[1]!)
        .filter((path) => /(?:^|\/)devices\/|lib\/deviceList|filters\/filterFields/.test(path))
        .map((path) => `${name} -> ${path}`),
    );
    expect(offenders).toEqual([]);
  });
});
