import { cpSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * The api type check is one command, `pnpm --filter @breeze/api typecheck`, over
 * several projects that are checked one after another:
 *
 * - tsconfig.src.json: runtime code, emits .d.ts (#6270).
 * - tsconfig.tests.support.json: test helpers and fixtures, emits .d.ts.
 * - tsconfig.tests.<part>.json: the test files, in parts. One program with all of
 *   them ran out of memory at 14 GB in CI (2026-12-31).
 *
 * Runtime code is checked in a process of its own, then the test projects one at a time.
 * Measured 2027-01-01 with TypeScript 7 on 4 CPUs: 7.9 GB for the runtime code and 3.9 GB
 * for the tests, which need 11.3 GB when the compiler checks several parts at once.
 *
 * This proves from the real files that every file is checked exactly once and that
 * no part grows back to that size. It does not run the type check itself, and does
 * not prove that a repeated build is sound; CI starts from a clean checkout.
 */

/**
 * Measured 2026-12-31: 1,100 test files need 3.5 GB and 2,200 need 5.4 GB, so 3,000
 * is about 7 GB. When a part reaches the limit, split it: give some of its files to
 * a new tsconfig.tests.<part>.json, repeat those patterns in the `exclude` of the
 * part that keeps the remainder, and add the project to tsconfig.tests.json. Do not
 * raise the limit: the CI runner has 16 GB for everything.
 */
const MAX_TEST_FILES_PER_PART = 3_000;

/** Reading every source file takes about 1 s here, much longer on a loaded CI runner. */
const SOURCE_SCAN_TIMEOUT_MS = 30_000;

// apps/api/src/config -> apps/api is 2 levels up, the repo root 4.
const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_ROOT = path.resolve(API_ROOT, '../..');
const SOLUTION = 'tsconfig.tests.json';
const BASE = 'tsconfig.tests.base.json';
const SRC = 'tsconfig.src.json';
const SUPPORT = 'tsconfig.tests.support.json';
const ADDITIONS = 'src/__tests__/sharedTypeAdditions.d.ts';

const isTestFile = (file: string) => /\.test\.tsx?$/.test(file);

interface Project {
  options: ts.CompilerOptions;
  references: string[];
  /** Files under src/, relative to the api root. */
  files: string[];
}

/** Resolves a config the way tsc does: extends, include, exclude and files. */
function parseProject(apiRoot: string, name: string): Project {
  const configPath = path.join(apiRoot, name);
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, apiRoot, undefined, configPath);
  if (parsed.errors.length > 0) {
    throw new Error(`${name}: ${parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, '\n')).join('; ')}`);
  }
  return {
    options: parsed.options,
    references: (parsed.projectReferences ?? []).map((ref) => path.relative(apiRoot, ref.path)),
    files: parsed.fileNames
      .map((file) => path.relative(apiRoot, file).split(path.sep).join('/'))
      .filter((file) => file.startsWith('src/')),
  };
}

function parseAll(apiRoot: string) {
  const solution = parseProject(apiRoot, SOLUTION);
  return { solution, projects: new Map(solution.references.map((name) => [name, parseProject(apiRoot, name)])) };
}

/** File -> the projects that check it. ADDITIONS is left out: it is in every program and holds no code. */
function ownersByFile(all: Map<string, Project>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [name, project] of all) {
    for (const file of project.files) {
      if (file !== ADDITIONS) owners.set(file, [...(owners.get(file) ?? []), name]);
    }
  }
  return owners;
}

const { solution, projects } = parseAll(API_ROOT);
const parts = [...projects].filter(([name]) => name !== SRC && name !== SUPPORT);

