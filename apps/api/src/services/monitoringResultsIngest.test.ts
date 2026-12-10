import { describe, expect, it } from 'vitest';
import * as ingest from './monitoringResultsIngest';
import type { MonitoringResult } from './monitoringResultsIngest';

type Latest = { id: string; watchType: 'service' | 'process'; name: string; timestamp: Date };
const api = ingest as unknown as {
  MAX_MONITORING_RESULT_DETAILS_BYTES: number;
  monitoringResultMinIntervalMs: (checkIntervalSeconds: number | null | undefined) => number;
  planMonitoringWrites: (
    accepted: MonitoringResult[],
    latest: Latest[],
    now: Date,
    minIntervalMs: number,
  ) => { inserts: MonitoringResult[]; replacements: Array<{ id: string; result: MonitoringResult }> };
};

function result(name: string, status: MonitoringResult['status'] = 'running'): MonitoringResult {
  return {
    watchType: 'service', name, status, cpuPercent: null, memoryMb: null, pid: null,
    details: null, autoRestartAttempted: false, autoRestartSucceeded: null,
  };
}

/**
 * When the agent runs a pass over its watches, for one day. The agent
 * (agent/internal/monitoring/monitor.go) runs a pass when its monitor starts
 * and then every `check_interval_seconds` (clamped to at least 10). Every
 * heartbeat (60 s by default) re-delivers the monitoring settings and the
 * agent restarts its monitor on each delivery, which runs a pass at once and
 * restarts the interval. The heartbeat lands `offsetMs` after the tick it
 * races with.
 */
function honestPassTimes(checkIntervalSeconds: number, heartbeatSeconds = 60, offsetMs = 400): number[] {
  const interval = Math.max(10, checkIntervalSeconds) * 1000;
  const heartbeat = heartbeatSeconds * 1000;
  const passes: number[] = [];
  let start = 0;
  const day = 24 * 60 * 60 * 1000;
  while (start < day) {
    passes.push(start);
    const nextStart = start + heartbeat + offsetMs;
    for (let tick = start + interval; tick <= nextStart; tick += interval) passes.push(tick);
    start = nextStart;
  }
  return passes;
}

describe('monitoring result minimum interval per watch', () => {
  it('derives the interval from the configured check interval, and is short when the watch set is unknown', () => {
    expect(api.monitoringResultMinIntervalMs(10)).toBe(5_000);
    expect(api.monitoringResultMinIntervalMs(30)).toBe(15_000);
    expect(api.monitoringResultMinIntervalMs(60)).toBe(30_000);
    // The agent restarts its checks on every 60 s heartbeat, so a longer
    // check interval still yields a pass a minute.
    expect(api.monitoringResultMinIntervalMs(300)).toBe(30_000);
    // The agent clamps intervals below 10 s to 10 s.
    expect(api.monitoringResultMinIntervalMs(1)).toBe(5_000);
    expect(api.monitoringResultMinIntervalMs(null)).toBe(5_000);
  });

  it('replaces the latest row for a result that arrives sooner, and inserts otherwise', () => {
    const now = new Date('2026-02-20T16:00:00Z');
    const latest: Latest[] = [
      { id: 'row-recent', watchType: 'service', name: 'sshd', timestamp: new Date(now.getTime() - 3_000) },
      { id: 'row-old', watchType: 'service', name: 'cron', timestamp: new Date(now.getTime() - 60_000) },
    ];
    const plan = api.planMonitoringWrites([result('sshd', 'stopped'), result('cron'), result('nginx')], latest, now, 30_000);

    expect(plan.replacements).toEqual([{ id: 'row-recent', result: result('sshd', 'stopped') }]);
    expect(plan.inserts.map((r) => r.name)).toEqual(['cron', 'nginx']);
  });

  for (const checkIntervalSeconds of [10, 30, 60, 300]) {
    it(`gives every regular pass of an honest agent its own row and keeps its newest reading (check interval ${checkIntervalSeconds} s)`, () => {
      const minInterval = api.monitoringResultMinIntervalMs(checkIntervalSeconds);
      const passes = honestPassTimes(checkIntervalSeconds);
      const regularGap = Math.min(Math.max(10, checkIntervalSeconds), 60) * 1000;
      let stored: Latest | null = null;
      let inserted = 0;
      let replaced = 0;
      let previous = -Infinity;
      for (const [i, t] of passes.entries()) {
        const status = i % 2 === 0 ? 'running' : 'stopped';
        const plan = api.planMonitoringWrites([result('sshd', status)], stored ? [stored] : [], new Date(t), minInterval);
        const gap = t - previous;
        if (plan.inserts.length === 1) {
          inserted += 1;
          stored = { id: `row-${i}`, watchType: 'service', name: 'sshd', timestamp: new Date(t) };
        } else {
          expect(plan.replacements).toHaveLength(1);
          replaced += 1;
          // Only a pass that follows another within the heartbeat race replaces it.
          expect(gap).toBeLessThan(2_000);
          // A replacement keeps the row's first timestamp (the handler does
          // not move it), so the window is anchored to the first reading.
        }
        if (gap >= regularGap - 1_000) expect(plan.inserts).toHaveLength(1);
        previous = t;
      }
      // Nothing is dropped: every pass is either a new row or the newest reading of the latest row.
      expect(inserted + replaced).toBe(passes.length);
    });
  }

  it('bounds rows per watch per day by the minimum interval, whatever the request rate', () => {
    const minInterval = api.monitoringResultMinIntervalMs(60);
    let stored: Latest | null = null;
    let inserted = 0;
    // Two requests a second, all day.
    for (let t = 0; t < 24 * 60 * 60 * 1000; t += 500) {
      const plan = api.planMonitoringWrites([result('sshd')], stored ? [stored] : [], new Date(t), minInterval);
      if (plan.inserts.length) {
        inserted += 1;
        stored = { id: `row-${t}`, watchType: 'service', name: 'sshd', timestamp: new Date(t) };
      }
    }
    expect(inserted).toBeLessThanOrEqual((24 * 60 * 60 * 1000) / minInterval);
  });
});

