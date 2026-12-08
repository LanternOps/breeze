// #13611 — database transactions by context label: kpi.mjs, cli.mjs and sample.sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildKpiRecord, compare } from './kpi.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');
const FX = path.join(HERE, 'fixtures');
const fxPath = (name) => path.join(FX, name);
const readJson = (name) => JSON.parse(readFileSync(fxPath(name), 'utf8'));
const clone = (v) => structuredClone(v);
const tmp = () => mkdtempSync(path.join(tmpdir(), 'perf-ctx-'));

function readSamples(name) {
  const [, ...lines] = readFileSync(fxPath(name), 'utf8').trim().split('\n');
  return lines.map((line) => {
    const [ts, cpu, xact, ws, elu, lag, pool, ok] = line.split(',');
    return {
      ts: new Date(ts),
      cpuSeconds: Number(cpu),
      xactCommit: Number(xact),
      wsConnections: Number(ws),
      elu: Number(elu),
      lagMax: Number(lag),
      poolWaiting: Number(pool),
      scrapeOk: ok === '1',
    };
  });
}

function readContexts(name = 'contexts.csv') {
  const [, ...lines] = readFileSync(fxPath(name), 'utf8').trim().split('\n');
  return lines.map((line) => {
    const [ts, label, scope, count] = line.split(',');
    return { ts: new Date(ts), label, scope, count: Number(count) };
  });
}

const HARDWARE = { cpuModel: 'Fixture CPU @ 3.00GHz', cpus: 8, memGiB: 31, kernel: '6.8.0-fixture', dockerVersion: '27.0.0' };
const STACK = { profile: 'wt-stack-dev', role: 'all', admissionMode: 'observe', e2eMode: true };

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

test('without contexts the record has no breakdown fields', () => {
  const rec = build();
  assert.equal('dbTxByLabel' in rec.kpis, false);
  assert.equal('dbTxUnattributedPerAgentMin' in rec.kpis, false);
});

test('with contexts, dbTxByLabel is the rate per agent-minute, sorted, and the remainder is reported', () => {
  const rec = build({ contexts: readContexts() });
  assert.deepEqual(Object.keys(rec.kpis.dbTxByLabel), ['a.hot', 'b.cold', 'unlabelled']);
  assert.ok(near(rec.kpis.dbTxByLabel['a.hot'], 2.7));
  assert.ok(near(rec.kpis.dbTxByLabel['b.cold'], 0.9));
  assert.ok(near(rec.kpis.dbTxByLabel.unlabelled, 0.15));
  assert.ok(near(rec.kpis.dbTxUnattributedPerAgentMin, 0.15));
});

test('a label is summed across scopes; only 15 are listed; the remainder counts every label', () => {
  const contexts = [];
  for (const [i, s] of readSamples('samples.csv').entries()) {
    for (let k = 0; k < 20; k++) contexts.push({ ts: s.ts, label: `l${k}`, scope: 'system', count: i * (k + 1) });
    contexts.push({ ts: s.ts, label: 'l0', scope: 'organization', count: i });
  }
  const rec = build({ contexts });
  const labels = Object.keys(rec.kpis.dbTxByLabel);
  assert.equal(labels.length, 15);
  assert.equal(labels[0], 'l19');
  // Per 10 s step: sum(1..20) + 1 (l0, second scope) = 211; 120 steps in the window.
  const all = (120 * 211) / 4000;
  assert.ok(near(rec.kpis.dbTxUnattributedPerAgentMin, rec.kpis.dbTxPerAgentMin - all));
});

test('a negative remainder is reported, not clamped', () => {
  const contexts = readSamples('samples.csv').map((s, i) => ({ ts: s.ts, label: 'huge', scope: 'system', count: i * 1000 }));
  assert.ok(build({ contexts }).kpis.dbTxUnattributedPerAgentMin < 0);
});

test('a label that first appears mid-window counts from zero', () => {
  const contexts = readContexts().filter((c) => c.label !== 'b.cold' || c.ts >= new Date('2026-10-13T03:30:00Z'));
  const rec = build({ contexts });
  assert.ok(rec.kpis.dbTxByLabel['b.cold'] > 0.9);
});

