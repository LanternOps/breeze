import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));

import { discoveryJobTargets, readDiscoveryJobTargets } from './discoveryDispatch';

const snapshot = {
  version: 1,
  scope: { orgId: '00000000-0000-4000-8000-000000000001', siteId: '00000000-0000-4000-8000-000000000002' },
  deviceId: '00000000-0000-4000-8000-000000000003',
  profileId: '00000000-0000-4000-8000-000000000004',
  includedTargets: ['10.0.0.0/24'],
  excludedTargets: ['10.0.0.9'],
  protocols: ['lldp'],
  contexts: ['default'],
  configurationGeneration: 'a'.repeat(64),
  acceptedAdjacencyVersions: [2],
  producerEpoch: 'b'.repeat(64),
  sourceIdentity: 'source',
  expectedIntervalSeconds: 3600,
  dispatchedAt: '2026-12-06T10:00:00.000Z',
  deadline: '2026-12-06T10:15:00.000Z',
};

describe('discoveryJobTargets — the scan targets the server recorded for a discovery job', () => {
  it('uses the dispatch snapshot persisted on the job, not the live profile', () => {
    expect(discoveryJobTargets(
      { topologyDispatch: snapshot },
      { subnets: ['192.168.0.0/16'], excludeIps: [] },
    )).toEqual({ includedTargets: ['10.0.0.0/24'], excludedTargets: ['10.0.0.9'] });
  });

  it('falls back to the job profile\'s ranges and exclusions when the job has no snapshot', () => {
    expect(discoveryJobTargets(
      { topologyDispatch: null },
      { subnets: [' 10.0.0.0/24 ', '', '10.0.1.5'], excludeIps: ['10.0.0.9 '] },
    )).toEqual({ includedTargets: ['10.0.0.0/24', '10.0.1.5'], excludedTargets: ['10.0.0.9'] });
  });

  it('allows no target when the snapshot on the job is malformed', () => {
    expect(discoveryJobTargets(
      { topologyDispatch: { ...snapshot, includedTargets: 'everything' } },
      { subnets: ['10.0.0.0/24'], excludeIps: [] },
    )).toEqual({ includedTargets: [], excludedTargets: [] });
  });

  it('allows no target when neither the job nor its profile is found', () => {
    expect(discoveryJobTargets(undefined, undefined)).toEqual({ includedTargets: [], excludedTargets: [] });
    expect(discoveryJobTargets({ topologyDispatch: null }, null)).toEqual({ includedTargets: [], excludedTargets: [] });
  });
});

describe('readDiscoveryJobTargets — whether the job carried a snapshot this server cannot read', () => {
  const profile = { subnets: ['10.0.0.0/24'], excludeIps: [] };

  it('flags a snapshot that does not parse, with its version when it has one, and allows no target', () => {
    expect(readDiscoveryJobTargets({ topologyDispatch: { ...snapshot, version: 2 } }, profile)).toEqual({
      targets: { includedTargets: [], excludedTargets: [] },
      unreadableSnapshot: { version: 2 },
    });
    expect(readDiscoveryJobTargets({ topologyDispatch: ['not', 'an', 'object'] }, profile).unreadableSnapshot)
      .toEqual({ version: null });
  });

  it('does not flag a readable snapshot, a job without one, or a missing job', () => {
    expect(readDiscoveryJobTargets({ topologyDispatch: snapshot }, profile).unreadableSnapshot).toBeNull();
    expect(readDiscoveryJobTargets({ topologyDispatch: null }, profile).unreadableSnapshot).toBeNull();
    expect(readDiscoveryJobTargets(undefined, undefined).unreadableSnapshot).toBeNull();
  });
});
