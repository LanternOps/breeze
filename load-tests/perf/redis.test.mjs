// #13655 — Redis (or Valkey) CPU, memory and commandstats: kpi.mjs and cli.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildKpiRecord } from './kpi.mjs';
import { REDIS_COMMANDS_HEADER, REDIS_HEADER, parseSamplesCsv } from './cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');
const FX = path.join(HERE, 'fixtures');
const fxPath = (name) => path.join(FX, name);
const readJson = (name) => JSON.parse(readFileSync(fxPath(name), 'utf8'));
const readSamples = (name) => parseSamplesCsv(readFileSync(fxPath(name), 'utf8'), name);

const HARDWARE = { cpuModel: 'Fixture CPU @ 3.00GHz', cpus: 8, memGiB: 31, kernel: '6.8.0-fixture', dockerVersion: '27.0.0' };
const STACK = { profile: 'wt-stack-dev', role: 'all', admissionMode: 'observe', e2eMode: true };

// Same clock as fixtures/samples.csv: every 10 s from 03:19:00 to 03:41:00. The
// window (03:20:05 to 03:40:05, 4000 agent-minutes) spans exactly 120 steps.
const TIMES = readSamples('samples.csv').map((s) => s.ts);

function redisRows({ engine = 'redis-8.12.0', cpuAt = (i) => 10 + i * 0.5 } = {}) {
  return TIMES.map((ts, i) => ({
    ts,
    engine,
    cpuSeconds: cpuAt(i),
    usedMemory: 1_000_000 + i * 1000,
    usedMemoryRss: 2_000_000 + i * 2000,
    maxmemory: 268435456,
    scrapeOk: true,
  }));
}

function commandRows() {
  return TIMES.flatMap((ts, i) => [
    { ts, command: 'evalsha', calls: 100 * i, usec: 5000 * i },
    { ts, command: 'get', calls: 300 * i, usec: 600 * i },
  ]);
}

function build(over = {}) {
  return buildKpiRecord({
    report: readJson('agentsim-report.json'),
    samples: readSamples('samples.csv'),
    idle: readSamples('idle.csv'),
    hardware: HARDWARE,
    stack: STACK,
    gitSha: '0123456789abcdef0123456789abcdef01234567',
    profile: 'nightly-200',
    measuredAt: '2026-10-13T03:45:00Z',
    ...over,
  });
}

const near = (a, b) => Math.abs(a - b) < 1e-6;

test('redis CPU, memory and commands are reduced over the window, commands ranked by server time', () => {
  const rec = build({ redis: redisRows({ engine: 'valkey-9.2.1' }), redisCommands: commandRows() });
  const r = rec.kpis.redis;
  assert.equal(r.engine, 'valkey-9.2.1');
  // 0.5 CPU-s per 10 s step × 120 steps = 60 s over 4000 agent-minutes.
  assert.ok(near(r.cpuMsPerAgentMin, 15));
  // Last sample inside the window is 03:40:00, index 126.
  assert.equal(r.usedMemoryMaxBytes, 1_126_000);
  assert.equal(r.usedMemoryRssMaxBytes, 2_252_000);
  assert.equal(r.maxmemoryBytes, 268435456);
  assert.ok(near(r.callsPerAgentMin, 12));
  assert.deepEqual(Object.keys(r.commands), ['evalsha', 'get']);
  assert.ok(near(r.commands.evalsha.callsPerAgentMin, 3));
  assert.ok(near(r.commands.evalsha.usecPerCall, 50));
  assert.ok(near(r.commands.get.callsPerAgentMin, 9));
  assert.ok(near(r.commands.get.usecPerCall, 2));
  assert.deepEqual(rec.notes, []);
});

test('only 15 commands are listed; callsPerAgentMin counts them all', () => {
  const commands = TIMES.flatMap((ts, i) => Array.from({ length: 20 }, (_, k) => ({ ts, command: `c${k}`, calls: i, usec: i * (k + 1) })));
  const r = build({ redis: redisRows(), redisCommands: commands }).kpis.redis;
  assert.equal(Object.keys(r.commands).length, 15);
  assert.equal(Object.keys(r.commands)[0], 'c19');
  assert.ok(near(r.callsPerAgentMin, (20 * 120) / 4000));
});

test('without commandstats rows the summary has CPU and memory only', () => {
  const r = build({ redis: redisRows() }).kpis.redis;
  assert.ok(near(r.cpuMsPerAgentMin, 15));
  assert.equal('commands' in r, false);
  assert.equal('callsPerAgentMin' in r, false);
});

