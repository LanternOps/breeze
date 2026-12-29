/**
 * The save service's fixed-id conversion entry takes no caller checks, so only
 * the saved filter conversion job may reach it (#13184 W2a, amendment 4).
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');
const ENTRY = 'createConvertedOrgDeviceGroup';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('the conversion entry of the device group save service', () => {
  const users = sourceFiles(SRC)
    .filter((path) => readFileSync(path, 'utf8').includes(ENTRY))
    .map((path) => relative(SRC, path).split('\\').join('/'))
    .sort();

  it('is used only by the conversion job and defined only in the save service', () => {
    expect(users).toEqual(['jobs/savedFilterConversion.ts', 'services/deviceGroupSave.ts']);
  });

  it('is imported by no route module', () => {
    expect(users.filter((path) => path.startsWith('routes/'))).toEqual([]);
  });
});
