/**
 * Guard: a page reaches every file under apps/web/src.
 *
 * From the pages, the layouts, the middleware and the build files of apps/web it
 * follows each import, `export … from`, `import()` and `new URL(…, import.meta.url)`.
 * Tests, test helpers, type files and language files do not count, and a file that
 * only a test imports is not reached. An `index.ts` is followed like any other file:
 * what it exports is reached once something imports the index itself.
 *
 * Today's files that nothing reaches and that stay are in
 * `baselines/no-unreachable-files.txt`, one path per line. The list only gets shorter.
 * It holds the threats list that no page mounts yet (`components/security/threats/`),
 * `lib/executionRefusedFields.ts`, and lists and old rules that only tests read.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, readBaseline, WEB_SRC } from './uiCoherenceGuard';

const NAME = 'no-unreachable-files';
const EXTENSIONS = ['.ts', '.tsx', '.astro', '.mjs', '.js', '.css'];
/** A part that only tests use, outside a test folder: by its name, or because it imports the test tools. */
const isTestPart = (rel: string, source: string) =>
  /^testUtils\/|(?:(?:(?:^|[/.])f|F)ixtures?|(?:(?:^|[/.])t|T)est(?:Utils|Host|Helpers|[Kk]it|Server|Api))\.tsx?$/.test(rel) || /^import [^;]*from ['"](?:vitest|@testing-library\/[\w-]+)['"]/m.test(source);
/** Loads the page of an extension from an address that the server gives: no file of ours. */
const LOADS_ADDRESSES = new Set(['lib/extensions/registry.ts']);
/** Where the web application starts. */
const isStart = (rel: string) => /^(?:pages|layouts)\//.test(rel) || /^middleware\.[jt]s$/.test(rel) || rel.startsWith('../');

interface Result {
  unreached: string[];
  /** Imports the scan cannot follow: they name no file, or the name is put together at run time. */
  lost: string[];
}

/** The script parts of a file: all of it, or the head and the `<script>` parts of an Astro file. */
function scripts(rel: string, source: string): string[] {
  if (!rel.endsWith('.astro')) return [source];
  const head = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  const body = head ? source.slice(head[0].length) : source;
  return [head?.[1] ?? '', ...[...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])];
}