test('a counter that went backwards drops the informational breakdown, never the run', () => {
  const contexts = readContexts();
  contexts.filter((c) => c.label === 'a.hot')[60].count = 0;
  const rec = build({ contexts });
  assert.equal('dbTxByLabel' in rec.kpis, false);
  assert.ok(rec.kpis.dbTxPerAgentMin > 0);
});

test('compare lists the labels that moved most when both records carry the breakdown', () => {
  const b = readJson('baseline.json');
  b.kpis.dbTxByLabel = { 'a.hot': 2.7, 'b.cold': 0.9, gone: 0.3 };
  const c = clone(b);
  c.kpis.dbTxByLabel = { 'a.hot': 5.0, 'b.cold': 0.9, fresh: 0.5 };
  const out = compare(b, c);
  assert.deepEqual(
    out.labelMoves.map((m) => [m.label, Number(m.delta.toFixed(3))]),
    [['a.hot', 2.3], ['fresh', 0.5], ['gone', -0.3]],
  );
  assert.equal(out.verdict, 'pass');
});

test('compare with a baseline lacking the field has no moves and no error', () => {
  const c = readJson('baseline.json');
  c.kpis.dbTxByLabel = { 'a.hot': 5.0 };
  const out = compare(readJson('baseline.json'), c);
  assert.equal(out.labelMoves, null);
  assert.equal(out.verdict, 'pass');
});

// ---- cli.mjs ----

function run(args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_STEP_SUMMARY: '', ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function writeJson(dir, name, value) {
  const p = path.join(dir, name);
  writeFileSync(p, JSON.stringify(value));
  return p;
}

function buildArgs(dir, over = {}) {
  const o = {
    report: fxPath('agentsim-report.json'),
    samples: fxPath('samples.csv'),
    idle: fxPath('idle.csv'),
    hardware: writeJson(dir, 'hardware.json', HARDWARE),
    stack: writeJson(dir, 'stack.json', STACK),
    'git-sha': '0123456789abcdef0123456789abcdef01234567',
    profile: 'nightly-200',
    out: path.join(dir, 'kpi.json'),
    ...over,
  };
  return ['build', ...Object.entries(o).flatMap(([k, v]) => [`--${k}`, v])];
}

const BASE = fxPath('baseline.json');

test('cli build --contexts writes the breakdown; without it the record has none', () => {
  const dir = tmp();
  assert.equal(run(buildArgs(dir, { contexts: fxPath('contexts.csv') })).code, 0);
  const rec = JSON.parse(readFileSync(path.join(dir, 'kpi.json'), 'utf8'));
  assert.deepEqual(Object.keys(rec.kpis.dbTxByLabel), ['a.hot', 'b.cold', 'unlabelled']);
  assert.ok(near(rec.kpis.dbTxUnattributedPerAgentMin, 0.15));

  const dir2 = tmp();
  assert.equal(run(buildArgs(dir2)).code, 0);
  assert.equal('dbTxByLabel' in JSON.parse(readFileSync(path.join(dir2, 'kpi.json'), 'utf8')).kpis, false);
});

test('cli build turns a malformed or missing contexts CSV into a note, not an invalid run', () => {
  const dir = tmp();
  const bad = path.join(dir, 'bad-contexts.csv');
  writeFileSync(bad, 'ts,label,scope,count\n2026-10-13T03:19:00Z,a,system,abc\n');
  assert.equal(run(buildArgs(dir, { contexts: bad })).code, 0);
  let rec = JSON.parse(readFileSync(path.join(dir, 'kpi.json'), 'utf8'));
  assert.equal('dbTxByLabel' in rec.kpis, false);
  assert.ok(rec.notes.some((n) => /dbTxByLabel omitted: .*bad-contexts\.csv.*line 2/.test(n)), rec.notes.join('|'));

  const dir2 = tmp();
  assert.equal(run(buildArgs(dir2, { contexts: path.join(dir2, 'missing.csv') })).code, 0);
  rec = JSON.parse(readFileSync(path.join(dir2, 'kpi.json'), 'utf8'));
  assert.ok(rec.notes.some((n) => /dbTxByLabel omitted: .*missing\.csv was not written/.test(n)), rec.notes.join('|'));
});

test('an empty or backwards context series leaves a note naming why', () => {
  assert.ok(build({ contexts: [] }).notes.some((n) => /no per-label counter rows/.test(n)));
  const contexts = readContexts();
  contexts.filter((c) => c.label === 'a.hot')[60].count = 0;
  assert.ok(build({ contexts }).notes.some((n) => /dbTxByLabel omitted: .*decreased/.test(n)));
  assert.deepEqual(build().notes, []);
});

test('rows outside the sample set, non-finite counts and tiny moves are ignored', () => {
  const extra = [
    { ts: new Date('2026-10-13T03:30:03Z'), label: 'ghost', scope: 'system', count: 999999 },
    { ts: new Date('2026-10-13T03:30:00Z'), label: 'nan', scope: 'system', count: Number.NaN },
  ];
  const rec = build({ contexts: [...readContexts(), ...extra] });
  assert.deepEqual(Object.keys(rec.kpis.dbTxByLabel), ['a.hot', 'b.cold', 'unlabelled']);

  const b = readJson('baseline.json');
  b.kpis.dbTxByLabel = { x: 1, y: 1 };
  const c = clone(b);
  c.kpis.dbTxByLabel = { x: 1.001, y: 3 };
  assert.deepEqual(compare(b, c).labelMoves.map((m) => m.label), ['y']);
  const noField = clone(b);
  delete noField.kpis.dbTxByLabel;
  assert.equal(compare(b, noField).labelMoves, null);
  const many = { ...b, kpis: { ...b.kpis, dbTxByLabel: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`m${i}`, i + 1])) } };
  assert.equal(compare(b, many).labelMoves.length, 10);
});

