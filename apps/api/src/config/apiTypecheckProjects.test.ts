import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The api type check is two project-reference programs (#6270):
 * tsconfig.src.json (runtime code, emits .d.ts) and tsconfig.tests.json (the
 * test files, checked against those declarations). Both must keep build info
 * so a second `pnpm --filter @breeze/api typecheck` in the same checkout only
 * re-checks what changed. Measured 2026-12-13 with TypeScript 5, single samples:
 * without build info the test half re-checked all ~8,000 test files on every
 * run (about 160 s and 13 GB even with nothing changed); with it, an unchanged
 * tree takes under a second and a one-file test edit about 16 s and 6 GB.
 *
 * This pins the configuration only. It does not prove that a warm build is
 * sound; CI starts from a clean checkout and stays the authoritative check.
 */

// apps/api/src/config -> apps/api is 2 levels up, the repo root 4.
const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_ROOT = path.resolve(API_ROOT, '../..');

/** tsconfig files are JSON with `//` line comments. */
function readTsconfig(name: string): {
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  references?: { path: string }[];
} {
  const text = readFileSync(path.join(API_ROOT, name), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(text);
}

const src = readTsconfig('tsconfig.src.json');
const tests = readTsconfig('tsconfig.tests.json');

describe('api type-check projects keep build info', () => {
  it('the typecheck script runs the TypeScript 7 compiler by its file, not the shared tsc name', () => {
    const manifest = JSON.parse(readFileSync(path.join(API_ROOT, 'package.json'), 'utf8'));
    expect(manifest.scripts.typecheck).toBe('node node_modules/typescript-native/bin/tsc --build tsconfig.tests.json');
    expect(manifest.devDependencies['typescript-native']).toMatch(/^npm:typescript@7\./);
  });

  it('the test project is incremental and writes its build info under .tsbuild', () => {
    expect(tests.compilerOptions?.incremental).toBe(true);
    expect(tests.compilerOptions?.tsBuildInfoFile).toBe('./.tsbuild/tests.tsbuildinfo');
  });

  it('the src project is composite and writes its build info under .tsbuild', () => {
    expect(src.compilerOptions?.composite).toBe(true);
    expect(src.compilerOptions?.tsBuildInfoFile).toBe('./.tsbuild/src.tsbuildinfo');
  });

  it('the test project still checks against the src project, and emits nothing', () => {
    expect(tests.references).toEqual([{ path: './tsconfig.src.json' }]);
    // Emit settings come from tsconfig.json (noEmit). Overriding them here would
    // write compiled test files next to the build info.
    expect(tests.compilerOptions ?? {}).not.toHaveProperty('noEmit');
    expect(tests.compilerOptions ?? {}).not.toHaveProperty('outDir');
  });

  it('.tsbuild is ignored by git, so build info is never committed', () => {
    const ignore = readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
    expect(ignore).toContain('.tsbuild/');
  });
});
