/**
 * What the browser desktop may pull into the web app from the shared package.
 *
 * `transports/vnc` brings noVNC (top-level await, about 190 kB) and the browser
 * host allows WebRTC only; `@tauri-apps/*` exists only in the native viewer.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const WEB_SRC = resolve(__dirname, '../..');
const PACKAGE = resolve(WEB_SRC, '../../../packages/remote-desktop-ui');

interface ImportRef { specifier: string; dynamic: boolean }

/** Every module a file loads. Type-only imports load nothing. */
function importsOf(name: string, source: string): ImportRef[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const found: ImportRef[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      found.push({ specifier: (node.moduleSpecifier as ts.StringLiteral).text, dynamic: false });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      found.push({ specifier: (node.moduleSpecifier as ts.StringLiteral).text, dynamic: false });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [target] = node.arguments;
      if (target && ts.isStringLiteralLike(target)) found.push({ specifier: target.text, dynamic: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:tsx?|astro|mjs)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

function resolveLocal(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('.')) base = resolve(dirname(from), specifier);
  else if (specifier.startsWith('@/')) base = resolve(WEB_SRC, specifier.slice(2));
  else if (specifier === '@breeze/remote-desktop-ui') base = join(PACKAGE, 'src/index');
  else return null;
  return ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map((end) => base + end).find((path) => /\.tsx?$/.test(path) && existsSync(path)) ?? null;
}

/** The browser desktop's own modules and its page. */
const desktopPage = () => ['lib/remoteDesktop', 'components/remote/desktop']
  .flatMap((dir) => sourceFiles(resolve(WEB_SRC, dir)))
  .filter((path) => !path.includes('.test.'));

/** Everything reached from these files, with how it is reached. */
function reach(followDynamic: boolean, from = desktopPage()) {
  const queue = [...from];
  const files = new Set(queue);
  const external = new Set<string>();
  for (const path of queue) {
    for (const { specifier, dynamic } of importsOf(path, readFileSync(path, 'utf8'))) {
      if (dynamic && !followDynamic) continue;
      const local = resolveLocal(path, specifier);
      if (!local) external.add(specifier);
      else if (!files.has(local)) {
        files.add(local);
        queue.push(local);
      }
    }
  }
  return { files: [...files].map((path) => relative(resolve(PACKAGE, '../..'), path)), external: [...external] };
}

describe('browser desktop imports', () => {
  it('no web file imports the VNC transport or names parseDeepLink', () => {
    const self = resolve(__dirname, 'remoteDesktopImports.test.ts');
    const files = sourceFiles(WEB_SRC).filter((path) => path !== self);
    expect(files.length).toBeGreaterThan(1000);
    const offenders = files.filter((path) => {
      const source = readFileSync(path, 'utf8');
      return /remote-desktop-ui\/(?:src\/)?transports\/vnc|parseDeepLink/.test(source);
    });
    expect(offenders.map((path) => relative(WEB_SRC, path))).toEqual([]);
  });

  it('reaches the package, but no VNC transport without a dynamic import', () => {
    const { files, external } = reach(false);
    expect(files).toContain('packages/remote-desktop-ui/src/components/DesktopViewer.tsx');
    expect(files.filter((path) => path.endsWith('transports/vnc.ts'))).toEqual([]);
    expect(external.filter((name) => name.startsWith('@novnc/'))).toEqual([]);
  });

  it('reaches no @tauri-apps module, dynamic imports included', () => {
    const { files, external } = reach(true);
    expect(files.length).toBeGreaterThan(40);
    expect(external.filter((name) => name.startsWith('@tauri-apps'))).toEqual([]);
  });

  it('Connect Desktop reaches the media check, but never the package', () => {
    const { files, external } = reach(true, [resolve(WEB_SRC, 'components/remote/ConnectDesktopButton.tsx')]);
    expect(files).toContain('apps/web/src/lib/remoteDesktop/mediaPreflight.ts');
    expect([...files, ...external].filter((name) => name.includes('remote-desktop-ui'))).toEqual([]);
  });

  it('sees every form of import', () => {
    const forms = "import a from '1'; import '2'; export * from '3'; const b = import('4'); import type { C } from '5';";
    expect(importsOf('x.ts', forms).map(({ specifier }) => specifier)).toEqual(['1', '2', '3', '4']);
  });
});
