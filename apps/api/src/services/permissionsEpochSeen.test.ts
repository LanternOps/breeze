import { beforeEach, describe, expect, it } from 'vitest';
import {
  PERMISSIONS_EPOCH_RECHECK_MS,
  forgetPermissionsEpoch,
  notePermissionsEpoch,
  seenPermissionsEpoch,
} from './permissionsEpochSeen';

const NOW = 1_800_000_000_000;

describe('the last permissions epoch seen per user', () => {
  beforeEach(() => forgetPermissionsEpoch());

  it('keeps the newest value and when it was read', () => {
    notePermissionsEpoch('u1', 4, NOW);
    notePermissionsEpoch('u1', 5, NOW + 10);
    expect(seenPermissionsEpoch('u1')).toEqual({ epoch: 5, at: NOW + 10 });
    expect(seenPermissionsEpoch('u2')).toBeUndefined();
  });

  it('ignores a slower request that read an earlier value', () => {
    notePermissionsEpoch('u1', 5, NOW);
    notePermissionsEpoch('u1', 4, NOW + 1_000);
    expect(seenPermissionsEpoch('u1')).toEqual({ epoch: 5, at: NOW });
  });

  it('follows a database that went back to an earlier state', () => {
    notePermissionsEpoch('u1', 5, NOW);
    notePermissionsEpoch('u1', 4, NOW + PERMISSIONS_EPOCH_RECHECK_MS + 1);
    expect(seenPermissionsEpoch('u1')?.epoch).toBe(4);
  });

  it.each([undefined, null, '5', Number.NaN])('ignores %s', (value) => {
    notePermissionsEpoch('u1', value, NOW);
    expect(seenPermissionsEpoch('u1')).toBeUndefined();
  });

  it('forgets one user or all of them', () => {
    notePermissionsEpoch('u1', 1, NOW);
    notePermissionsEpoch('u2', 1, NOW);
    forgetPermissionsEpoch('u1');
    expect(seenPermissionsEpoch('u1')).toBeUndefined();
    expect(seenPermissionsEpoch('u2')).toBeDefined();
    forgetPermissionsEpoch();
    expect(seenPermissionsEpoch('u2')).toBeUndefined();
  });
});
