/**
 * One device or threat is one, however its id is written (#16023). PostgreSQL
 * reads a uuid in capital letters and gives it back in small ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue } = vi.hoisted(() => ({ selectQueue: [] as unknown[][] }));
vi.mock('../../db', () => ({
  db: {
    select: () => {
      const rows = selectQueue.shift() ?? [];
      const chain = { from: () => chain, where: () => Promise.resolve(rows) };
      return chain;
    },
    insert: () => ({
      values: (rows: Array<{ deviceId: string | null }>) => ({
        returning: async () => rows.map(({ deviceId }, i) => ({ id: `action-${i}`, deviceId })),
      }),
    }),
  },
  withDbTransactionIfHeld: <T>(fn: () => T): T => fn(),
}));

const { dispatchIsolation, dispatchThreat } = vi.hoisted(() => ({ dispatchIsolation: vi.fn(), dispatchThreat: vi.fn() }));
vi.mock('../../jobs/s1Sync', () => ({
  dispatchS1Isolation: dispatchIsolation,
  dispatchS1ThreatAction: dispatchThreat,
  scheduleS1ActionPoll: vi.fn(),
}));

import { executeS1IsolationForOrg, executeS1ThreatActionForOrg } from './actions';

const REACHED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ELSEWHERE = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';

beforeEach(() => {
  selectQueue.length = 0;
  dispatchIsolation.mockReset().mockResolvedValue({ providerActionId: 'activity-1', raw: {} });
  dispatchThreat.mockReset().mockResolvedValue({ providerActionId: 'activity-1', raw: {} });
});

describe('executeS1IsolationForOrg', () => {
  const isolate = (deviceIds: string[]) => executeS1IsolationForOrg({
    orgId: 'org-1', integrationId: 'int-1', requestedBy: 'user-1', deviceIds, isolate: true,
  });

  it.each([
    ['in capital letters', [REACHED.toUpperCase()]],
    ['in both spellings', [REACHED.toUpperCase(), REACHED]],
    ['in both spellings, the stored one first', [REACHED, REACHED.toUpperCase()]],
  ])('a reached device whose id comes %s is one device, and is not listed as not accessible', async (_name, deviceIds) => {
    selectQueue.push([{ id: REACHED }], [{ deviceId: REACHED, s1AgentId: 'agent-1' }]);
    expect(await isolate(deviceIds)).toMatchObject({
      ok: true,
      status: 200,
      data: { requestedDeviceIds: [REACHED], inaccessibleDeviceIds: [], unmappedAccessibleDeviceIds: [], requestedDevices: 1, mappedAgents: 1 },
    });
    expect(dispatchIsolation).toHaveBeenCalledExactlyOnceWith('int-1', ['agent-1'], true);
  });

  it('one that is not accessible is listed once, in the same spelling', async () => {
    selectQueue.push([{ id: REACHED }], [{ deviceId: REACHED, s1AgentId: 'agent-1' }]);
    expect(await isolate([REACHED, ELSEWHERE.toUpperCase(), ELSEWHERE])).toMatchObject({
      ok: true, data: { requestedDeviceIds: [REACHED, ELSEWHERE], inaccessibleDeviceIds: [ELSEWHERE], requestedDevices: 2 },
    });
    selectQueue.push([]);
    expect(await isolate([ELSEWHERE.toUpperCase(), ELSEWHERE])).toMatchObject({
      ok: false, status: 403, details: { requestedDeviceIds: [ELSEWHERE], inaccessibleDeviceIds: [ELSEWHERE] },
    });
  });
});

describe('executeS1ThreatActionForOrg', () => {
  const kill = (threatIds: string[]) => executeS1ThreatActionForOrg({
    orgId: 'org-1', integrationId: 'int-1', requestedBy: 'user-1', action: 'kill', threatIds,
  });

  it.each([
    ['in capital letters', [REACHED.toUpperCase()]],
    ['in both spellings', [REACHED.toUpperCase(), REACHED]],
  ])('a matched threat whose internal id comes %s is one threat, and is not listed as unmatched', async (_name, threatIds) => {
    selectQueue.push([{ id: REACHED, s1ThreatId: 'threat-1', deviceId: 'device-1' }]);
    expect(await kill(threatIds)).toMatchObject({
      ok: true, data: { requestedThreats: 1, matchedThreats: 1, matchedThreatIds: ['threat-1'], unmatchedThreatIds: [] },
    });
    expect(dispatchThreat).toHaveBeenCalledExactlyOnceWith('int-1', 'kill', ['threat-1']);
  });

  it('an id of SentinelOne keeps its spelling: two that differ in it are two threats', async () => {
    selectQueue.push([{ id: REACHED, s1ThreatId: 'Threat-A', deviceId: 'device-1' }]);
    expect(await kill(['Threat-A', 'threat-a'])).toMatchObject({
      ok: true, data: { requestedThreats: 2, matchedThreats: 1, unmatchedThreatIds: ['threat-a'] },
    });
  });

  it('an id of SentinelOne that looks like an internal one is matched as it is stored', async () => {
    selectQueue.push([{ id: ELSEWHERE, s1ThreatId: REACHED.toUpperCase(), deviceId: 'device-1' }]);
    expect(await kill([REACHED.toUpperCase()])).toMatchObject({
      ok: true, data: { requestedThreats: 1, matchedThreatIds: [REACHED.toUpperCase()], unmatchedThreatIds: [] },
    });
  });
});
