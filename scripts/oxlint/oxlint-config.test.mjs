import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const folders = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['lint:oxlint']?.split(' ').slice(1) ?? [];
const bannedImport = "import { zValidator } from '@hono/zod-validator'; export const x = zValidator;\n";
const sqlstateRead = "export const y = (e: { code?: string }) => e.code === '23505';\n";

// Run the installed Oxlint with the real config and plugin on planted files.
function lint(files) {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-config-'));
  try {
    for (const path of ['.oxlintrc.json', 'scripts/oxlint']) cpSync(join(root, path), join(dir, path), { recursive: true });
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), source);
    }
    const { status, stdout, stderr } = spawnSync(process.execPath,
      [join(root, 'node_modules/oxlint/bin/oxlint'), '--format=json', ...Object.keys(files)], { cwd: dir, encoding: 'utf8' });
    assert.match(stdout, /^\{/, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.number_of_files, Object.keys(files).length);
    return { status, findings: report.diagnostics.map(d => `${d.filename} ${d.code}`).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('bans the direct validator import', () => {
  assert.deepEqual(lint({ 'apps/api/src/a.ts': bannedImport }),
    { status: 1, findings: ['apps/api/src/a.ts eslint(no-restricted-imports)'] });
});

test('bans direct SQLSTATE reads in every linted folder', () => {
  const paths = folders.map(folder => `${folder}/a.ts`);
  assert.deepEqual(lint(Object.fromEntries(paths.map(path => [path, sqlstateRead]))),
    { status: 1, findings: paths.map(path => `${path} breeze(no-direct-sqlstate)`).sort() });
});

test('exempts only the listed files', () => {
  assert.deepEqual(lint({
    'apps/api/src/a.test.ts': bannedImport,
    'apps/api/src/lib/validation.ts': bannedImport,
    'apps/api/src/lib/a.ts': bannedImport,
    'apps/web/src/a.ts': bannedImport,
    'packages/shared/src/utils/pgErrors.ts': sqlstateRead,
    'packages/shared/src/utils/a.ts': sqlstateRead,
  }), { status: 1, findings: [
    'apps/api/src/lib/a.ts eslint(no-restricted-imports)',
    'packages/shared/src/utils/a.ts breeze(no-direct-sqlstate)',
  ] });
});

test('honours a suppression comment', () => {
  assert.deepEqual(lint({ 'apps/api/src/a.ts': `// oxlint-disable-next-line breeze/no-direct-sqlstate\n${sqlstateRead}` }),
    { status: 0, findings: [] });
});

// Oxlint exits 0 for a folder that does not exist.
test('every linted folder exists', () => {
  assert.equal(folders.length, 8);
  for (const folder of folders) assert.ok(existsSync(join(root, folder)), folder);
});
