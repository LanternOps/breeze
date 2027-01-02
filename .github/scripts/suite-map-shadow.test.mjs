import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUITE_MAP_PATH } from './integration-suites.mjs';
import { createIO, selectionContext, workflowJobs } from './queue-selection.mjs';
import { report } from './suite-map-shadow.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const io = createIO({ cwd: root });
const workflow = io.read('.github/workflows/ci.yml');
const testPath = 'apps/api/src/__tests__/integration/deviceSave.integration.test.ts';
const source = 'apps/api/src/services/orgGroupEvaluation.ts';
const before = 'suite device tests apps/api/src/__tests__/integration/device*\n# imports\n';
const line = 'suite device sources ' + source + '\n';
const after = before + line;
const base = '1'.repeat(40);
const head = '2'.repeat(40);
const modified = ':100644 100644 ' + base + ' ' + head + ' M';

// Use the real classifier, workflow and map parser. Only Git's two trees vary.
function replay({ map = after, paths = [testPath], event = 'pull_request', observed,
  status = modified, sourceMode = '100644', mapStatus = modified } = {}) {
  const git = ([command, arg]) => {
    if (command === 'diff') return [mapStatus, SUITE_MAP_PATH, ...paths.flatMap(path => [status, path]), ''].join('\0');
    if (command === 'show') return arg === base + ':' + SUITE_MAP_PATH ? before : map;
    if (command === 'ls-tree') return sourceMode ? sourceMode + ' blob ' + head + '\t' + source + '\0' : '';
    throw Error(command);
  };
  return report({ io: { ...io, git }, event, base, head, observed });
}

// Run the workflow step with a local PR file list, including the count from
// the event payload. The digest must agree with the Node comparator.
function listedPaths(paths, count = paths.length) {
  const script = workflowJobs(workflow).changes.body.split('        id: suites\n')[1]
    .split('        run: |\n')[1].split('        env:')[0];
  const dir = mkdtempSync(join(tmpdir(), 'map-files-'));
  const output = join(dir, 'output');
  try {
    execFileSync('bash', ['-c', 'gh() { printf "%s\\n" "$FILES"; }\n' + script], {
      cwd: root, env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, PR_NUMBER: '1', GITHUB_REPOSITORY: 'owner/repo',
        PR_FILE_COUNT: String(count), FILES: paths.join('\n') }, stdio: 'pipe',
    });
    const text = readFileSync(output, 'utf8');
    assert.match(text, /^integration_suites=all$/m);
    return text.match(/^suite_map_paths_sha256=([a-f0-9]{64})$/m)?.[1];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a literal source registration compares area jobs only, on PRs and in the queue', () => {
  for (const event of ['pull_request', 'merge_group']) {
    const paths = [testPath, 'docs/change.md'];
    const flags = selectionContext(io, workflow).classify([SUITE_MAP_PATH, ...paths], event === 'pull_request');
    if (event === 'pull_request') flags.suite_map_paths_sha256 = listedPaths([...paths, SUITE_MAP_PATH]);
    const result = replay({ paths, event, observed: JSON.stringify(flags) });
    assert.equal(result.reason, 'candidate');
    assert.equal(result.registrations, 1);
    assert.deepEqual(result.areas, ['web', 'portal', 'addins', 'm365', 'rust', 'agent_code']);
    assert.deepEqual(result.jobs, [
      'agent-windows-manifest-guard', 'build-agent', 'build-m365-communications-executor',
      'build-m365-graph-actions-executor', 'build-m365-graph-read-executor', 'build-portal',
      'build-web', 'lint-agent', 'rust-check', 'test-agent', 'test-agent-race', 'test-agent-windows',
      'test-excel-addin', 'test-m365-communications-executor', 'test-m365-graph-actions-executor',
      'test-m365-graph-read-executor', 'test-office-addin-core', 'test-outlook-addin', 'test-portal',
      'test-powerpoint-addin', 'test-web', 'test-word-addin', 'windows-runtime-smoke',
    ]);
    for (const change of [{ api: 'false' }, { thin_skip: ',test-agent,' }]) {
      assert.equal(replay({ paths, event, observed: JSON.stringify({ ...flags, ...change }) }).reason, 'baseline_mismatch');
    }
  }
});

test('equal area flags cannot mask PR-only files or missing path evidence', () => {
  const files = [testPath, SUITE_MAP_PATH];
  const { classify } = selectionContext(io, workflow);
  const flags = classify(files, true);
  for (const extra of ['apps/web/src/App.tsx', '.github/scripts/prepare-integration.sh']) {
    const pr = [...files, extra];
    assert.deepEqual(classify(pr, true), flags);
    const digest = listedPaths(pr);
    assert.match(digest, /^[a-f0-9]{64}$/);
    const observed = JSON.stringify({ ...flags, suite_map_paths_sha256: digest });
    assert.equal(replay({ observed }).reason, 'paths_mismatch', extra);
  }
  assert.equal(listedPaths(files, 1), undefined);
  assert.equal(listedPaths([...files, ...Array(2998).fill('a.ts')]), undefined);
  assert.equal(replay({ observed: JSON.stringify(flags) }).reason, 'paths_mismatch');
  assert.match(workflow, /suite_map_paths_sha256: \$\{\{ steps\.suites\.outputs\.suite_map_paths_sha256 \}\}/);
});

