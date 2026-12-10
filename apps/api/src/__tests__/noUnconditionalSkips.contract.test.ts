/**
 * No unconditional skips in API tests (#13738).
 *
 * A bare `it.skip(` / `test.skip(` / `describe.skip(` never runs again, so it
 * stops guarding the route it names while still looking like coverage. Write
 * `it.skipIf(<condition>)` with the condition that makes the test unrunnable
 * (no database, no binary on PATH), fix the test, or delete it.
 *
 * Conditional aliases such as `const describeIf = hasDatabase ? describe : describe.skip`
 * are not calls and are not flagged.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** May only shrink: an entry with no remaining skip fails the test, so delete it. */
const ALLOWED = new Set([
  // Router retired by #13345; these go with it.
  'src/routes/plugins.test.ts',
]);

const BARE_SKIP = /\b(?:it|test|describe)\.skip\s*\(/;

function bareSkips(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const entry of readdirSync(join(apiRoot, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.ts')) continue;
    const path = join(entry.parentPath, entry.name);
    const lines = readFileSync(path, 'utf8').split('\n');
    const hits = lines.flatMap((line, i) => (BARE_SKIP.test(line) && !/^\s*(\/\/|\*)/.test(line) ? [i + 1] : []));
    if (hits.length) found.set(relative(apiRoot, path).split(sep).join('/'), hits);
  }
  return found;
}

describe('API tests carry no unconditional skips', () => {
  const found = bareSkips();

  it('no file outside the allowlist has a bare .skip(', () => {
    const offenders = [...found].filter(([file]) => !ALLOWED.has(file)).map(([file, lines]) => `${file}:${lines.join(',')}`);
    expect(offenders, 'use skipIf(<condition>), fix the test, or delete it').toEqual([]);
  });

  it('every allowlist entry still has a skip', () => {
    expect([...ALLOWED].filter((file) => !found.has(file))).toEqual([]);
  });
});
