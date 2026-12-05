/**
 * Device group targets are judged in one place: `services/deviceGroupTargetJudge.ts`,
 * which reads a group's current rules and follows the groups they reference.
 * A group's stored field list alone does not decide whether it may select
 * execution targets, so no production file may classify groups from that
 * list on its own.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const apiSrc = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(apiSrc, '..', '..', '..');

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'testUtils' || entry.name === 'node_modules') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = [...productionFiles(apiSrc), ...productionFiles(join(repoRoot, 'ee'))];
const rel = (path: string) => relative(repoRoot, path);
const filesMatching = (pattern: RegExp) => files.filter((path) => pattern.test(readFileSync(path, 'utf8'))).map(rel).sort();

describe('device group target judging', () => {
  it('scans the API sources', () => {
    expect(files.map(rel)).toContain('apps/api/src/services/deviceGroupTargetJudge.ts');
  });

  it('no production file imports or calls the stored-field-list partition', () => {
    expect(filesMatching(/\bpartitionGroupsByExecutionFieldProvenance\b/)).toEqual([]);
  });

  it('only the judge and the inline-filter check classify fields as execution-refused', () => {
    expect(filesMatching(/\bgetExecutionRefusedFieldsUsed\s*\(/)).toEqual([
      'apps/api/src/services/deviceGroupTargetJudge.ts',
      'apps/api/src/services/executionTargetGating.ts',
      'apps/api/src/services/filterEngine.ts',
    ]);
  });
});
