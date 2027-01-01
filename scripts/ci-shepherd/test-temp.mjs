// Temp folders for the tests here. A folder belongs to the test that made it
// and goes when that test ends, so a run stopped early leaves only the running
// test's folders (#14825). Make it inside a test, never at module level.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'node:test';

const temps = [];
afterEach(() => temps.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

export function tempDir(name) {
  const dir = mkdtempSync(join(tmpdir(), `ci-shepherd-${name}-`));
  temps.push(dir);
  return dir;
}