function importsOf(rel: string, source: string): { names: string[]; unclear: string[] } {
  const names: string[] = [];
  const unclear: string[] = [];
  if (rel.endsWith('.css')) {
    for (const m of source.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/g)) names.push(m[1]);
    return { names, unclear };
  }
  const take = (arg: ts.Node | undefined, file: ts.SourceFile) => {
    if (arg && ts.isStringLiteralLike(arg)) names.push(arg.text);
    else unclear.push(arg?.getText(file) ?? '');
  };
  for (const script of scripts(rel, source)) {
    const file = ts.createSourceFile(rel.endsWith('.tsx') ? 'a.tsx' : 'a.ts', script, ts.ScriptTarget.Latest, false);
    for (const s of file.statements) {
      if ((ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) && s.moduleSpecifier) take(s.moduleSpecifier, file);
    }
    if (!/\bimport\s*\(|\bimport\.meta\b/.test(script)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) take(node.arguments[0], file);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) take(node.argument.literal, file);
      else if (ts.isNewExpression(node) && node.arguments?.[1]?.getText(file) === 'import.meta.url') take(node.arguments[0], file);
      else if (ts.isCallExpression(node) && node.expression.getText(file) === 'import.meta.glob') {
        // Only the language files are read this way today, and those do not count.
        const pattern = node.arguments[0];
        const all = pattern && ts.isArrayLiteralExpression(pattern) ? [...pattern.elements] : [pattern];
        for (const p of all) if (!p || !ts.isStringLiteralLike(p) || !p.text.endsWith('.json')) unclear.push(p?.getText(file) ?? '');
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { names, unclear };
}

/** What nothing reaches, among `files` (path relative to apps/web/src → source). `onDisk` knows the files that do not count. */
function scan(files: ReadonlyMap<string, string>, onDisk: (rel: string) => boolean = () => false): Result {
  const lost: string[] = [];
  const reached = new Set([...files.keys()].filter(isStart));
  for (const rel of reached) {
    const { names, unclear } = importsOf(rel, files.get(rel)!);
    if (!LOADS_ADDRESSES.has(rel)) for (const text of unclear) lost.push(`${rel}: ${text}`);
    for (const name of names) {
      const path = name.replace(/\?.*$/, '');
      const local = path.startsWith('@/') ? path.slice(2) : /^\.\.?(?:\/|$)/.test(path) ? posix.join(posix.dirname(rel), path) : null;
      if (local === null) continue;
      const base = local.replace(/\/$/, '').replace(/^\.\.\/src\//, '');
      const asTs = base.replace(/\.js(x?)$/, '.ts$1');
      const options = [base, asTs, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
      const hit = options.find((o) => files.has(o));
      if (hit) reached.add(hit);
      else if (!options.some((o) => /\.\w+$/.test(o) && onDisk(o))) lost.push(`${rel}: ${name}`);
    }
  }
  const unreached = [...files].filter(([rel, source]) => !reached.has(rel) && !isTestPart(rel, source)).map(([rel]) => rel);
  return { unreached: unreached.sort(), lost };
}

/** One sentence for each thing to correct; empty means the guard holds. */
function compare(unreached: readonly string[], baseline: readonly string[]): string[] {
  const fresh = unreached.filter((rel) => !baseline.includes(rel));
  const stale = baseline.filter((rel) => !unreached.includes(rel));
  const problems: string[] = [];
  if (fresh.length) {
    problems.push(`No page reaches these files. Use them on a page, or delete them with their tests and texts (do not add them to baselines/${NAME}.txt). A helper for tests goes into a __tests__ folder:\n  ${fresh.join('\n  ')}`);
  }
  if (stale.length) {
    problems.push(`In baselines/${NAME}.txt, delete these lines, because a page reaches the file now or the file is gone:\n  ${stale.join('\n  ')}`);
  }
  return problems;
}

/** All files but the tests, and the build files beside `src` as places to start from. */
function webFiles(): Map<string, string> {
  const web = join(WEB_SRC, '..');
  const build = ['', 'scripts'].flatMap((dir) => readdirSync(join(web, dir))
    .filter((f) => /\.(?:ts|mjs|js)$/.test(f) && !/^vitest\.|\.test\./.test(f))
    .map((f) => posix.join('..', dir, f)));
  return new Map([...listSourceFiles(EXTENSIONS), ...build].map((rel) => [rel, readFileSync(join(WEB_SRC, rel), 'utf8')]));
}

const sample = (files: Record<string, string>) => scan(new Map(Object.entries(files)));

describe('no-unreachable-files', () => {
  it('has no new file that no page reaches and no line that is out of date', () => {
    const files = webFiles();
    expect(files.size).toBeGreaterThan(3_000);
    const { unreached, lost } = scan(files, (rel) => existsSync(join(WEB_SRC, rel)));
    expect(lost, 'The guard cannot follow these imports. Correct a path that names no file; write a path that is put together as plain text, or teach importsOf() the new form').toEqual([]);

    const baseline = readBaseline(NAME);
    expect(baseline, `baselines/${NAME}.txt must be sorted with no line twice`).toEqual([...new Set(baseline)].sort());
    expect(compare(unreached, baseline).join('\n\n')).toBe('');
  }, 30_000);

  it.each([
    ['an import', "import A from '../components/A';"],
    ['an import with @/', "import A from '@/components/A';"],
    ['an import with its ending', "import A from '../components/A.js';"],
    ['an import for its effect', "import '../components/A';"],
    ['an import of a type', "import type { A } from '../components/A';"],
    ['an export from', "export { A } from '../components/A';"],
    ['a dynamic import', "const load = () => import('../components/A');"],
    ['a dynamic import in backticks', 'const load = () => import(`../components/A`);'],
    ['a type behind import()', "let a: import('../components/A').A;"],
    ['a worker', "new Worker(new URL('../components/A.ts', import.meta.url));"],
    ['the source as text', "import a from '../components/A?raw';"],
  ])('follows %s', (_what, line) => {
    expect(sample({ 'pages/index.ts': line, 'components/A.ts': '' })).toEqual({ unreached: [], lost: [] });
  });

  it('follows the head and the scripts of an Astro file, and the imports of a style file', () => {
    expect(sample({
      'pages/index.astro': "---\nimport Layout from '../layouts/L.astro';\n---\n<p>It's here</p><script>import '../lib/a';</script>",
      'layouts/L.astro': "---\nimport '../styles/all.css';\n---\n<slot />",
      'styles/all.css': '@import "./part.css";',
      'styles/part.css': '',
      'lib/a.ts': '',
    })).toEqual({ unreached: [], lost: [] });
  });

  it('starts from the middleware and the build files too', () => {
    expect(sample({ 'middleware.ts': "import './lib/a';", '../astro.config.mjs': "import './src/lib/b.mjs';", 'lib/a.ts': '', 'lib/b.mjs': '' }).unreached).toEqual([]);
  });

  it('reports an invented file, a pair that only imports each other, and an index that nothing imports', () => {
    expect(sample({
      'pages/index.ts': "// import '../components/commented';\nconst text = \"import '../components/quoted'\";\nimport '../components/Used';",
      'components/Used.ts': '',
      'components/index.ts': "export * from './Used'; export * from './Hidden';",
      'components/Hidden.ts': '',
      'components/commented.ts': '',
      'components/quoted.ts': '',
      'lib/one.ts': "import './two';",
      'lib/two.ts': "import './one';",
    }).unreached).toEqual(['components/Hidden.ts', 'components/commented.ts', 'components/index.ts', 'components/quoted.ts', 'lib/one.ts', 'lib/two.ts']);
  });

  it('does not count a helper for tests, by its name or by what it imports', () => {
    expect(sample({
      'components/listTestKit.ts': '',
      'components/rowFixtures.ts': '',
      'testUtils/widths.ts': '',
      'components/rowKit.tsx': "import { act,\n  render } from '@testing-library/react';",
      'components/a.testkit.tsx': '',
      'components/latest.ts': "// import { it } from 'vitest'",
      'components/latestApi.ts': '',
    }).unreached).toEqual(['components/latest.ts', 'components/latestApi.ts']);
  });

  it('says which import it cannot follow', () => {
    expect(sample({ 'pages/index.ts': "import '../gone';\nimport(name);\nimport.meta.glob('../components/*.tsx');\nimport 'react';" }).lost)
      .toEqual(['pages/index.ts: name', "pages/index.ts: '../components/*.tsx'", 'pages/index.ts: ../gone']);
  });

  it('asks for a file that is new and for a line that is out of date', () => {
    expect(compare(['a.ts', 'b.ts'], ['a.ts', 'b.ts'])).toEqual([]);
    expect(compare(['a.ts', 'new.ts'], ['a.ts', 'old.ts'])).toEqual([
      expect.stringMatching(/^No page reaches these files[\s\S]*\n {2}new\.ts$/),
      expect.stringMatching(/delete these lines[\s\S]*\n {2}old\.ts$/),
    ]);
  });
});
