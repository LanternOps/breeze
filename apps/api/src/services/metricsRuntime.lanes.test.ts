// apps/api/src/services/metricsRuntime.lanes.test.ts
import { afterEach, describe, expect, it } from 'vitest';

import { metricsRegistry } from './metricsRegistry';
import { updateRuntimeMetrics } from './metricsRuntime';
import {
  createPoolAdmission,
  registerRequestPoolAdmission,
  __resetRequestPoolAdmissionForTests,
} from '../db/poolAdmission';

async function scrape(): Promise<string> {
  updateRuntimeMetrics();
  return metricsRegistry.metrics();
}

const line = (body: string, pattern: RegExp): string | undefined => body.split('\n').find((l) => pattern.test(l));

describe('pool lane series (#8840)', () => {
  afterEach(() => __resetRequestPoolAdmissionForTests());

  it('publishes per-lane permits, waiters and the interactive reserve', async () => {
    const gate = createPoolAdmission({ permits: 10 });
    registerRequestPoolAdmission(gate);
    await gate.acquire('ui-1', { lane: 'interactive' });
    await gate.acquire('ui-2', { lane: 'interactive' });
    for (let i = 0; i < 7; i += 1) await gate.acquire(`agent-${i}`, { lane: 'agent' });
    void gate.acquire('agent-waiting', { lane: 'agent' });

    const body = await scrape();
    expect(line(body, /^breeze_db_pool_lane_in_use\{lane="interactive"\}/)).toBe('breeze_db_pool_lane_in_use{lane="interactive"} 2');
    expect(line(body, /^breeze_db_pool_lane_in_use\{lane="agent"\}/)).toBe('breeze_db_pool_lane_in_use{lane="agent"} 7');
    expect(line(body, /^breeze_db_pool_lane_waiting\{lane="agent"\}/)).toBe('breeze_db_pool_lane_waiting{lane="agent"} 1');
    expect(line(body, /^breeze_db_pool_lane_waiting\{lane="interactive"\}/)).toBe('breeze_db_pool_lane_waiting{lane="interactive"} 0');
    expect(line(body, /^breeze_db_pool_interactive_reserve /)).toBe('breeze_db_pool_interactive_reserve 2');
    expect(line(body, /^breeze_db_pool_lane_grant_wait_p95_seconds\{lane="interactive"\}/))
      .toBe('breeze_db_pool_lane_grant_wait_p95_seconds{lane="interactive"} 0');
  });

  it('reads -1 for every lane series when this process has no request pool', async () => {
    const body = await scrape();
    for (const lane of ['interactive', 'agent', 'background']) {
      expect(line(body, new RegExp(`^breeze_db_pool_lane_in_use\\{lane="${lane}"\\}`))).toBe(`breeze_db_pool_lane_in_use{lane="${lane}"} -1`);
      expect(line(body, new RegExp(`^breeze_db_pool_lane_waiting\\{lane="${lane}"\\}`))).toBe(`breeze_db_pool_lane_waiting{lane="${lane}"} -1`);
    }
    expect(line(body, /^breeze_db_pool_interactive_reserve /)).toBe('breeze_db_pool_interactive_reserve -1');
  });
});
