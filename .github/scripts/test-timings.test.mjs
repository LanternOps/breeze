// W07a (#10751): the integration timing table is rebuilt from CI job logs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { TimingLogError, WARN_BELOW, buildTable, coverageOf, parseJobLog, refresh, shardOverhead, serializeTable, writeTable } from './test-timings.mjs';
import { processProfile, profileSummary } from './integration-profile.mjs';
import { STALE_BELOW, TIMINGS_PATH, integrationTestFiles, loadTimings } from './shard-partition.mjs';

const REPO_ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), '../..'));
const FIXTURES = join(REPO_ROOT, '.github/scripts/fixtures/test-timings');
// A real shard-2 job log from merge-group run 42519693144 (2026-11-08), raw
// API format with its ANSI colour codes, trimmed to its first four files.
const realLog = readFileSync(join(FIXTURES, 'shard-2-job-log.txt'), 'utf8');

const P = 'apps/api/src/__tests__/integration/';
const REAL = {
  // First file: reported 68.664 s plus the median per-file overhead of the
  // other three (wall − reported: 7.661, 4.560, 3.942 → 4.560). Its own wall
  // span would also count globalSetup's migrations.
  [`${P}wispGrantsRls.integration.test.ts`]: 73.2,
  // The rest: wall clock between consecutive file-completion lines, which
  // counts import and setup time the reporter's own duration leaves out.
  [`${P}aiOperatorIdentityOnboardingGate.integration.test.ts`]: 56.8,
  'apps/api/src/services/autopay/enrollmentService.integration.test.ts': 34.2,
  [`${P}remoteDesktopTerminalIntent.integration.test.ts`]: 56.0,
};

test('parses a real job log: wall-clock seconds per file, repo-relative keys', () => {
  assert.deepEqual(parseJobLog(realLog), { files: REAL, count: 4 });
});

