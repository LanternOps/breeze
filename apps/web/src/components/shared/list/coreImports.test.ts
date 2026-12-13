import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The list core is generic: device knowledge lives in the device preset
 * (`lib/deviceList/**`, `components/devices/**`), which builds on the core,
 * never the other way round. Tests may import device types to check that the
 * contract fits them; production files may not.
 */
const CORE_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(CORE_DIR, '../../..');
const FORBIDDEN = ['lib/deviceList', 'components/devices'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    if (!/\.(ts|tsx)$/.test(name) || /\.test(-d)?\.(ts|tsx)$/.test(name)) return [];
    return [path];
  });
}

/** Module specifiers of static imports, re-exports and dynamic imports, with comments stripped. */
function importSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specifiers: string[] = [];
  const patterns = [/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g, /\bimport\s*['"]([^'"]+)['"]/g];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) specifiers.push(match[1]!);
  }
  return specifiers;
}

function reachesForbidden(file: string, specifier: string): string | null {
  const target = specifier.startsWith('.') ? relative(SRC_DIR, resolve(dirname(file), specifier)) : specifier;
  const normalized = target.split('\\').join('/');
  return FORBIDDEN.find((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.includes(`/${prefix}/`)) ?? null;
}

describe('list core imports', () => {
  it('finds the core files', () => {
    const names = sourceFiles(CORE_DIR).map((f) => relative(CORE_DIR, f));
    expect(names).toEqual(expect.arrayContaining(['ObjectList.tsx', 'RowActions.tsx', 'BulkBar.tsx', 'types.ts']));
  });

  it('no production file of the core imports the device preset', () => {
    const offenders = sourceFiles(CORE_DIR).flatMap((file) =>
      importSpecifiers(readFileSync(file, 'utf8'))
        .filter((specifier) => reachesForbidden(file, specifier) !== null)
        .map((specifier) => `${relative(CORE_DIR, file)} -> ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it('the check sees a forbidden import in each form it guards', () => {
    const file = join(CORE_DIR, 'Example.tsx');
    const sample = [
      "import { deviceActions } from '../../devices/list/deviceActions';",
      "import type { DeviceRow } from '../../../lib/deviceList/types';",
      "export { x } from '@/components/devices/list/deviceColumns';",
      "const m = import('../../devices/list/legacyHash');",
      'const n = import(`../../devices/list/legacyStorage`);',
      "// import { ignored } from '../../devices/list/commented';",
      "import { fine } from './types';",
    ].join('\n');
    const hits = importSpecifiers(sample).filter((s) => reachesForbidden(file, s) !== null);
    expect(hits).toEqual([
      '../../devices/list/deviceActions',
      '../../../lib/deviceList/types',
      '@/components/devices/list/deviceColumns',
      '../../devices/list/legacyHash',
      '../../devices/list/legacyStorage',
    ]);
  });
});
