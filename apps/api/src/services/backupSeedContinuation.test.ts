import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { readOpenSeedSelections, readSeedGate, retryFields, seedDue, seedHold } from './backupSeedContinuation';

vi.mock('./featureConfigResolver', () => ({
  resolveBackupConfigForDevice: async () => ({featureLinkId: 'new', configId: 'config'}),
}));

it('closes a stalled series once a different policy applies', async () => {
  const {readSeedGate} = await import('./backupSeedContinuation');
  const series = {id: 'series', orgId: 'org', deviceId: 'device', configId: 'config', featureLinkId: 'old',
    backupMode: null, hold: 'stalled', pendingSnapshotDbId: null};
  const tx = {
    select: () => tx, from: () => tx, innerJoin: () => tx, where: () => tx,
    for: async () => [{series, laterSeries: true}], update: () => tx, set: vi.fn().mockReturnThis(),
  };
  const alerts = vi.fn();
  const gate = await readSeedGate(tx as unknown as Parameters<typeof readSeedGate>[0], series,
    completed, {id: series.id, alerts});
  expect(gate).toBeNull();
  expect(tx.set).toHaveBeenCalledWith(expect.objectContaining({closedAt: completed, closeReason: 'policy_changed'}));
  expect(alerts).not.toHaveBeenCalled();
});

it('leaves a first backup open when its policy stops applying', async () => {
  const series = {id: 'series', orgId: 'org', deviceId: 'device', configId: 'config', featureLinkId: 'old',
    backupMode: null, hold: 'stalled', pendingSnapshotDbId: null};
  const tx = {
    select: () => tx, from: () => tx, innerJoin: () => tx, where: () => tx,
    for: async () => [{series, laterSeries: false}], update: () => tx, set: vi.fn().mockReturnThis(),
  };
  const gate = await readSeedGate(tx as unknown as Parameters<typeof readSeedGate>[0], series,
    completed, {id: series.id, alerts: vi.fn()});
  expect(gate?.allowed).toBe(false);
  expect(tx.set).not.toHaveBeenCalledWith(expect.objectContaining({closedAt: completed}));
});

const completed = new Date('2026-12-13T00:00:00Z');

