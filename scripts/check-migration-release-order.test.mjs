import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'check-migration-release-order.sh');
const tempRoots = [];

test.after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(repo, relativePath, contents) {
  const path = join(repo, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function commit(repo, message) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', message);
}

const EARLIER = '2027-01-01-100000-first-reset.sql';
const LATER = '2027-01-01-110000-second-reset.sql';

function initRepo(rows = [`${LATER}\t${EARLIER}\tthe second reset follows the first`]) {
  const repo = mkdtempSync(join(tmpdir(), 'migration-release-order-'));
  tempRoots.push(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Release Order Test');
  git(repo, 'config', 'user.email', 'release-order@example.com');
  write(repo, 'apps/api/migrations/2026-01-01-base.sql', 'SELECT 1;\n');
  write(repo, 'scripts/migration-release-order.tsv', `# later\tearlier\treason\n${rows.join('\n')}\n`);
  commit(repo, 'base');
  git(repo, 'tag', 'v1.0.0');
  return repo;
}

// A stand-in `gh` first on PATH, so no test reaches the network. By default it
// is not signed in; `releases` maps a tag to the "<isDraft> <isPrerelease>" the
// release view reports, and a tag with no entry has no release.
function ghStub({ authed = false, releases = {}, drainsStdin = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-release-order-gh-'));
  tempRoots.push(dir);
  const table = join(dir, 'releases');
  writeFileSync(table, Object.entries(releases).map(([tag, value]) => `${tag} ${value}\n`).join(''));
  const stub = join(dir, 'gh');
  writeFileSync(stub, [
    '#!/usr/bin/env bash',
    `echo "$*" >> ${JSON.stringify(join(dir, 'calls'))}`,
    ...(drainsStdin ? ['cat > /dev/null'] : []),
    'case "$1 $2" in',
    `  "auth status") ${authed ? 'exit 0' : 'echo "You are not logged into any GitHub hosts." >&2; exit 1'} ;;`,
    '  "release view")',
    `    value="$(awk -v t="$3" '$1 == t { $1 = ""; sub(/^ /, ""); print }' ${JSON.stringify(table)})"`,
    '    if [ -z "$value" ]; then echo "release not found" >&2; exit 1; fi',
    '    echo "$value" ;;',
    '  *) echo "unexpected gh call: $*" >&2; exit 2 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return { dir, calls: () => { try { return readFileSync(join(dir, 'calls'), 'utf8'); } catch { return ''; } } };
}

function run(repo, gh = ghStub()) {
  return spawnSync('bash', [script], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${gh.dir}:${process.env.PATH}` },
  });
}

/** Earlier migration, a stable tag on it, then the later migration. */
function releasedThenLater(tag = 'v1.1.0') {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'tag', tag);
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  return repo;
}

test('fails when the later migration a row names is not in the tree, so a rename cannot leave the row silently inactive', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  const res = run(repo);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /row 2/);
  assert.match(res.stderr, new RegExp(LATER));
  assert.match(res.stderr, /renamed/);
  assert.match(res.stderr, /update the row/);
});

test('fails when the earlier migration a row names is not in the tree', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later only');
  const res = run(repo);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /row 2/);
  assert.match(res.stderr, new RegExp(EARLIER));
  assert.match(res.stderr, /not in apps\/api\/migrations/);
  assert.match(res.stderr, /update the row/);
});

test('fails when both arrive before any release carries the earlier one', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  const res = run(repo);
  assert.equal(res.status, 1);
  assert.match(res.stderr, new RegExp(LATER));
  assert.match(res.stderr, new RegExp(EARLIER));
  assert.match(res.stderr, /must ship in a release after/);
  assert.match(res.stderr, /the second reset follows the first/);
});

test('a prerelease tag carrying the earlier migration does not count', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'tag', 'v1.1.0-rc.1');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  assert.equal(run(repo).status, 1);
});

test('passes once a release tag reachable from HEAD carries the earlier migration', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'tag', 'v1.1.0');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  const res = run(repo);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /v1\.1\.0/);
});

test('a release tag on another line of history does not count', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'switch', '-c', 'side');
  write(repo, 'side.txt', 'x\n');
  commit(repo, 'side');
  git(repo, 'tag', 'v1.1.0');
  git(repo, 'switch', 'main');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  assert.equal(run(repo).status, 1);
});

test('a malformed row fails closed', () => {
  const repo = initRepo([`${LATER}`]);
  const res = run(repo);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /malformed/);
});

test("the repository's own list names migrations that sort in the stated order", () => {
  const repoRoot = join(here, '..');
  // The list may be empty between releases; every row it has must sort in order.
  const rows = readFileSync(join(repoRoot, 'scripts/migration-release-order.tsv'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'));
  for (const row of rows) {
    const [later, earlier] = row.split('\t');
    assert.ok(earlier < later, `${earlier} must sort before ${later}`);
  }
});

test('a release tag that already carries the later migration too does not count', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'both');
  git(repo, 'tag', 'v1.1.0');
  write(repo, 'after.txt', 'x\n');
  commit(repo, 'after');
  const res = run(repo);
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /must ship in a release after/);
});

test('with gh signed in, a tag whose release is published counts', () => {
  const repo = releasedThenLater();
  const gh = ghStub({ authed: true, releases: { 'v1.1.0': 'false false' } });
  const res = run(repo, gh);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /shipped in v1\.1\.0/);
  assert.match(gh.calls(), /release view v1\.1\.0/);
});

test('with gh signed in, a tag whose release is still a draft does not count', () => {
  const repo = releasedThenLater();
  const res = run(repo, ghStub({ authed: true, releases: { 'v1.1.0': 'true false' } }));
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /must ship in a release after/);
  assert.match(res.stderr, /v1\.1\.0/);
});

test('with gh signed in, a tag with no release (a failed release run) does not count', () => {
  const repo = releasedThenLater();
  const res = run(repo, ghStub({ authed: true, releases: {} }));
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /must ship in a release after/);
});

test('with gh signed in, a tag whose release is marked a prerelease does not count', () => {
  const repo = releasedThenLater();
  const res = run(repo, ghStub({ authed: true, releases: { 'v1.1.0': 'false true' } }));
  assert.equal(res.status, 1, res.stdout);
});

test('with gh signed in, an older published release still counts when the newest tag is a draft', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'tag', 'v1.1.0');
  write(repo, 'more.txt', 'x\n');
  commit(repo, 'more');
  git(repo, 'tag', 'v1.2.0');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  const res = run(repo, ghStub({ authed: true, releases: { 'v1.1.0': 'false false', 'v1.2.0': 'true false' } }));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /shipped in v1\.1\.0/);
});

test('a gh that reads its standard input does not consume the tag or registry list', () => {
  const repo = initRepo();
  write(repo, `apps/api/migrations/${EARLIER}`, 'SELECT 2;\n');
  commit(repo, 'earlier');
  git(repo, 'tag', 'v1.1.0');
  write(repo, 'more.txt', 'x\n');
  commit(repo, 'more');
  git(repo, 'tag', 'v1.2.0');
  write(repo, `apps/api/migrations/${LATER}`, 'SELECT 3;\n');
  commit(repo, 'later');
  const res = run(repo, ghStub({ authed: true, drainsStdin: true, releases: { 'v1.1.0': 'false false', 'v1.2.0': 'true false' } }));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /shipped in v1\.1\.0/);
});

test('without a signed-in gh it warns that publication was not confirmed and falls back to the tag', () => {
  const repo = releasedThenLater();
  const res = run(repo, ghStub({ authed: false }));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /shipped in v1\.1\.0/);
  assert.match(res.stderr, /warning/i);
  assert.match(res.stderr, /not confirmed/);
});