test('a Redis restart or a gap drops the summary with a note; the run stays valid', () => {
  const restart = build({ redis: redisRows({ cpuAt: (i) => (i === 60 ? 1 : 10 + i * 0.5) }) });
  assert.equal('redis' in restart.kpis, false);
  assert.match(restart.notes.join('\n'), /^redis omitted: cpuSeconds decreased inside the window/m);

  const gap = redisRows().map((s, i) => (i >= 50 && i <= 55 ? { ...s, cpuSeconds: Number.NaN, scrapeOk: false } : s));
  // A commands problem is not noted on top of Redis itself being omitted.
  const rec = build({ redis: gap, redisCommandsNote: 'c.csv was not written' });
  assert.equal('redis' in rec.kpis, false);
  assert.deepEqual(rec.notes.filter((n) => n.startsWith('redis')).length, 1);
  assert.match(rec.notes.join('\n'), /^redis omitted: no good sample for 70 s inside the window .*Redis was not observed/m);

  const none = build({ redis: [] });
  assert.match(none.notes.join('\n'), /^redis omitted: no Redis rows were sampled$/m);
});

test('a commandstats reset drops only commands; CPU and memory stay', () => {
  const reset = commandRows().map((c, i) => (i === 100 ? { ...c, calls: 0, usec: 0 } : c));
  const rec = build({ redis: redisRows(), redisCommands: reset });
  assert.ok(near(rec.kpis.redis.cpuMsPerAgentMin, 15));
  assert.equal('commands' in rec.kpis.redis, false);
  assert.match(rec.notes.join('\n'), /^redis\.commands omitted: evalsha decreased inside the window \(counter reset or restart\)/m);

  const empty = build({ redis: redisRows(), redisCommands: [] });
  assert.ok(near(empty.kpis.redis.cpuMsPerAgentMin, 15));
  assert.match(empty.notes.join('\n'), /^redis\.commands omitted: no commandstats rows/m);
});

// --- cli.mjs build

const tmp = () => mkdtempSync(path.join(tmpdir(), 'perf-redis-'));

function cliBuild(dir, extra) {
  writeFileSync(path.join(dir, 'hardware.json'), JSON.stringify(HARDWARE));
  writeFileSync(path.join(dir, 'stack.json'), JSON.stringify(STACK));
  const out = path.join(dir, 'kpi.json');
  const r = spawnSync(process.execPath, [
    CLI, 'build',
    '--report', fxPath('agentsim-report.json'), '--samples', fxPath('samples.csv'), '--idle', fxPath('idle.csv'),
    '--hardware', path.join(dir, 'hardware.json'), '--stack', path.join(dir, 'stack.json'),
    '--git-sha', 'abc', '--profile', 'nightly-200', '--out', out, ...extra,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(readFileSync(out, 'utf8'));
}

function writeSidecars(dir, { commands = true } = {}) {
  const iso = (d) => d.toISOString().replace('.000Z', 'Z');
  const redis = [REDIS_HEADER, ...redisRows().map((s) => [iso(s.ts), s.engine, s.cpuSeconds, s.usedMemory, s.usedMemoryRss, s.maxmemory, 1].join(','))];
  // A failed INFO is an ok=0 row with NaN, like a failed API scrape. One mid-window and one
  // just before the window end, which must not drop the block while a good row is near.
  const failed = (i) => `${iso(new Date(TIMES[i].getTime() + 3000))},unknown,NaN,NaN,NaN,NaN,0`;
  redis.splice(128, 0, failed(126));
  redis.splice(40, 0, failed(38));
  writeFileSync(path.join(dir, 'r.csv'), `${redis.join('\n')}\n`);
  const cmds = [REDIS_COMMANDS_HEADER, ...commandRows().map((c) => `${iso(c.ts)},${c.command},${c.calls},${c.usec}`)];
  writeFileSync(path.join(dir, 'c.csv'), commands ? `${cmds.join('\n')}\n` : 'ts,bogus\n');
}

test('build --redis --redis-commands writes kpis.redis', () => {
  const dir = tmp();
  writeSidecars(dir);
  const rec = cliBuild(dir, ['--redis', path.join(dir, 'r.csv'), '--redis-commands', path.join(dir, 'c.csv')]);
  assert.equal(rec.kpis.redis.engine, 'redis-8.12.0');
  assert.ok(near(rec.kpis.redis.cpuMsPerAgentMin, 15));
  assert.deepEqual(Object.keys(rec.kpis.redis.commands), ['evalsha', 'get']);
  assert.deepEqual(rec.notes, []);
});

test('build: a missing or malformed redis sidecar is a note, not an invalid run', () => {
  const dir = tmp();
  writeSidecars(dir, { commands: false });
  const partial = cliBuild(dir, ['--redis', path.join(dir, 'r.csv'), '--redis-commands', path.join(dir, 'c.csv')]);
  assert.ok(near(partial.kpis.redis.cpuMsPerAgentMin, 15));
  assert.equal('commands' in partial.kpis.redis, false);
  assert.match(partial.notes.join('\n'), /^redis\.commands omitted: .*c\.csv: line 1: unexpected header/m);

  const missing = cliBuild(dir, ['--redis', path.join(dir, 'nope.csv')]);
  assert.equal('redis' in missing.kpis, false);
  assert.match(missing.notes.join('\n'), /^redis omitted: .*nope\.csv was not written/m);
});
