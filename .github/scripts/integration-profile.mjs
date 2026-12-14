// Optional diagnostics for the timing refresh. Keep this data out of the
// partition weights and never copy arbitrary job log text into the summary.
import { createHash } from 'node:crypto';

const fields = ['resetMs', 'resets', 'catalogMs', 'snapshots', 'importMs', 'testsMs', 'durationMs'];

export function processProfile({ label, shard, lines }) {
  const records = lines.filter(l => l.body.startsWith('integration-profile: '));
  // Missing, ambiguous and retried measurements are unknown, never zero.
  if (records.length !== 1) return null;
  let record;
  try { record = JSON.parse(records[0].body.slice('integration-profile: '.length)); } catch { return null; }
  if (record?.schema !== 1 || record.attempt !== 1 || record.label !== label) return null;
  const result = { shard };
  for (const key of fields) {
    const value = record[key];
    if (value !== null && !(Number.isSafeInteger(value) && value >= 0)) return null;
    result[key] = value;
  }
  return result;
}

function selection(log) {
  const matches = [...log.matchAll(/\bqueue-thin: mode=(full|thin) reason=((?:gate:)?[a-z0-9_]{0,64}) gate_run=/g)];
  return matches.length === 1 ? { mode: matches[0][1], reason: matches[0][2] || null } : null;
}

function seconds(start, end) {
  const delta = Date.parse(end) - Date.parse(start);
  return delta >= 0 ? delta / 1000 : null;
}

// Compare actual counts as well as file names. Older logs can have counts
// without the hook measurements. Only report a sum when every child agrees
// on the expected summary format.
function testCounts({ lines }) {
  const counts = lines.map(l => /^\s*Tests\s+(\d+) passed.*\((\d+)\)\s*$/.exec(l.body)).filter(Boolean);
  if (counts.length !== 1 || Number(counts[0][1]) > Number(counts[0][2])) return null;
  return { passed: Number(counts[0][1]), total: Number(counts[0][2]) };
}

function sumCounts(counts) {
  if (!counts.length || counts.some(c => !c)) return null;
  return counts.reduce((a, b) => ({ passed: a.passed + b.passed, total: a.total + b.total }));
}

export function jobProfile(job, index, groups) {
  return {
    id: job.id, index, attempt: job.run_attempt ?? null,
    waitSeconds: seconds(job.created_at, job.started_at),
    elapsedSeconds: seconds(job.started_at, job.completed_at),
    tests: sumCounts(groups.map(testCounts)),
    processes: groups.map(processProfile),
  };
}

export function runProfile({ id, createdAt, files, jobs, shards, changesLog }) {
  const ci = jobs.find(job => job.name === 'CI Success' && job.conclusion === 'success');
  const sha = jobs[0]?.head_sha;
  return {
    id, sha: /^[a-f0-9]{40}$/.test(sha) ? sha : null, createdAt,
    fileCount: Object.keys(files).length,
    filesDigest: createHash('sha256').update(JSON.stringify(Object.keys(files).sort())).digest('hex'),
    tests: sumCounts(shards.map(s => s.tests)),
    selection: selection(changesLog),
    ciSuccessSeconds: seconds(createdAt, ci?.completed_at),
    runnerSeconds: shards.every(s => s.elapsedSeconds !== null) ? shards.reduce((sum, s) => sum + s.elapsedSeconds, 0) : null,
    shards: shards.sort((a, b) => a.index - b.index),
  };
}

export function profileSummary(runs) {
  const max = values => values.length && values.every(Number.isFinite) ? Math.max(...values) : '—';
  const rows = runs.map(run => {
    const procs = run.shards.flatMap(s => s.processes);
    const gate = run.selection && [run.selection.mode, run.selection.reason].filter(Boolean).join(' / ');
    return [
      run.id, run.sha?.slice(0, 10), run.fileCount,
      run.tests && `${run.tests.passed}/${run.tests.total}`, gate, run.ciSuccessSeconds,
      max(run.shards.map(s => s.waitSeconds)), max(run.shards.map(s => s.elapsedSeconds)),
      run.runnerSeconds, procs.filter(Boolean).length,
      ...['resetMs', 'catalogMs', 'importMs', 'testsMs'].map(key =>
        procs.length === 2 * run.shards.length ? max(procs.map(p => p?.[key])) : '—'),
    ].map(x => x ?? '—').join(' | ');
  });
  return [
    '### Integration performance',
    '',
    'Only runs with complete, parseable integration logs are sampled. Compare the same SHA and file digest in the profile artifact.',
    'CI Success starts at workflow creation. Runner seconds sum integration job durations. Each maximum is independent.',
    'Test time includes hooks, so reset and catalog times overlap it. A dash means incomplete data.',
    '',
    '| Run | SHA | Files | Tests passed/total | Queue selection | CI Success (s) | Max wait (s) | Max job (s) | Runner s | Profiled processes | Max reset ms | Max catalog ms | Max import ms | Max tests ms |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(row => `| ${row} |`),
    '',
  ].join('\n');
}