describe('monitoring result details', () => {
  it('caps details at 2 KiB and marks what was cut, keeping the result', () => {
    expect(api.MAX_MONITORING_RESULT_DETAILS_BYTES).toBeGreaterThanOrEqual(1024);
    expect(api.MAX_MONITORING_RESULT_DETAILS_BYTES).toBeLessThanOrEqual(2048);

    const { results, dropped } = ingest.parseMonitoringResults([
      { watchType: 'service', name: 'sshd', status: 'error', details: { error: 'e'.repeat(20_000), code: 7 } },
    ]);

    expect(dropped).toBe(0);
    expect(results).toHaveLength(1);
    const details = results[0]!.details!;
    expect(Buffer.byteLength(JSON.stringify(details), 'utf-8')).toBeLessThanOrEqual(api.MAX_MONITORING_RESULT_DETAILS_BYTES);
    expect(details.truncated).toBe(true);
    expect(String(details.error).startsWith('eee')).toBe(true);
  });

  it('redacts a secret before cutting, so a secret split by the cap is not stored', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\n' + 'A'.repeat(4_000) + '\n-----END RSA PRIVATE KEY-----';
    const { results } = ingest.parseMonitoringResults([
      { watchType: 'service', name: 'sshd', status: 'error', details: { error: `failed:\n${pem}` } },
    ]);
    const stored = JSON.stringify(results[0]!.details);
    expect(stored).not.toContain('AAAAAAAAAAAAAAAA');
    expect(stored).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('leaves the details an agent sends today untouched', () => {
    const { results } = ingest.parseMonitoringResults([
      { watchType: 'service', name: 'sshd', status: 'stopped', details: { systemctlStatus: 'failed' } },
      { watchType: 'service', name: 'nginx', status: 'not_found', details: { error: 'unit nginx not found' } },
    ]);
    expect(results.map((r) => r.details)).toEqual([{ systemctlStatus: 'failed' }, { error: 'unit nginx not found' }]);
  });
});

describe('monitoring failure counters', () => {
  function recordingEval() {
    const calls: Array<{ script: string; numKeys: number; rest: Array<string | number> }> = [];
    const redis = {
      eval: async (script: string, numKeys: number, ...rest: Array<string | number>) => {
        calls.push({ script, numKeys, rest });
        return [1, 0];
      },
    };
    return { redis, calls };
  }

  it('keys each counter by watch type and name and passes the time of the call', async () => {
    const { redis, calls } = recordingEval();
    const now = new Date('2026-12-09T10:00:00Z').getTime();

    await ingest.applyMonitoringFailureCounters(redis as never, 'device-1', [
      { watchType: 'service', name: 'sshd', status: 'stopped' },
      { watchType: 'process', name: 'sshd', status: 'running' },
    ], now);

    expect(calls).toHaveLength(1);
    const { numKeys, rest } = calls[0]!;
    expect(numKeys).toBe(1);
    expect(rest).toEqual([
      'svc-mon:failures:device-1',
      ingest.MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE,
      ingest.MONITORING_FAILURE_COUNTER_TTL_SECONDS,
      Math.floor(now / 1000),
      'f', 'service:sshd',
      'r', 'process:sshd',
    ]);
  });

  it('refreshes the hash TTL only when a failure is counted, and prunes fields whose last failure is past the TTL', async () => {
    const { redis, calls } = recordingEval();
    await ingest.applyMonitoringFailureCounters(redis as never, 'device-1', [
      { watchType: 'service', name: 'sshd', status: 'running' },
    ]);
    const script = calls[0]!.script;
    // No unconditional refresh of the whole hash on every call.
    expect(script).not.toMatch(/if redis\.call\('EXISTS', KEYS\[1\]\) == 1 then\s+redis\.call\('EXPIRE'/);
    expect(script).toMatch(/if counted then\s+redis\.call\('EXPIRE', KEYS\[1\], ttl\)/);
    // Each field records when it last failed, and stale fields are removed.
    expect(script).toContain("count .. ':' .. now");
    expect(script).toContain('HGETALL');
  });
});