test('cli compare prints and appends the breakdown; a baseline without it is fine', () => {
  const dir = tmp();
  const b = readJson('baseline.json');
  b.kpis.dbTxByLabel = { 'a.hot': 2.7, 'b.cold': 0.9 };
  const withField = writeJson(dir, 'base-with.json', b);
  const cand = readJson('baseline.json');
  cand.kpis.dbTxByLabel = { 'a.hot': 5, 'b.cold': 0.9 };
  cand.kpis.dbTxUnattributedPerAgentMin = -0.2;
  const candPath = writeJson(dir, 'cand.json', cand);

  const summary = path.join(dir, 'summary.md');
  let r = run(['compare', '--baseline', withField, '--candidate', candPath], { GITHUB_STEP_SUMMARY: summary });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /a\.hot/);
  const md = readFileSync(summary, 'utf8');
  assert.match(md, /\| Context label \| Candidate tx\/agent-min \| Baseline \| Δ \|/);
  assert.match(md, /\| a\.hot \| 5 \| 2\.7 \| \+2\.3 \|/);
  assert.match(md, /unattributed.*-0\.2/i);

  // Baseline without the field: still passes, the candidate table still shows, no deltas.
  const summary2 = path.join(dir, 'summary2.md');
  r = run(['compare', '--baseline', BASE, '--candidate', candPath], { GITHUB_STEP_SUMMARY: summary2 });
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(summary2, 'utf8'), /\| a\.hot \| 5 \| n\/a \| n\/a \|/);

  // Neither record has it: no table.
  const summary3 = path.join(dir, 'summary3.md');
  r = run(['compare', '--baseline', BASE, '--candidate', BASE], { GITHUB_STEP_SUMMARY: summary3 });
  assert.equal(r.code, 0);
  assert.doesNotMatch(readFileSync(summary3, 'utf8'), /Context label/);
});

test('a huge breakdown never changes the verdict', () => {
  const dir = tmp();
  const cand = readJson('baseline.json');
  cand.kpis.dbTxByLabel = { 'a.hot': 900 };
  assert.equal(run(['compare', '--baseline', BASE, '--candidate', writeJson(dir, 'c.json', cand)]).code, 0);
});