test('the other paths retain direct jobs and cross-area readers', () => {
  for (const [path, area, job] of [
    ['apps/web/src/components/Device.tsx', 'web', 'test-web'],
    ['apps/api/src/services/filterEngine.ts', 'web', 'test-web'],
    ['apps/api/src/routes/portal/tickets.ts', 'portal', 'test-portal'],
    ['apps/api/src/routes/agentWs.ts', 'agent_code', 'test-agent'],
  ]) {
    const result = replay({ paths: [testPath, path] });
    assert.equal(result.reason, 'candidate', path);
    assert.ok(!result.areas.includes(area) && !result.jobs.includes(job), path);
  }
});

test('map replacements, reordered or edited rules, new suites, globs and unusable sources yield no omissions', () => {
  for (const map of [before, '', line, after.replace('# imports', '# edited'), after + line,
    after.replace('device sources', 'other sources'), after.replace('sources', 'tests'),
    after.replace(source, 'apps/api/src/*'), after.replace(source, testPath),
    after.replace(source, 'apps/api/src/../outside.ts'), after + 'malformed\n',
    after.replace('device tests', 'other tests'), after.split('\n').reverse().join('\n')]) {
    assert.deepEqual(replay({ map }).jobs, [], map);
  }
  for (const sourceMode of ['', '120000', '160000']) assert.equal(replay({ sourceMode }).reason, 'missing_source');
  assert.equal(replay({ mapStatus: modified.replace(':100644', ':000000') }).reason, 'map_replaced');
});

test('unsupported paths, no evidence, deletions, renames, mode changes and failed reads cannot suggest skips', () => {
  for (const path of ['.github/workflows/ci.yml', '.github/scripts/classify-pr-paths.sh', '.github/scripts/other',
    'package.json', 'unknown/path', 'apps/api/src/x\nnew-path.ts']) {
    assert.equal(replay({ paths: [testPath, path] }).reason, 'other_input', path);
  }
  for (const options of [{ paths: [] }, { paths: [source] }, { event: 'schedule' },
    { observed: '{}' }, { observed: 'invalid' }, { observed: 'null' }, { observed: '' },
    { status: modified.replace(' M', ' D') }, { status: modified.replace(' M', ' R100') },
    { status: modified.replace(' 100644', ' 100755') }]) {
    assert.deepEqual(replay(options).jobs, []);
  }
  assert.equal(report({ event: 'pull_request', base, head, io: { git() { throw Error('no base'); } } }).reason, 'unavailable');
});

test('two disconnected shallow trees suffice, even when the registered source is unchanged', t => {
  const dir = mkdtempSync(join(tmpdir(), 'map-shadow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  git('init', '-q');
  write(SUITE_MAP_PATH, before);
  write(source, 'export const ok = true;');
  git('add', '.');
  git('commit', '-qm', 'base');
  const parent = git('rev-parse', 'HEAD');
  write(SUITE_MAP_PATH, after);
  write(testPath, "import '../../services/orgGroupEvaluation';");
  git('add', '.');
  git('commit', '-qm', 'head');
  const shallow = join(dir, 'shallow');
  git('clone', '--no-local', '--depth=1', '-q', '.', shallow);
  git('-C', shallow, 'fetch', '--depth=1', '-q', 'origin', parent);
  assert.equal(git('-C', shallow, 'rev-list', '--count', 'HEAD'), '1');
  const result = report({ event: 'merge_group', base: parent, head: 'HEAD', io: { ...io, git: createIO({ cwd: shallow }).git } });
  assert.equal(result.reason, 'candidate');
});

test('the CLI logs only, and only API shard one runs it as a bounded advisory step', t => {
  const jobs = workflowJobs(workflow);
  const block = jobs['test-api'].body.match(/^      - name: Suite map area comparison \(shadow\)\n([\s\S]*?)(?=^      - name:)/m)?.[1];
  assert.match(block, /if: matrix.shard == 1 && \(github.event_name == 'pull_request' \|\| github.event_name == 'merge_group'\)/);
  assert.match(block, /continue-on-error: true\n        timeout-minutes: 1/);
  assert.match(block, /SUITE_MAP_OBSERVED: \$\{\{ toJSON\(needs.changes.outputs\) \}\}/);
  assert.match(block, /run: node .github\/scripts\/suite-map-shadow.mjs "\$GITHUB_EVENT_NAME" "\$CI_BASE_SHA" HEAD/);
  assert.doesNotMatch(block, /GITHUB_OUTPUT|GITHUB_ENV|^ +id:/m);
  assert.equal(workflow.split('suite-map-shadow.mjs').length, 2);
  assert.match(jobs.lint.body, /node --test --test-timeout=300000 .github\/scripts\/suite-map-shadow.test.mjs/);
  const dir = mkdtempSync(join(tmpdir(), 'map-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  writeFileSync(output, 'unchanged');
  const stdout = execFileSync(process.execPath, ['.github/scripts/suite-map-shadow.mjs', 'pull_request', '', 'HEAD'],
    { cwd: root, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_ENV: output }, encoding: 'utf8' });
  assert.equal(stdout, 'suite-map-shadow: reason=invalid_input registrations=0 areas=- would_skip=-\n');
  assert.equal(readFileSync(output, 'utf8'), 'unchanged');
});