test('parses the `gh run view --log` format (job and step prefixes, caret-escaped colours)', () => {
  const prefixed = realLog.split('\n').map(l => (l ? `Integration Tests (shard 2/16)\tUNKNOWN STEP\t${l}` : l)).join('\n')
    .replace(/\x1b/g, '^[');
  assert.match(prefixed, /\^\[\[32m✓/);
  assert.deepEqual(parseJobLog(prefixed), { files: REAL, count: 4 });
});

// Shard 1's real job log, trimmed to its step markers and two files per vitest
// step: it runs FOUR vitest sessions (integration, ee workspace, request-db-role,
// rls-coverage), and only the sharded integration step's files belong in the table.
const shard1Log = readFileSync(join(FIXTURES, 'shard-1-job-log.txt'), 'utf8');

test('reads only the sharded integration step of a job with several vitest steps', () => {
  assert.equal((shard1Log.replace(/\x1b\[[0-9;]*m/g, '').match(/Test Files/g) ?? []).length, 4);
  assert.deepEqual(parseJobLog(shard1Log), {
    // reported 50.794 + the other file's overhead (36.979 − 32.775); then the wall span.
    files: { [`${P}flowConversionSwitch.integration.test.ts`]: 55, [`${P}deviceCommandOfflineQueue.integration.test.ts`]: 37 },
    count: 2,
  });
  const noStep = shard1Log.replace(/test:integration --shard=/g, 'test:integration --other=');
  assert.throws(() => parseJobLog(noStep), e => e instanceof TimingLogError && /no `test:integration --shard` step/.test(e.message));
});

const pairedLog = readFileSync(join(FIXTURES, 'paired-job-log.txt'), 'utf8');

test('refresh reads both replay clocks and excludes live lines and follow-up steps', () => {
  const files = { 'apps/api/src/a.test.ts': 8, 'apps/api/src/b.test.ts': 8, 'apps/api/src/c.test.ts': 9, 'apps/api/src/d.test.ts': 15 };
  assert.deepEqual(parseJobLog(pairedLog), { count: 4, files });
  const runs = [{ id: 10, createdAt: '2026-12-08T12:00:00Z', jobs: [{ ...job(1, true), name: 'Integration Tests (shard 1/1)' }] }];
  const table = refresh({ gh: fakeGh({ runs, logs: { 1: pairedLog } }).gh, repo: 'o/r', runIds: [10], present: new Set(Object.keys(files)), log: () => {} });
  assert.deepEqual(table.files, files);
  const lines = writeTable(table, { present: Object.keys(files), out: 'unused', write() {} });
  assert.match(lines.join('\n'), /projected 32-shard/);
});

test('a missing, retried, overlapping or misassigned process rejects the pair', () => {
  assert.throws(() => parseJobLog(pairedLog.replace('integration-process-end integration-1-b', 'truncated')), /two complete/);
  assert.throws(() => parseJobLog(pairedLog.replace('src/d.test.ts', 'src/b.test.ts')), /reported twice/);
  assert.throws(() => parseJobLog(pairedLog.replace('shard=2/32', 'shard=4/32')), /consecutive odd\/even/);
  assert.throws(() => parseJobLog(pairedLog, { jobIndex: 2 }), /for this job/);
  const retried = pairedLog.replace(/^(.*Test Files  2 passed.*)$/m, '$1\n$1');
  assert.throws(() => parseJobLog(retried), /2 vitest summaries/);
});

test('stdout and slow-test lines that name a file are not file results', () => {
  assert.match(realLog, /stdout.*\| src\/__tests__\/integration\/wispGrantsRls/);
  assert.match(realLog.replace(/\x1b\[[0-9;]*m/g, ''), /Z {5,}✓ /);
  assert.equal(Object.keys(parseJobLog(realLog).files).length, 4);
});

test('a log that does not reconcile with its own summary is rejected', () => {
  const plain = realLog.replace(/\x1b\[[0-9;]*m/g, '');
  // Retried shard: two vitest runs in one step.
  assert.throws(() => parseJobLog(`${realLog}\n${realLog}`), e => e instanceof TimingLogError && /2 vitest summaries/.test(e.message));
  // The parser missed a file (or the reporter format changed).
  assert.throws(() => parseJobLog(plain.replace('Test Files  4 passed (4)', 'Test Files  5 passed (5)')),
    e => e instanceof TimingLogError && /4 file results but the summary counts 5/.test(e.message));
  assert.throws(() => parseJobLog(plain.replace(/ RUN {2}v/, ' XXX  v')), e => e instanceof TimingLogError && /RUN banner/.test(e.message));
  const twice = plain.replace(/(Z  ✓ src\/services\/autopay\/enrollmentService[^\n]*)/, '$1\n2026-11-08T20:25:41.0000000Z  ✓ src/__tests__/integration/wispGrantsRls.integration.test.ts (1 test) 5ms')
    .replace('Test Files  4 passed (4)', 'Test Files  5 passed (5)');
  assert.throws(() => parseJobLog(twice), e => e instanceof TimingLogError && /a file reported twice/.test(e.message));
  const backwards = plain.replace('2026-11-08T20:25:40.0112832Z  ✓ src/services/autopay', '2026-11-08T20:25:00.0000000Z  ✓ src/services/autopay');
  assert.throws(() => parseJobLog(backwards), e => e instanceof TimingLogError && /timestamps go backwards at src\/services\/autopay/.test(e.message));
});

const synth = lines => lines.map(([at, body]) => `2026-11-08T20:${at}Z ${body}`).join('\n');

test('a failed file (❯) is a file result too, so its log still reconciles', () => {
  // Shape from a real retried shard (run 42534887950, shard 4): the failed file's line.
  assert.deepEqual(parseJobLog(synth([['00:00.000', ' RUN  v4.1.12 /r/apps/api'],
    ['00:06.500', ' ❯ src/__tests__/integration/agentCommandRelayShards.integration.test.ts (7 tests | 1 failed) 6082ms'],
    ['00:06.600', '     × a second consumer for a shard another consumer holds refuses to start 1123ms'],
    ['00:07.000', ' Test Files  1 failed (1)']])).files, { 'apps/api/src/__tests__/integration/agentCommandRelayShards.integration.test.ts': 6.1 });
});

test('a one-file shard weighs its reported duration; a skipped file weighs its wall span', () => {
  assert.deepEqual(parseJobLog(synth([['00:00.000', ' RUN  v4.1.12 /r/apps/api'], ['01:00.000', ' ✓ src/a.integration.test.ts (2 tests) 12345ms'],
    ['01:01.000', ' Test Files  1 passed (1)']])), { files: { 'apps/api/src/a.integration.test.ts': 12.3 }, count: 1 });
  assert.deepEqual(parseJobLog(synth([['00:00.000', ' RUN  v4.1.12 /r/apps/api'], ['00:30.000', ' ✓ src/a.integration.test.ts (2 tests) 20000ms'],
    ['00:34.500', ' ↓ src/b.integration.test.ts (3 tests | 3 skipped)'], ['00:40.000', ' ✓ src/c.integration.test.ts (1 test) 5000ms'],
    ['00:41.000', ' Test Files  2 passed | 1 skipped (3)']])).files, {
    // overheads: b 4.5 − 0, c 5.5 − 5 → median (nearest rank, lower) 0.5
    'apps/api/src/a.integration.test.ts': 20.5, 'apps/api/src/b.integration.test.ts': 4.5, 'apps/api/src/c.integration.test.ts': 5.5,
  });
});

const step = (name, conclusion, start, end) => ({ name, conclusion, started_at: start, completed_at: end });
const job = (shard, extra) => ({
  id: shard, name: `Integration Tests (shard ${shard}/3)`, conclusion: 'success',
  steps: [
    step('Run integration tests', 'success', '2026-11-08T20:00:00Z', '2026-11-08T20:20:00Z'),
    step('Boot API once to apply built-in extension migrations (ee)', extra ? 'success' : 'skipped', '2026-11-08T20:20:00Z', extra ? '2026-11-08T20:20:30Z' : '2026-11-08T20:20:00Z'),
    step('Run RLS coverage contract test', extra ? 'success' : 'skipped', '2026-11-08T20:20:30Z', extra ? '2026-11-08T20:20:42Z' : '2026-11-08T20:20:30Z'),
    step('Teardown', 'success', '2026-11-08T20:20:42Z', '2026-11-08T20:20:48Z'),
  ],
});

test('shard overhead is the steps only that shard runs', () => {
  assert.deepEqual(shardOverhead([job(1, true), job(2, false), job(3, false)]), { 1: 42, 2: 42 });
  assert.deepEqual(shardOverhead([job(1, false), job(2, false), job(3, false)]), {});
});

const runOf = (id, createdAt, files, overhead = { 1: 60 }) => ({ id, createdAt, files, overhead });

test('per file p75 over runs, overhead median, files gone at HEAD dropped', () => {
  const a = 'apps/api/src/a.integration.test.ts';
  const b = 'apps/api/src/b.integration.test.ts';
  const gone = 'apps/api/src/gone.integration.test.ts';
  const runs = [
    runOf(3, '2026-11-08T03:00:00Z', { [a]: 10, [b]: 4.04, [gone]: 1 }, { 1: 70 }),
    runOf(1, '2026-11-08T01:00:00Z', { [a]: 20, [b]: 4 }, { 1: 50 }),
    runOf(2, '2026-11-08T02:00:00Z', { [a]: 30, [b]: 5, [gone]: 1 }, { 1: 60 }),
    runOf(4, '2026-11-08T04:00:00Z', { [a]: 40 }, { 1: 80 }),
  ];
  const table = buildTable(runs, { present: new Set([a, b]) });
  // Nearest-rank p75: a over [10,20,30,40] → 30; b over [4,4.04,5] → 5.
  assert.deepEqual(table, {
    schema: 1, generated: '2026-11-08T04:00:00Z', source: 'ci-job-logs', runs: [1, 2, 3, 4],
    files: { [a]: 30, [b]: 5 }, overhead: { 1: 60 },
  });
  assert.ok(loadTimings(serializeTable(table)), 'the output is a table the sequencer accepts');
});

test('the output is byte-stable for the same inputs, in any order', () => {
  const a = 'apps/api/src/a.integration.test.ts';
  const z = 'apps/api/src/z.integration.test.ts';
  const runs = [runOf(1, '2026-11-08T01:00:00Z', { [z]: 3, [a]: 2 }), runOf(2, '2026-11-08T02:00:00Z', { [a]: 1, [z]: 4 })];
  const present = new Set([a, z]);
  const text = serializeTable(buildTable(runs, { present }));
  assert.equal(serializeTable(buildTable([...runs].reverse(), { present })), text);
  assert.ok(text.indexOf(a) < text.indexOf(z), 'keys sorted');
  assert.ok(text.endsWith('}\n'));
});

// A fake `gh`: three shards of one run, each serving the real log's shape.
function fakeGh({ runs, logs }) {
  const calls = [];
  const gh = args => {
    calls.push(args.join(' '));
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify(runs.map(r => ({ databaseId: r.id, createdAt: r.createdAt })));
    const jobsPath = args.find(a => /\/actions\/runs\/\d+\/jobs/.test(a));
    if (args[0] === 'api' && jobsPath) {
      const id = Number(jobsPath.match(/runs\/(\d+)\//)[1]);
      return runs.find(r => r.id === id).jobs.map(j => JSON.stringify(j)).join('\n');
    }
    const runPath = args.find(a => /\/actions\/runs\/\d+$/.test(a));
    if (args[0] === 'api' && runPath) return `${runs.find(r => r.id === Number(runPath.match(/(\d+)$/)[1])).createdAt}\n`;
    const jobLog = args.at(-1).match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (args[0] === 'api' && jobLog) return logs[jobLog[1]];
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

test('refresh: picks fully-green runs, skips a run missing shards, builds the table', () => {
  const present = new Set(Object.keys(REAL));
  const jobsFor = (base, shards) => shards.map(s => ({ ...job(s, s === 1), id: base + s, name: `Integration Tests (shard ${s}/3)` }));
  const runs = [
    { id: 30, createdAt: '2026-11-08T03:00:00Z', jobs: jobsFor(300, [1, 2]) }, // docs-only entry: a shard missing
    { id: 20, createdAt: '2026-11-08T02:00:00Z', jobs: jobsFor(200, [1, 2, 3]) },
    { id: 10, createdAt: '2026-11-08T01:00:00Z', jobs: jobsFor(100, [1, 2, 3]) },
  ];
  const logs = Object.fromEntries([...runs.flatMap(r => r.jobs.map(j => [String(j.id), realLog]))]);
  const { gh, calls } = fakeGh({ runs, logs });
  const messages = [];
  const table = refresh({ gh, repo: 'o/r', runs: 2, present, log: m => messages.push(m) });
  assert.deepEqual(table.runs, [10, 20]);
  assert.deepEqual(table.files, REAL);
  assert.deepEqual(table.overhead, { 1: 42, 2: 42 });
  assert.ok(calls[0].startsWith('run list -R o/r --workflow CI --event merge_group --status success'), calls[0]);
  assert.match(messages.join('\n'), /run 30: skipped, integration shards 1,2 of 3/);
});

test('refresh: a run with any unparseable shard log is not a sample; a majority is fatal', () => {
  const present = new Set(Object.keys(REAL));
  const jobsFor = base => [1, 2, 3, 4].map(s => ({ ...job(s, s === 1), id: base + s, name: `Integration Tests (shard ${s}/4)` }));
  const runs = [
    { id: 20, createdAt: '2026-11-08T02:00:00Z', jobs: jobsFor(200) },
    { id: 10, createdAt: '2026-11-08T01:00:00Z', jobs: jobsFor(100) },
  ];
  // Run 20 has one retried (two-summary) shard; run 10 is clean.
  const logs = { 201: realLog, 202: realLog, 203: realLog, 204: `${realLog}\n${realLog}`, 101: realLog, 102: realLog, 103: realLog, 104: realLog };
  const messages = [];
  const table = refresh({ gh: fakeGh({ runs, logs }).gh, repo: 'o/r', runs: 1, present, log: m => messages.push(m) });
  assert.deepEqual(table.runs, [10], 'the partial run is skipped, the next clean one used');
  assert.deepEqual(table.files, REAL);
  assert.match(messages.join('\n'), /run 20 job 204 \(Integration Tests \(shard 4\/4\)\): skipped: 2 vitest summaries/);
  assert.match(messages.join('\n'), /run 20: skipped, 1 of 4 shard logs did not parse/);
  // Named explicitly, a partial run is an error, not a silent gap.
  assert.throws(() => refresh({ gh: fakeGh({ runs, logs }).gh, repo: 'o/r', runIds: [20], present, log: () => {} }),
    e => e instanceof TimingLogError && /run 20: 1 of 4 shard logs did not parse/.test(e.message));
  const badLogs = { ...logs, 102: 'garbage', 103: 'garbage', 104: 'garbage' };
  assert.throws(() => refresh({ gh: fakeGh({ runs, logs: badLogs }).gh, repo: 'o/r', runIds: [10], present, log: () => {} }),
    e => e instanceof TimingLogError && /3 of 4 shard logs did not parse; the reporter format may have changed/.test(e.message));
});

test('writeTable validates before it overwrites the committed table', () => {
  const present = Object.keys(REAL);
  const writes = [];
  const write = (path, text) => writes.push([path, text]);
  const table = buildTable([runOf(1, '2026-11-08T01:00:00Z', REAL)], { present: new Set(present) });
  // Nothing matched the suite: an empty table.
  const empty = buildTable([runOf(1, '2026-11-08T01:00:00Z', { 'apps/api/src/other.test.ts': 1 })], { present: new Set(present) });
  assert.throws(() => writeTable(empty, { present, out: 'x.json', write }), /empty or invalid; nothing written/);
  // Below STALE_BELOW (0.9): 4 of 5.
  assert.throws(() => writeTable(table, { present: [...present, 'apps/api/src/new.integration.test.ts'], out: 'x.json', write }),
    /covers only 4\/5 integration files; nothing written/);
  assert.equal(writes.length, 0);
  const lines = writeTable(table, { present, out: 'x.json', write, count: 2 });
  assert.deepEqual(writes, [['x.json', serializeTable(table)]]);
  assert.match(lines.join('\n'), /coverage 4\/4; projected 2-shard max\/mean/);
});

test('refresh: an explicit run without every shard green is an error', () => {
  const runs = [{ id: 10, createdAt: '2026-11-08T01:00:00Z', jobs: [{ ...job(1, true), name: 'Integration Tests (shard 1/2)' }] }];
  assert.throws(() => refresh({ gh: fakeGh({ runs, logs: {} }).gh, repo: 'o/r', runIds: [10], present: new Set(), log: () => {} }),
    e => e instanceof TimingLogError && /run 10/.test(e.message));
});

test('coverageOf counts the integration files that have a recorded timing', () => {
  const present = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
  const text = JSON.stringify({ schema: 1, generated: '2026-11-01T00:00:00Z', runs: [3, 1], files: { 'a.test.ts': 1, 'b.test.ts': 2, 'gone.test.ts': 3 }, overhead: {} });
  const c = coverageOf(text, present);
  assert.equal(c.known, 2);
  assert.equal(c.total, 4);
  assert.equal(c.ratio, 0.5);
  assert.deepEqual(c.missing, ['c.test.ts', 'd.test.ts']);
  assert.deepEqual(c.runs, [3, 1]);
  assert.equal(c.generated, '2026-11-01T00:00:00Z');
  assert.equal(c.staleBelow, STALE_BELOW);
  assert.equal(c.warnBelow, WARN_BELOW);
  assert.equal(coverageOf('not json', present), null);
});

test('the early-warning line sits between the 90% check and 95%', () => {
  assert.ok(WARN_BELOW > STALE_BELOW && WARN_BELOW <= 0.95, `WARN_BELOW=${WARN_BELOW}`);
});

test('the committed table is measurable with the same function the writer checks', () => {
  const present = integrationTestFiles(REPO_ROOT);
  const c = coverageOf(readFileSync(join(REPO_ROOT, TIMINGS_PATH), 'utf8'), present);
  assert.equal(c.total, present.length);
  assert.equal(c.known + c.missing.length, c.total);
});

test('weekly report workflow is read-only, fork-guarded and never writes', () => {
  const wf = readFileSync(join(REPO_ROOT, '.github/workflows/integration-timings-report.yml'), 'utf8');
  assert.match(wf, /^on:\n  schedule:\n    - cron: '[^']+'\n  workflow_dispatch:/m);
  assert.match(wf, /^permissions:\n  contents: read\n  actions: read\n(?!\s+\S+: )/m);
  assert.match(wf, /github\.repository == 'LanternOps\/breeze'/);
  assert.match(wf, /timeout-minutes: \d+/);
  assert.match(wf, /persist-credentials: false/);
  assert.match(wf, /test-timings\.mjs coverage/);
  assert.match(wf, /test-timings\.mjs refresh/);
  assert.match(wf, /GITHUB_STEP_SUMMARY/);
  assert.match(wf, /--profile "\$RUNNER_TEMP\/refreshed\/profile\.json"/);
  assert.match(wf, /refreshed\/\*\.json/);
  assert.match(wf, /actions\/upload-artifact@[0-9a-f]{40}/);
  // The maintainer's `git commit` is printed into the summary by an echo; nothing else may write.
  const executed = wf.split('\n').filter(l => !/^\s*echo\b/.test(l)).join('\n');
  assert.doesNotMatch(executed, /git (push|commit|add)|gh pr (create|merge)|gh api -X (POST|PUT|PATCH|DELETE)/);
  assert.doesNotMatch(wf, /contents: write|pull-requests: write|git push/);
  for (const m of wf.matchAll(/uses: (\S+)@(\S+)/g)) assert.match(m[2], /^[0-9a-f]{40}$/, `${m[1]} is not SHA-pinned`);
});

test('lint runs this suite', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const lint = ci.match(/^  lint:\n([\s\S]*?)(?=^  [a-z][\w-]*:\n)/m)?.[1];
  assert.ok(lint, 'lint job not found');
  assert.match(lint, /^        run: node --test --test-timeout=\d+ \.github\/scripts\/test-timings\.test\.mjs$/m);
});

test('optional weekly profiles reuse the clean pair logs without changing partition weights', () => {
  const createdAt = '2026-12-08T12:00:00Z';
  const jobs = [
    { id: 1, name: 'Integration Tests (shard 1/1)', conclusion: 'success', head_sha: 'c'.repeat(40), run_attempt: 1,
      created_at: createdAt, started_at: '2026-12-08T12:00:06Z', completed_at: '2026-12-08T12:00:40Z' },
    { id: 2, name: 'Detect Code Changes' },
    { id: 3, name: 'CI Success', conclusion: 'success', completed_at: '2026-12-08T12:00:45Z' },
  ];
  const record = { schema: 1, attempt: 1, resetMs: 124, resets: 4, catalogMs: 21, snapshots: 2, importMs: 13, testsMs: 401, durationMs: 608 };
  const log = pairedLog.replace(/^(\S+) integration-process-end (.+)$/gm, (line, stamp, label) =>
    `${stamp} [1796731225250]  Tests  2 passed | 1 skipped (3)\n${stamp} [1796731225300] integration-profile: ${JSON.stringify({ ...record, label, extra: 'ignored' })}\n${line}`);
  const runs = [{ id: 101, createdAt, jobs }];
  const logs = { 1: log, 2: 'queue-thin: mode=full reason=gate:base_too_old gate_run=1234 waited_s=4' };
  const { gh, calls } = fakeGh({ runs, logs });
  const options = { gh, repo: 'o/r', runs: 1, present: new Set(Object.keys(parseJobLog(pairedLog).files)), log: () => {} };
  const baseline = refresh(options);
  assert.equal(calls.filter(c => c.includes('/jobs/2/logs')).length, 0);
  const profiles = [];
  assert.deepEqual(refresh({ ...options, onProfile: p => profiles.push(p) }), baseline);
  assert.equal(calls.filter(c => c.includes('/jobs/1/logs')).length, 2);
  assert.equal(profiles.length, 1);
  const [profile] = profiles;
  assert.equal(profile.sha, 'c'.repeat(40));
  assert.equal(profile.fileCount, 4);
  assert.deepEqual(profile.tests, { passed: 4, total: 6 });
  assert.match(profile.filesDigest, /^[a-f0-9]{64}$/);
  assert.equal(profile.ciSuccessSeconds, 45);
  assert.equal(profile.runnerSeconds, 34);
  assert.equal(profile.shards[0].waitSeconds, 6);
  assert.deepEqual(profile.shards[0].processes.map(p => [p.shard, p.resetMs, p.catalogMs]), [[1, 124, 21], [2, 124, 21]]);
  assert.deepEqual(profile.selection, { mode: 'full', reason: 'gate:base_too_old' });
  assert.doesNotMatch(JSON.stringify(profile), /ignored/);
  assert.match(profileSummary(profiles), /45 \| 6 \| 34 \| 34 \| 2 \| 124 \| 21 \| 13 \| 401/);

  logs[1] = log.replace('"resetMs":124', '"resetMs":-3').replace('"label":"integration-1-b"', '"label":"wrong"');
  logs[2] = 'queue-thin: mode=thin reason=|injected gate_run=123';
  jobs[0].started_at = null;
  assert.deepEqual(refresh({ ...options, onProfile: p => profiles.push(p) }), baseline);
  assert.equal(profiles[1].selection, null);
  assert.equal(profiles[1].runnerSeconds, null);
  assert.deepEqual(profiles[1].shards[0].processes, [null, null]);
  assert.match(profileSummary(profiles.slice(1)), /45 \| — \| — \| — \| 0 \| — \| — \| — \| —/);
});

test('profile parser ignores absent, malformed, ambiguous and retried measurements', () => {
  const record = { schema: 1, attempt: 1, label: 'job-a', resetMs: null, resets: null, catalogMs: null, snapshots: null, importMs: 13, testsMs: 401, durationMs: 608 };
  const line = (data = record) => ({ body: 'integration-profile: ' + JSON.stringify(data) });
  const parse = (...lines) => processProfile({ label: 'job-a', shard: 1, lines });
  assert.equal(parse(), null);
  assert.equal(parse(line(), line()), null);
  assert.equal(parse({ body: 'integration-profile: {' }), null);
  assert.equal(parse(line({ ...record, attempt: 2 })), null);
  assert.equal(parse(line()).testsMs, 401);
  assert.equal(parse(line()).resetMs, null);
});