const sourceFiles = readdirSync(path.join(API_ROOT, 'src'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => path.relative(API_ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));

describe('api type-check projects cover every file once', () => {
  it('the one command references every project on disk, and checks no file itself', () => {
    const onDisk = globSync('tsconfig.tests.*.json', { cwd: API_ROOT }).filter((name) => name !== BASE);
    expect([...solution.references].sort()).toEqual([SRC, ...onDisk].sort());
    expect(solution.files).toEqual([]);
  });

  it('every source file is checked by exactly one project', () => {
    const owners = ownersByFile(projects);
    expect(sourceFiles.length).toBeGreaterThan(10_000);
    expect(sourceFiles.filter((file) => file !== ADDITIONS && !owners.has(file)), 'checked by no project').toEqual([]);
    expect([...owners].filter(([, names]) => names.length > 1), 'checked by several projects').toEqual([]);
  });

  it('test files are in the parts, everything else is not', () => {
    const inParts = parts.flatMap(([, project]) => project.files.filter((file) => file !== ADDITIONS));
    expect(inParts.filter((file) => !isTestFile(file))).toEqual([]);
    expect(inParts.sort()).toEqual(sourceFiles.filter(isTestFile).sort());
  });

  it('no test file is imported by another file', () => {
    // It would be checked again in the program of the importer, and its tests would
    // run there too. Put what they share in a helper or a *.fixtures.ts file.
    const importsTest =
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\bimport(?:Actual|Original)(?:<[^>\n]*>)?\(\s*)['"](?:\.{1,2}|@)\/[^'"\n]+\.test(?:\.[jt]sx?)?['"]/;
    expect(sourceFiles.filter((file) => importsTest.test(readFileSync(path.join(API_ROOT, file), 'utf8')))).toEqual([]);
  }, SOURCE_SCAN_TIMEOUT_MS);

  it.each(parts)('%s stays small enough to check', (_name, project) => {
    const count = project.files.filter(isTestFile).length;
    expect(count).toBeGreaterThan(0);
    expect(count, 'split this part, see MAX_TEST_FILES_PER_PART').toBeLessThanOrEqual(MAX_TEST_FILES_PER_PART);
  });

  describe('files in folders that do not exist yet', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'api-typecheck-projects-'));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const apiRoot = path.join(root, 'apps/api');
    const newFiles = [
      'src/runtime.ts',
      'src/runtime.fixtures.ts',
      'src/newFolder/deep/new.test.ts',
      'src/newFolder/new.test.tsx',
      'src/newFolder/__tests__/new.test.ts',
      'src/newFolder/__tests__/helper.ts',
      'src/__tests__/newFolder/new.test.ts',
      'src/__tests__/integration/helper.ts',
      ...['a', 'j', 'z', 'B', 'Y', '0', '_', '-', 'é'].flatMap((first) =>
        ['src/services', 'src/__tests__/integration', 'src/routes'].flatMap((dir) => [
          `${dir}/${first}1.test.ts`,
          `${dir}/${first}2.test.tsx`,
          `${dir}/${first}3/__tests__/new.test.ts`,
          `${dir}/${first}4/deep/new.test.ts`,
        ])),
    ];

    it('are checked by exactly one project too', () => {
      mkdirSync(apiRoot, { recursive: true });
      cpSync(path.join(REPO_ROOT, 'tsconfig.json'), path.join(root, 'tsconfig.json'));
      for (const name of globSync('tsconfig*.json', { cwd: API_ROOT })) {
        cpSync(path.join(API_ROOT, name), path.join(apiRoot, name));
      }
      for (const file of newFiles) {
        mkdirSync(path.dirname(path.join(apiRoot, file)), { recursive: true });
        writeFileSync(path.join(apiRoot, file), 'export {};\n');
      }
      const owners = ownersByFile(parseAll(apiRoot).projects);
      expect(newFiles.map((file) => [file, owners.get(file)?.length ?? 0])).toEqual(newFiles.map((file) => [file, 1]));
    });
  });
});

describe('api type-check projects check the same way', () => {
  it('the typecheck script runs the TypeScript 7 compiler by its file, runtime code first and one test project at a time', () => {
    const manifest = JSON.parse(readFileSync(path.join(API_ROOT, 'package.json'), 'utf8'));
    const tsc = 'node node_modules/typescript-native/bin/tsc --build';
    expect(manifest.scripts.typecheck).toBe(`${tsc} ${SRC} && ${tsc} ${SOLUTION} --builders 1`);
    expect(manifest.devDependencies['typescript-native']).toMatch(/^npm:typescript@7\./);
  });

  it('every test project sees every addition to a shared type', () => {
    const additions = sourceFiles.filter(
      (file) => file !== ADDITIONS && !isTestFile(file)
        && /^\s*declare\s+(?:module|global)\b/m.test(readFileSync(path.join(API_ROOT, file), 'utf8')),
    );
    const listed = [...readFileSync(path.join(API_ROOT, ADDITIONS), 'utf8').matchAll(/^import '(.+)';$/gm)].map(
      ([, specifier = '']) => `${path.posix.join(path.posix.dirname(ADDITIONS), specifier)}.ts`,
    );
    expect(additions.length).toBeGreaterThan(0);
    expect(listed.sort(), `keep the imports in ${ADDITIONS} complete`).toEqual(additions.sort());
    for (const [name, project] of projects) {
      if (name !== SRC) expect(project.files, name).toContain(ADDITIONS);
    }
  }, SOURCE_SCAN_TIMEOUT_MS);

  it('no project changes how strictly files are checked', () => {
    const plain = parseProject(API_ROOT, 'tsconfig.json').options;
    // Where output goes and what is emitted; none of it changes which errors are reported.
    const outputOnly = new Set([
      'configFilePath', 'pathsBasePath', 'composite', 'incremental', 'tsBuildInfoFile', 'outDir', 'rootDir',
      'noEmit', 'emitDeclarationOnly', 'declarationMap', 'sourceMap',
    ]);
    const checking = (options: ts.CompilerOptions) =>
      Object.fromEntries(Object.entries(options).filter(([key]) => !outputOnly.has(key)));
    for (const [name, project] of projects) {
      expect(checking(project.options), name).toEqual(checking(plain));
    }
  });

  it.each([...projects])('%s keeps its own build info under .tsbuild', (name, project) => {
    // Without build info every run checks everything again. Two projects sharing one
    // file would overwrite each other's.
    const expected = name.replace(/^tsconfig\./, '').replace(/\.json$/, '').replace('.', '-');
    expect(project.options.composite || project.options.incremental).toBe(true);
    expect(path.relative(API_ROOT, project.options.tsBuildInfoFile ?? '')).toBe(`.tsbuild/${expected}.tsbuildinfo`);
  });

  it('the parts check against the emitted declarations, and emit nothing', () => {
    expect(projects.get(SUPPORT)?.references).toEqual([SRC]);
    for (const [name, project] of parts) {
      expect(project.references, name).toEqual([SRC, SUPPORT]);
      expect(project.options.noEmit, name).toBe(true);
    }
  });

  it('.tsbuild is ignored by git, so build info is never committed', () => {
    const ignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
    expect(ignore).toContain('.tsbuild/');
  });
});
