import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../', import.meta.url));
const handlerRoots = [
  'routes/helper/index.ts',
  'services/aiAgentSdkTools.ts',
  'services/aiTools.ts',
  'services/clientSessionTools.ts',
  'services/assistRequests/proposeTool.ts',
];
const personOnlyModules = new Set([
  'routes/helper/requests.ts',
  'services/assistRequests/create.ts',
]);

// The chat factory and the authenticated request router share this module.
// Follow dependencies of the factory, while allowing the HTTP router's one mount.
function handlerSource(file: string, path: string): string {
  const source = readFileSync(file, 'utf8');
  if (path !== 'routes/helper/index.ts') return source;
  const code = source
    .replace(/import\s*\{\s*helperRequestRoutes\s*\}\s*from\s*['"]\.\/requests['"];?/, '')
    .replace(/helperRoutes\.route\(\s*['"]\/requests['"]\s*,\s*helperRequestRoutes\s*\);?/, '');
  expect(code).not.toMatch(/\bhelperRequestRoutes\b/);
  return code;
}

function localDependency(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return;
  const base = specifier.startsWith('@/')
    ? resolve(src, specifier.slice(2))
    : resolve(dirname(file), specifier);
  return [base.replace(/\.(?:js|ts)$/, '') + '.ts', join(base, 'index.ts')].find(existsSync);
}

it('no helper tool handler imports the create service', () => {
  const visited = new Set<string>();
  const violations: string[] = [];
  function scan(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    const path = relative(src, file).split('\\').join('/');
    const source = handlerSource(file, path);
    if (personOnlyModules.has(path) || /['"`][^'"\n`]*\/helper\/requests(?:[/?'"`])/.test(source)) {
      violations.push(path);
      return;
    }
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const dependency = localDependency(file, fileName);
      if (dependency) scan(dependency);
    }
  }
  for (const root of handlerRoots) {
    const file = join(src, root);
    expect(existsSync(file), `Expected registered handler source: ${root}`).toBe(true);
    scan(file);
  }
  expect(violations).toEqual([]);
});
