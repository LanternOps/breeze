import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { tempDir } from './test-temp.mjs';

let earlier;
test('a test can make a temp folder and fill it', () => {
  earlier = tempDir('self');
  writeFileSync(join(earlier, 'left.json'), '{}');
});

test('it is gone as soon as that test has ended', () => {
  assert.ok(earlier, 'run together with the test above');
  assert.equal(existsSync(earlier), false);
});

test('no test here makes a temp folder of its own', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const own = readdirSync(here).filter((f) => f.endsWith('.test.mjs') && f !== 'test-temp.test.mjs' && readFileSync(join(here, f), 'utf8').includes('mkdtemp'));
  assert.deepEqual(own, []);
});