it.each([
  [2, 'inventorying', 0, true],
  [2, 'reconciling', 0, true],
  [1, 'reconciling', 0, false],
  [1, 'reconciling', 1, true],
  [2, 'reconciling', 1, true],
  [1, 'inventorying', 0, true],
  [0, 'inventorying', 0, false],
  [3, 'reconciling', 0, false],
] as const)('gates capability %i in %s at epoch %i', async (capability, phase, epoch, allowed) => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
  try {
    const key = {orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      configId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', featureLinkId: null};
    const series = {...key, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', phase, epoch, nextOrdinal: epoch + 1,
      baseSnapshotDbId: phase === 'reconciling' ? 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' : null,
      hold: null, holdReason: null, reconcileAttempts: 0};
    const tx = {
      select: () => tx, from: () => tx, innerJoin: () => tx, where: () => tx,
      for: async () => [{series, capability, status: 'online'}],
      update: () => tx, set: () => tx,
    };
    const gate = await readSeedGate(tx as unknown as Parameters<typeof readSeedGate>[0], key, completed);
    if (allowed) expect(gate?.allowed).toBe(true);
    else expect(gate).toBeNull();
    expect(series.hold).toBe(allowed ? null : 'helper_downgraded');
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([15, 30, 60, 120, 240, 360, 360])('backs off to %i minutes', minutes => {
  const failures = minutes === 360 ? 8 : Math.log2(minutes / 15);
  expect(retryFields(failures, completed)).toEqual({
    consecutiveFailures: failures + 1,
    nextEligibleAt: new Date(+completed + minutes * 60000),
  });
});
it.each(['deferred_for_update', 'deferred_for_reboot'])('does not count %s', seedStopReason => {
  expect(retryFields(3, completed, {seedStopReason})).toEqual({
    consecutiveFailures: 3, nextEligibleAt: new Date(+completed + 900000),
  });
});
it('clears automatic holds only when both gates and the window recover', () => {
  const open = {hold: null, holdReason: null};
  const disabled = seedHold(open, false, true, true);
  expect(disabled).toEqual({hold: 'paused', holdReason: 'seeding_disabled'});
  const downgraded = seedHold(disabled, true, false, true);
  expect(downgraded.hold).toBe('helper_downgraded');
  const waiting = seedHold(downgraded, true, true, false);
  expect(waiting.hold).toBe('waiting_for_window');
  expect(seedHold(waiting, true, true, true)).toEqual(open);
  for (const hold of ['stalled', 'paused', 'unsupported_destination']) {
    const current = {hold, holdReason: 'manual'};
    expect(seedHold(current, false, false, false)).toEqual(current);
  }
});

it('defers two validated empties and backs off from the third until progress', () => {
  const empty = {emptySlice: true, seedStopReason: 'calls'};
  for (const previous of [0, 1, 2]) {
    expect(retryFields(2, completed, empty, previous)).toEqual({
      consecutiveFailures: previous < 2 ? 2 : 3,
      nextEligibleAt: new Date(+completed + (previous < 2 ? 15 : 60) * 60000),
    });
  }
  expect(retryFields(2, completed, {seedStopReason: 'calls'}).consecutiveFailures).toBe(3);
});

it('never charges a validated stop request even after repeated empty slices', () => {
  expect(retryFields(2, completed, {emptySlice: true, seedStopReason: 'stop_requested'}, 2))
    .toEqual({consecutiveFailures: 2, nextEligibleAt: new Date(+completed + 900000)});
});

it('scopes empty slice history to the current ordinal and base epoch after promotion', async () => {
  const where = vi.fn().mockReturnThis();
  const tx = {
    select: () => tx, from: () => tx, where, orderBy: () => tx,
    limit: vi.fn().mockResolvedValueOnce([{
      id: 'last', completedAt: completed, status: 'failed', intentional: true, result: {emptySlice: true, seedStopReason: 'calls'},
    }]).mockResolvedValueOnce([]),
    update: () => tx, set: () => tx,
  };
  const series = {id: 'series', orgId: 'org', deviceId: 'device', nextOrdinal: 2, epoch: 1, consecutiveFailures: 0};
  await seedDue(tx as unknown as Parameters<typeof seedDue>[0],
    {series, allowed: true, targets: null} as Parameters<typeof seedDue>[1], completed);
  const history = new PgDialect().sqlToQuery(where.mock.calls[1]![0]);
  for (const [column, value] of [['seed_ordinal', 2], ['seed_base_epoch', 1]] as const) {
    const binding = history.sql.split(`"${column}" = $`)[1];
    expect(binding).toBeDefined();
    expect(history.params[parseInt(binding!, 10) - 1]).toBe(value);
  }
});

it('charges a rejected deferral to the series even when the raw reason survives', async () => {
  const tx = {
    select: () => tx, from: () => tx, where: () => tx, orderBy: () => tx,
    limit: async () => [{
      id: 'refused', completedAt: completed, status: 'failed', intentional: false,
      result: {seedStopReason: 'deferred_for_update'}, errorLog: 'seed_result_mismatch',
    }],
    update: () => tx, set: () => tx,
  };
  const series = {id: 'series', orgId: 'org', deviceId: 'device', consecutiveFailures: 1};
  await seedDue(tx as unknown as Parameters<typeof seedDue>[0],
    {series, allowed: true, targets: null} as Parameters<typeof seedDue>[1], completed);
  expect(series.consecutiveFailures).toBe(2);
});

it.each([true, false])('keeps the restart retry behind the gate (allowed %s)', async allowed => {
  const tx = {
    select: () => tx, from: () => tx, where: () => tx, orderBy: () => tx,
    limit: vi.fn().mockResolvedValueOnce([{id: 'lost', completedAt: completed, status: 'failed',
      result: {agentRestarted: true, seedFilesCovered: 1}}]).mockResolvedValueOnce([]),
    update: () => tx, set: () => tx,
  };
  const series = {id: 'series', orgId: 'org', deviceId: 'device', consecutiveFailures: 3};
  const due = await seedDue(tx as unknown as Parameters<typeof seedDue>[0],
    {series, allowed, targets: null} as Parameters<typeof seedDue>[1], new Date(+completed + 1000));
  expect(series.consecutiveFailures).toBe(3);
  expect(due).toBe(allowed);
});

it.each([
  [0, 11, 2, true],
  [1, 10, 3, true],
  [2, 11, 3, false],
  [0, 10, 2, false],
  [1, 10, 2, false],
  [2, 10, 2, false],
] as const)('after %i restarts with %i bytes and %i files, prompt retry is %s', async (count, bytes, files, prompt) => {
  const result = {agentRestarted: true, seedBytesCovered: bytes, seedFilesCovered: files};
  const tx = {
    select: () => tx, from: () => tx, where: () => tx, orderBy: () => tx,
    limit: vi.fn().mockResolvedValueOnce([{id: 'lost', completedAt: completed, status: 'failed', result}])
      .mockResolvedValueOnce(Array(count).fill({result})),
    update: () => tx, set: () => tx,
  };
  const series = {id: 'series', orgId: 'org', deviceId: 'device', nextOrdinal: 1, epoch: 0,
    consecutiveFailures: 1, bytesCovered: 10, filesCovered: 2};
  const due = await seedDue(tx as unknown as Parameters<typeof seedDue>[0],
    {series, allowed: true, targets: null} as Parameters<typeof seedDue>[1], new Date(+completed + 1000));
  expect(due).toBe(prompt);
  expect(series).toMatchObject({consecutiveFailures: prompt ? 1 : 2,
    nextEligibleAt: new Date(+completed + (prompt ? 1 : 1800000))});
});

describe('switching later backups off and on again', () => {
  const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const read = async (later: string | undefined, epoch: number, laterSeries: boolean, monitor: boolean, held = false) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
    try {
      const key = {orgId, deviceId: 'device', configId: 'config', featureLinkId: null};
      const series = {...key, id: 'series', phase: 'reconciling', epoch, nextOrdinal: epoch + 1, baseSnapshotDbId: 'base',
        hold: held ? 'paused' : null, holdReason: held ? 'seeding_disabled' : null, reconcileAttempts: 0};
      const tx = {
        select: () => tx, from: () => tx, innerJoin: () => tx, where: () => tx, limit: async () => [{hold: series.hold}],
        for: async () => [{series, laterSeries, capability: 2, status: 'online'}], update: () => tx, set: () => tx,
      };
      const gate = await readSeedGate(tx as unknown as Parameters<typeof readSeedGate>[0], key, completed,
        monitor ? {id: series.id, alerts: vi.fn()} : undefined);
      return {gate, hold: series.hold, reason: series.holdReason};
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it.each([0, 1, 4])('pauses an open later series at epoch %i and leaves the start to an ordinary backup', async epoch => {
    for (const later of [undefined, 'off', 'canary']) {
      expect(await read(later, epoch, true, false)).toEqual({gate: null, hold: 'paused', reason: 'seeding_disabled'});
      const tick = await read(later, epoch, true, true);
      expect(tick).toMatchObject({gate: {allowed: false}, hold: 'paused', reason: 'seeding_disabled'});
    }
  });

  it.each([true, false])('continues where it was once the setting is on again (monitor %s)', async monitor => {
    expect(await read('on', 1, true, monitor, true)).toMatchObject({gate: {allowed: true}, hold: null, reason: null});
  });

  it.each([true, false])('does not touch a first backup (monitor %s)', async monitor => {
    expect(await read('off', 1, false, monitor)).toMatchObject({gate: {allowed: true}, hold: null});
  });

  it('lists an open later series only while the setting is on', async () => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    try {
      const row = {deviceId: 'device', configId: 'config', phase: 'reconciling', epoch: 1, nextOrdinal: 2,
        baseSnapshotDbId: 'part', hold: null, reconcileAttempts: 0, capability: 2};
      const reader = {select: () => reader, from: () => reader, innerJoin: () => reader,
        where: async () => [{...row, laterSeries: true}, {...row, laterSeries: false}]};
      const list = () => readOpenSeedSelections(reader as unknown as Parameters<typeof readOpenSeedSelections>[0], orgId);
      expect(await list()).toMatchObject([{laterSeries: false}]);
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
      expect(await list()).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
