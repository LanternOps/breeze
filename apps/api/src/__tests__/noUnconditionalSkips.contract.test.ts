/**
 * No unconditional skips in API tests (#13738).
 *
 * A bare `it.skip(` / `test.skip(` / `describe.skip(` never runs again, so it
 * stops guarding the route it names while still looking like coverage. Write
 * `it.skipIf(<condition>)` with the condition that makes the test unrunnable
 * (no database, no binary on PATH), fix the test, or delete it.
 *
 * Flagged: `it|test|describe` with `.skip` anywhere in the chain (`it.skip.each`,
 * `it.concurrent.skip`, `const skipDb = it.skip`), and `xit` / `xtest` / `xdescribe`.
 * Not flagged: `skipIf` / `runIf`, and a ternary alias such as
 * `const describeIf = hasDatabase ? describe : describe.skip`.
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
  // Cancel-path cases written ahead of the human cancel route (P3-5, see #9979).
  'src/__tests__/integration/aiOperatorIdentityGate.integration.test.ts',
  'src/__tests__/integration/aiOperatorIdentityOffboardingE2E.integration.test.ts',
  'src/__tests__/integration/aiOperatorIdentityOnboardingGate.integration.test.ts',
]);

const SKIP = /\b(?:it|test|describe)(?:\.\w+)*\.skip\b|\bx(?:it|test|describe)\s*\(/;
const TERNARY_ALIAS = /\?[^:]*:\s*(?:it|test|describe)\.skip\s*[;,)]/;

function isBareSkip(line: string): boolean {
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return false;
  const code = line.replace(/\s\/\/.*$/, '');
  return SKIP.test(code) && !TERNARY_ALIAS.test(code);
}

function bareSkips(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const entry of readdirSync(join(apiRoot, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:test|spec)\.tsx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const lines = readFileSync(path, 'utf8').split('\n');
    const hits = lines.flatMap((line, i) => (isBareSkip(line) ? [i + 1] : []));
    if (hits.length) found.set(relative(apiRoot, path).split(sep).join('/'), hits);
  }
  return found;
}

describe('API tests carry no unconditional skips', () => {
  const found = bareSkips();

  it('no file outside the allowlist has an unconditional skip', () => {
    const offenders = [...found].filter(([file]) => !ALLOWED.has(file)).map(([file, lines]) => `${file}:${lines.join(',')}`);
    expect(offenders, 'use skipIf(<condition>), fix the test, or delete it').toEqual([]);
  });

  it('every allowlist entry still has a skip', () => {
    expect([...ALLOWED].filter((file) => !found.has(file))).toEqual([]);
  });
});
