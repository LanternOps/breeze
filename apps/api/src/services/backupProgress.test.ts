import { DatabaseSync } from 'node:sqlite';
import { sql } from 'drizzle-orm';
import { reportedBackupPhase } from './backupWriterPhase';
import { readFileSync } from 'node:fs';
import { boundCriticalResultLists } from './agentCommandResultValidation';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refreshDispatchedExpectationMock = vi.fn();
const findForeignSnapshotClaimMock = vi.fn();

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', async () => {
  const { sql } = await import('drizzle-orm');
  return {
    backupVerifications: {
      id: sql.raw('v.id'), deviceId: sql.raw('v.deviceId'), details: sql.raw('v.details'), status: sql.raw('v.status'), filesVerified: sql.raw('v.filesVerified'),
    },
    backupStorageSessions: {
      maxCalls: 'sessions.maxCalls', maxResolvedObjects: 'sessions.maxResolvedObjects', createdAt: 'sessions.createdAt',
      commandId: 'sessions.commandId', deviceId: 'sessions.deviceId', scope: 'sessions.scope', deadline: 'sessions.deadline', revokedAt: 'sessions.revokedAt', expiresAt: 'sessions.expiresAt' },
    deviceCommands: { id: 'commands.id', deviceId: 'commands.deviceId', status: 'commands.status', type: 'commands.type', executedAt: 'commands.executedAt', payload: 'commands.payload' },
    restoreJobs: { id: 'restores.id', commandId: 'restores.commandId', deviceId: 'restores.deviceId', status: 'restores.status' },
    backupJobs: {
      id: 'backupJobs.id',
      deviceId: 'backupJobs.deviceId',
      orgId: 'backupJobs.orgId',
      status: 'backupJobs.status',
      seedOrdinal: 'backupJobs.seedOrdinal',
      seedSeriesId: 'backupJobs.seedSeriesId',
      seedBaseEpoch: 'backupJobs.seedBaseEpoch',
      seedResult: 'backupJobs.seedResult',
      createdAt: 'backupJobs.createdAt',
      transferredSize: 'backupJobs.transferredSize',
      totalSize: 'backupJobs.totalSize',
      fileCount: 'backupJobs.fileCount',
      totalFiles: 'backupJobs.totalFiles',
      verifiedSize: 'backupJobs.verifiedSize',
      verifiedFiles: 'backupJobs.verifiedFiles',
      lastProgressAt: 'backupJobs.lastProgressAt',
      lastKeepaliveAt: 'backupJobs.lastKeepaliveAt',
      startedAt: 'backupJobs.startedAt',
      updatedAt: 'backupJobs.updatedAt',
    },
    devices: Object.assign(sql.raw('devices'), { id: sql.raw('devices.id'), agentId: sql.raw('devices.agentId') }),
    IN_FLIGHT_BACKUP_JOB_STATUSES: ['pending', 'running'] as const,
  };
});

vi.mock('./agentWorkExpectation', () => ({
  refreshDispatchedExpectation: (...args: unknown[]) =>
    refreshDispatchedExpectationMock(...(args as [])),
}));

vi.mock('./backupSnapshotOwnership', () => ({
  findForeignSnapshotClaim: (...args: unknown[]) =>
    findForeignSnapshotClaimMock(...(args as [])),
}));

vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { db } from '../db';
import { releaseVerificationProgress } from './backupVerificationThrottle';
import {
  applyBackupProgress,
  applyBackupStartedAck,
  resetUnmatchedBackupProgressCache,
  isBackupStartedAck,
  isBackupQueuedAck,
  isLegacyBackupTimeoutResult,
  tryParseBackupResultPayload,
} from './backupProgress';

// applyBackupProgress now UUID-gates commandId before any DB access, so test
// commandIds must be real UUIDs (the job rows they resolve to can keep the
// readable 'job-1' ids — only the commandId itself is gated).
const JOB_UUID = '2c9e6679-7425-40de-944b-e07fc1f90ae7';
const NOT_FOUND_UUID = '3d0f7780-8536-41ef-a55c-f18fd2fa1bf8';

function selectChain(rows: unknown[]) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'innerJoin', 'where', 'limit']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.limit = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function updateChain(rows: unknown[]) {
  const chain: Record<string, any> = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  return chain;
}

describe('applyBackupProgress', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetUnmatchedBackupProgressCache();
    refreshDispatchedExpectationMock.mockResolvedValue(true);
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  it('updates only the matching command on a device and leaves terminal rows alone', async () => {
    const sqlite = new DatabaseSync(':memory:');
    vi.useFakeTimers();
    try {
      sqlite.exec(`
        create table devices(id integer, agentId text);
        insert into devices values(1, 'agent-1');
        create table v(id integer, deviceId integer, details text, status text, filesVerified integer);
        insert into v values(1, 1, '{"commandId":"${JOB_UUID}"}', 'pending', 0),
          (2, 1, '{"commandId":"${NOT_FOUND_UUID}"}', 'running', 1);
      `);
      const chain = updateChain([]);
      chain.returning.mockImplementation(() => {
        const guard = new PgDialect().sqlToQuery(chain.where.mock.lastCall[0]);
        const patch = chain.set.mock.lastCall[0];
        return sqlite.prepare(`update v set status = ?, filesVerified = ? where ${guard.sql.replace(/\$\d+/g, '?')} returning id`)
          .all(patch.status, patch.filesVerified, ...guard.params as string[]);
      });
      vi.mocked(db.update).mockReturnValue(chain as any);
      const send = (commandId: string, filesDone: number) => applyBackupProgress({
        agentId: 'agent-1', commandId, progress: { phase: 'verifying', filesDone, current: filesDone },
      });
      const counts = () => sqlite.prepare('select filesVerified from v order by id').all().map(row => row.filesVerified);
      expect(await send(JOB_UUID, 13)).toEqual({ applied: true });
      expect(counts()).toEqual([13, 1]);
      expect(await send(NOT_FOUND_UUID, 21)).toEqual({ applied: true });
      expect(counts()).toEqual([13, 21]);
      sqlite.exec("update v set status = 'passed' where id = 1");
      vi.advanceTimersByTime(10001);
      expect(await send(JOB_UUID, 55)).toMatchObject({ applied: false });
      expect(counts()).toEqual([13, 21]);
      expect(await send(JOB_UUID, 56)).toMatchObject({ applied: false, reason: 'not-found', suppressed: true });
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it('throttles each agent independently for a command', async () => {
    vi.mocked(db.update).mockReturnValue(updateChain([]) as any);
    const report = (agentId: string) => applyBackupProgress({
      agentId, commandId: JOB_UUID, progress: { phase: 'verifying', filesDone: 1, current: 1 },
    });
    await report('agent-1');
    await report('agent-2');
    expect(await report('agent-1')).toMatchObject({ applied: false, suppressed: true });
    expect(db.update).toHaveBeenCalledTimes(2);
  });

  it('reports drops at the verification throttle limit', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'v' }]) as any);
      const send = (n: number) => applyBackupProgress({
        agentId: 'agent-1', commandId: JOB_UUID.slice(0, -6) + String(n).padStart(6, '0'),
        progress: { phase: 'verifying', filesDone: 3, current: 3 },
      });
      for (let n = 0; n < 5000; n++) await send(n);
      expect(db.update).toHaveBeenCalledTimes(5000);
      expect(await send(5000)).toEqual({ applied: false, reason: 'throttled', suppressed: true });
      expect(db.update).toHaveBeenCalledTimes(5000);
      releaseVerificationProgress(JOB_UUID.slice(0, -6) + '000000');
      expect(await send(5001)).toEqual({ applied: true });
      vi.advanceTimersByTime(10001);
      expect(await send(5000)).toEqual({ applied: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['verifying', 'test_restore'])('persists %s checks by device command at most once per ten seconds', async phase => {
    vi.useFakeTimers();
    try {
      const update = updateChain([{ id: 'verification' }]);
      vi.mocked(db.update).mockReturnValue(update as any);
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      const report = (filesDone: number) => applyBackupProgress({
        agentId: 'agent-1', commandId: JOB_UUID, progress: { phase, filesDone, current: filesDone },
      });
      expect(await report(2147483648)).toMatchObject({ reason: 'invalid-payload' });
      expect(await report(42)).toEqual({ applied: true });
      expect(update.set).toHaveBeenCalledWith({ status: 'running', filesVerified: 42 });
      const guard = new PgDialect().sqlToQuery(update.where.mock.calls[0][0]);
      expect(guard.params).toEqual(expect.arrayContaining(['agent-1', JOB_UUID, 'running', 'pending', 42]));
      expect(guard.sql).toContain("->>'commandId'");
      expect(guard.sql).toContain('<');
      expect(await report(43)).toMatchObject({ applied: false, suppressed: true });
      expect(db.update).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(10000);
      update.returning.mockResolvedValueOnce([]);
      expect(await report(44)).toMatchObject({ applied: false });
      expect(db.update).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('projects activity independently of legacy seed diagnostics', () => {
    const projection = new PgDialect().sqlToQuery(reportedBackupPhase(sql`seed_result`));
    expect(projection.sql).toContain("->>'jobPhase'");
    expect(projection.sql).not.toContain('seedPhase');
  });

  it.each(['off', 'on'])('preserves ordinary backup progress without seed capability (%s)', async (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    try {
      vi.mocked(db.select).mockReturnValue(selectChain([
        { id: JOB_UUID, deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any);
      const update = updateChain([{ id: JOB_UUID }]);
      vi.mocked(db.update).mockReturnValue(update as any);
      const result = await applyBackupProgress({
        agentId: 'agent-1', commandId: JOB_UUID,
        progress: { phase: 'uploading', current: 44, filesDone: 2, verifiedFiles: 1, seedFilesInventoried: 99 },
      });
      expect(result).toEqual({ applied: true });
      const set = update.set.mock.calls[0][0];
      expect(set).toEqual({
        status: 'running', transferredSize: 44, fileCount: 2, verifiedFiles: 1,
        startedAt: expect.anything(), lastProgressAt: expect.anything(),
        lastKeepaliveAt: expect.any(Date), updatedAt: expect.any(Date),
      });
      expect(JSON.stringify(set.lastProgressAt)).not.toContain('seed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['waiting_for_previous_writer', 'scanning'])('handles %s on an ordinary job', async (seedPhase) => {
    vi.mocked(db.select).mockReturnValue(selectChain([
      { id: JOB_UUID, deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
    ]) as any);
    const update = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress: {seedPhase} });
    const merge = new PgDialect().sqlToQuery(update.set.mock.calls[0][0].seedResult);
    if (seedPhase === 'scanning') {
      expect(merge.sql).toMatch(/NULLIF\(.*- 'seedPhase', '\{\}'::jsonb\)/);
      expect(merge.params).not.toContain(JSON.stringify({seedPhase}));
    } else {
      expect(merge.params).toContain(JSON.stringify({seedPhase}));
    }
  });

  it('records a wait deadline on an ordinary backup', async () => {
    vi.mocked(db.select).mockReturnValue(selectChain([
      { id: JOB_UUID, deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
    ]) as any);
    const update = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    const progress = {activity: 'waiting_for_previous_writer', writerWaitUntil: '2026-08-01T00:00:00Z'};
    await applyBackupProgress({agentId: 'agent-1', commandId: JOB_UUID, progress});
    const merge = new PgDialect().sqlToQuery(update.set.mock.calls[0][0].seedResult);
    expect(merge.sql).toContain('IS DISTINCT FROM');
    expect(merge.params).toContain(JSON.stringify({jobPhase: progress.activity, writerWaitUntil: progress.writerWaitUntil}));
  });

  describe('seed inventory progress', () => {
    async function apply(progress: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue(selectChain([
        { id: JOB_UUID, deviceId: 'device-1', agentId: 'agent-1', status: 'running', seedOrdinal: 1 },
      ]) as any);
      const update = updateChain([{ id: JOB_UUID }]);
      vi.mocked(db.update).mockReturnValue(update as any);
      expect(await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress })).toEqual({ applied: true });
      expect(db.update).toHaveBeenCalledTimes(1);
      return update.set.mock.calls[0][0];
    }

    it('keeps processed bytes separate from uploaded bytes', async () => {
      const set = await apply({phase: 'uploading', activity: 'uploading', current: 18, bytesProcessed: 3000});
      expect(set.transferredSize).toBe(18);
      expect(new PgDialect().sqlToQuery(set.seedResult).params).toContain(JSON.stringify({jobPhase: 'uploading', bytesProcessed: 3000}));
    });

    it.each(['scanning', 'checking'])('keeps %s counts out of fileCount even without a result', async activity => {
      const set = await apply({phase: 'uploading', activity, phaseFiles: 2000000});
      expect(set.fileCount).toBeUndefined();
      const dialect = new PgDialect();
      expect(dialect.sqlToQuery(set.seedResult).params).toContain(JSON.stringify({jobPhase: activity, phaseFiles: 2000000}));
      expect(dialect.sqlToQuery(set.lastProgressAt).sql).toContain('phaseFiles');
    });

    it.each(['preparing', 'recovering', 'checking', 'scanning', 'uploading', 'publishing', 'inventorying'])('stores the running phase %s', async phase => {
      const set = await apply({phase: 'uploading', activity: phase});
      expect(new PgDialect().sqlToQuery(set.seedResult).params).toContain(JSON.stringify({jobPhase: phase}));
    });

    it.each(['inventorying', 'publishing'])('keeps legacy %s diagnostic separate from activity', async seedPhase => {
      const set = await apply({phase: 'uploading', seedPhase, writerWaitUntil: 'invalid'});
      expect(new PgDialect().sqlToQuery(set.seedResult).params).toContain(JSON.stringify({seedPhase}));
    });

    it('drops an unknown activity while accepting counters', async () => {
      const set = await apply({phase: 'uploading', activity: 'unknown', filesDone: 3});
      expect(set.fileCount).toBe(3);
      expect(set.seedResult).toBeUndefined();
    });

    it('keeps the helper deadline with the wait', async () => {
      const frame = {seedPhase: 'waiting_for_previous_writer', writerWaitUntil: '2027-02-01T12:00:00Z'};
      const set = await apply(frame);
      expect(new PgDialect().sqlToQuery(set.seedResult).params).toContain(JSON.stringify(frame));
    });

    it('accepts a cumulative decrease to zero even with a larger transfer estimate', async () => {
      const set = await apply({seedBytesCovered: 0, seedBytesCoveredCumulative: true, total: 90});
      const merge = new PgDialect().sqlToQuery(set.seedResult);
      expect(merge.sql).not.toContain('GREATEST');
      expect(merge.params).toContainEqual(expect.stringContaining('"seedBytesCoveredCumulative":true'));
      expect(set.totalSize).toBe(0);
    });

    it('advances on entries while reporting files separately', async () => {
      const frame = {seedFilesInventoried: 0, seedEntriesInventoried: 3};
      const set = await apply(frame);
      const dialect = new PgDialect();
      const merge = dialect.sqlToQuery(set.seedResult);
      expect(merge.params).toContain(JSON.stringify(frame));
      expect(merge.sql).toContain("'seedEntriesInventoried', GREATEST(");
      const advance = dialect.sqlToQuery(set.lastProgressAt);
      expect(advance.sql).toContain('seedEntriesInventoried');
      expect(advance.params).toContain(3);
    });

    it('merges only declared scalars into the stamped job and advances on increasing entries for at most 12 hours', async () => {
      const frame = {
        seedPhase: 'inventorying', seedFilesInventoried: 47, seedBytesInventoried: 201,
        seedInventoryComplete: false, seedFilesCovered: 2, seedFilesCoveredOnly: 0, seedBytesCovered: 192,
        sliceSecondsLeft: 100, sliceCallsLeft: 20, sliceObjectsLeft: 0, sliceStopReason: 'objects',
      };
      const set = await apply({ ...frame, dispatch: 'forged', seedCoverageKind: 'selection_complete' });
      const dialect = new PgDialect();
      expect(set.seedResult).toBeDefined();
      const merge = dialect.sqlToQuery(set.seedResult);
      expect(merge.sql).toContain('||');
      expect(merge.sql).toContain("'seedBytesCovered', GREATEST(");
      expect(merge.sql).toContain('bytes_covered');
      expect(merge.params).toContain('backupJobs.seedResult');
      const encoded = merge.params.find((param) => typeof param === 'string' && param.startsWith('{'));
      expect(JSON.parse(String(encoded))).toEqual(frame);
      const advance = dialect.sqlToQuery(set.lastProgressAt);
      expect(advance.sql).toContain('seedFilesInventoried');
      expect(advance.sql).toContain('>');
      expect(advance.params).toContain('backupJobs.startedAt');
      expect(advance.params).toContain(47);
      expect(advance.params).toContain(12 * 60 * 60 * 1000);
    });

    it('keeps liveness and valid counters despite a malformed seed field without advancing on byte estimates', async () => {
      const set = await apply({ seedFilesInventoried: -1, seedBytesInventoried: 45 });
      expect(set.lastKeepaliveAt).toBeInstanceOf(Date);
      expect(set.lastProgressAt).toBeUndefined();
      expect(set.seedResult).toBeDefined();
      expect(new PgDialect().sqlToQuery(set.seedResult).params).toContain('{"seedBytesInventoried":45}');
    });
  });

  it('applies progress fields for a running job with the owning agent', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(
      updateChain([{ id: 'job-1' }]) as any
    );

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { phase: 'uploading', current: 1000, total: 5000, filesDone: 2, filesTotal: 10 },
    });

    expect(result).toEqual({ applied: true });
    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    expect(updateCall.set).toHaveBeenCalledWith(
      expect.objectContaining({
        transferredSize: 1000,
        totalSize: 5000,
        fileCount: 2,
        totalFiles: 10,
        lastKeepaliveAt: expect.any(Date),
        updatedAt: expect.any(Date),
      })
    );
    // #2798: progress advances only when the stored counters are exceeded,
    // decided by the database against the pre-update row.
    const setArg = updateCall.set.mock.calls[0][0];
    const progressSql = JSON.stringify(setArg.lastProgressAt);
    expect(progressSql).toContain('backupJobs.transferredSize');
    expect(progressSql).toContain('backupJobs.fileCount');
    expect(progressSql).toContain('ELSE');
    expect(refreshDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'job-1');
  });

  it('#2798: a bare keepalive (no counters) refreshes liveness only, never lastProgressAt', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([{ id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' }]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);

    const result = await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress: {} });

    expect(result).toEqual({ applied: true });
    const setArg = vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0];
    expect(setArg.lastKeepaliveAt).toBeInstanceOf(Date);
    expect(setArg).not.toHaveProperty('lastProgressAt');
  });

  describe('#11014: resume/dedupe check counters count as progress', () => {
    function apply(progress: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue(
        selectChain([{ id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' }]) as any
      );
      vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);
      return applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress });
    }
    const setArg = () => vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0];

    it.each([
      {
        name: 'a resume pass with nothing uploaded yet',
        progress: { phase: 'uploading', current: 0, total: 5000, filesDone: 0, filesTotal: 10, verifiedFiles: 3, verifiedBytes: 1500 },
        wantSize: 1500,
        wantFiles: 3,
      },
      {
        name: 'verified counters alone',
        progress: { verifiedFiles: 1, verifiedBytes: 0 },
        wantSize: 0,
        wantFiles: 1,
      },
    ])('stores the counters and lets their increase advance lastProgressAt: $name', async ({ progress, wantSize, wantFiles }) => {
      expect(await apply(progress)).toEqual({ applied: true });
      const set = setArg();
      expect(set.verifiedSize).toBe(wantSize);
      expect(set.verifiedFiles).toBe(wantFiles);
      // Compared against the stored counters by the database, like bytes/files.
      const progressSql = JSON.stringify(set.lastProgressAt);
      expect(progressSql).toContain('backupJobs.verifiedSize');
      expect(progressSql).toContain('backupJobs.verifiedFiles');
      expect(progressSql).toContain('ELSE');
    });

    it('leaves the stored counters alone when an older agent omits them', async () => {
      await apply({ current: 10, total: 20, filesDone: 1, filesTotal: 2 });
      const set = setArg();
      expect(set).not.toHaveProperty('verifiedSize');
      expect(set).not.toHaveProperty('verifiedFiles');
      expect(JSON.stringify(set.lastProgressAt)).not.toContain('verified');
    });

    // Same rule as an unusable snapshotId: a bad optional field must not cost
    // the bytes/files/liveness that keep the job alive.
    it.each([
      { name: 'negative bytes', bad: { verifiedBytes: -1 } },
      { name: 'fractional bytes (bigint column)', bad: { verifiedBytes: 1.5 } },
      { name: 'fractional files (integer column)', bad: { verifiedFiles: 1.5 } },
      { name: 'files beyond the integer column', bad: { verifiedFiles: 2_147_483_648 } },
      { name: 'wrong type', bad: { verifiedBytes: 'lots' } },
    ])('drops only unusable verified counters, never the rest: $name', async ({ bad }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await apply({ current: 10, total: 20, filesDone: 1, ...bad })).toEqual({ applied: true });
      const set = setArg();
      expect(set.transferredSize).toBe(10);
      expect(set.fileCount).toBe(1);
      expect(set.lastKeepaliveAt).toBeInstanceOf(Date);
      expect(set).not.toHaveProperty('verifiedSize');
      expect(set).not.toHaveProperty('verifiedFiles');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('verified'));
      warn.mockRestore();
    });

    it('a bad verified counter does not excuse malformed load-bearing fields', async () => {
      const result = await applyBackupProgress({
        agentId: 'agent-1',
        commandId: JOB_UUID,
        progress: { current: -5, verifiedBytes: -1 },
      });
      expect(result).toEqual({ applied: false, reason: 'invalid-payload' });
    });
  });

  it('rejects a progress message from a non-owning agent', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );

    const result = await applyBackupProgress({
      agentId: 'agent-evil',
      commandId: JOB_UUID,
      progress: { current: 100, total: 200 },
    });

    expect(result).toEqual({ applied: false, reason: 'agent-mismatch' });
    expect(db.update).not.toHaveBeenCalled();
    expect(refreshDispatchedExpectationMock).not.toHaveBeenCalled();
  });

  it('does not apply progress for a job already in a terminal status', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'completed' },
      ]) as any
    );

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 100, total: 200 },
    });

    expect(result).toEqual({ applied: false, reason: 'terminal-status' });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does not clobber an existing totalSize when total is 0', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(
      updateChain([{ id: 'job-1' }]) as any
    );

    await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 1000, total: 0, filesDone: 2, filesTotal: 10 },
    });

    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    const setArg = updateCall.set.mock.calls[0][0];
    expect(setArg).not.toHaveProperty('totalSize');
    expect(setArg.transferredSize).toBe(1000);
  });

  // #3006: registering the snapshot id mid-run is what makes an orphaned
  // snapshot structurally impossible — without it, a terminal result lost in
  // transit leaves the uploaded objects with nothing linking them to a job.
  it('persists the snapshot id reported mid-run', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', orgId: 'org-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: {
        phase: 'uploading',
        current: 0,
        total: 5000,
        snapshotId: 'snapshot-20260801T101500Z-a1b2c3d4',
      },
    });

    expect(result).toEqual({ applied: true });
    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    expect(updateCall.set).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotId: 'snapshot-20260801T101500Z-a1b2c3d4' })
    );
    expect(findForeignSnapshotClaimMock).toHaveBeenCalledWith({
      snapshotId: 'snapshot-20260801T101500Z-a1b2c3d4',
      callerDeviceId: 'device-1',
      callerOrgId: 'org-1',
    });
  });

  // SEC follow-up: a snapshot id already claimed by another device (or, on a
  // bucket shared across orgs, another org) must not be adopted mid-run — the
  // counters still apply so the job stays alive, but the id itself is dropped.
  it('drops a snapshot id already claimed by another device', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', orgId: 'org-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);
    findForeignSnapshotClaimMock.mockResolvedValue({
      ownerDeviceId: 'device-2',
      ownerOrgId: 'org-1',
      crossOrg: false,
    });

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: {
        phase: 'uploading',
        current: 1000,
        total: 5000,
        snapshotId: 'snapshot-20260801T101500Z-a1b2c3d4',
      },
    });

    expect(result).toEqual({ applied: true, snapshotIdDropped: true });
    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    const setArg = updateCall.set.mock.calls[0][0];
    expect(setArg).not.toHaveProperty('snapshotId');
    // The counters that keep the job alive must still land even though the
    // snapshot id was refused.
    expect(setArg.transferredSize).toBe(1000);
  });

  it('leaves snapshotId untouched on the pre-snapshot keepalive frames', async () => {
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);

    // The agent's whole-run keepalive fires before any snapshot exists and
    // omits snapshotId entirely; writing '' there would record a snapshot id
    // for objects that were never uploaded.
    await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { phase: 'uploading', current: 0, total: 0 },
    });

    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    expect(updateCall.set.mock.calls[0][0]).not.toHaveProperty('snapshotId');
  });

  it('drops only the unusable snapshotId, never the counters that keep the job alive', async () => {
    // backup_jobs.snapshot_id is varchar(200). An over-long value must not take
    // the whole payload down with it: losing the payload also loses
    // lastProgressAt (so the stale reaper kills a healthy in-flight upload) and
    // the dispatch-expectation refresh (so the real terminal result is later
    // dropped as a replay) — i.e. it would reproduce #3006 fleet-wide via the
    // very field added to prevent it. The id is best-effort recovery metadata;
    // the counters are load-bearing.
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 1000, total: 5000, snapshotId: 'x'.repeat(201) },
    });

    expect(result).toEqual({ applied: true, snapshotIdDropped: true });
    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    const setArg = updateCall.set.mock.calls[0][0];
    expect(setArg).not.toHaveProperty('snapshotId');
    expect(setArg.transferredSize).toBe(1000);
    expect(setArg.lastKeepaliveAt).toBeInstanceOf(Date);
    expect(setArg.lastProgressAt).toBeDefined();
    expect(refreshDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'job-1');
  });

  it('still drops a payload whose load-bearing fields are malformed', async () => {
    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 'not-a-number' as unknown as number, snapshotId: 'snapshot-1' },
    });

    expect(result).toEqual({ applied: false, reason: 'invalid-payload' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('returns not-found when no backup job matches the commandId', async () => {
    vi.mocked(db.select).mockReturnValue(selectChain([]) as any);

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: NOT_FOUND_UUID,
      progress: { current: 100 },
    });

    expect(result).toEqual({ applied: false, reason: 'not-found' });
  });

  it('drops a non-UUID commandId before any DB access (restore progress / garbage ids)', async () => {
    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: 'not-a-uuid',
      progress: { current: 100, total: 200 },
    });

    expect(result).toEqual({ applied: false, reason: 'invalid-command-id' });
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(refreshDispatchedExpectationMock).not.toHaveBeenCalled();
  });

  describe('unmatched-commandId throttle (#5393)', () => {
    afterEach(() => vi.useRealTimers());

    it('skips the DB lookup and flags repeats as suppressed after a not-found', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      const call = () =>
        applyBackupProgress({ agentId: 'agent-1', commandId: NOT_FOUND_UUID, progress: { current: 1 } });

      const first = await call();
      expect(first).toEqual({ applied: false, reason: 'not-found' });
      for (let i = 0; i < 50; i++) {
        expect(await call()).toEqual({ applied: false, reason: 'not-found', suppressed: true });
      }
      // One round only: the job by id, then the command that may name it.
      expect(db.select).toHaveBeenCalledTimes(2);
    });

    it('flags repeated non-UUID commandIds as suppressed (first is not)', async () => {
      const call = () =>
        applyBackupProgress({ agentId: 'agent-1', commandId: 'restore-cmd-1', progress: {} });
      expect(await call()).toEqual({ applied: false, reason: 'invalid-command-id' });
      expect(await call()).toEqual({ applied: false, reason: 'invalid-command-id', suppressed: true });
    });

    it('re-checks the DB after the window so a job created later is picked up', async () => {
      vi.useFakeTimers();
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      const call = () =>
        applyBackupProgress({ agentId: 'agent-1', commandId: NOT_FOUND_UUID, progress: { current: 1 } });
      await call();
      await call();
      expect(db.select).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(11_000);
      await call();
      expect(db.select).toHaveBeenCalledTimes(4);
    });

    it('keys per agent + commandId', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([]) as any);
      await applyBackupProgress({ agentId: 'agent-1', commandId: NOT_FOUND_UUID, progress: {} });
      const other = await applyBackupProgress({ agentId: 'agent-2', commandId: NOT_FOUND_UUID, progress: {} });
      expect(other).toEqual({ applied: false, reason: 'not-found' });
      expect(db.select).toHaveBeenCalledTimes(4);
    });

    it('never negative-caches a matched job', async () => {
      vi.mocked(db.select).mockReturnValue(selectChain([{
        id: 'job-1', deviceId: 'dev-1', agentId: 'agent-1', status: 'running',
      }]) as any);
      vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);
      for (let i = 0; i < 3; i++) {
        expect(await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress: { current: i } }))
          .toEqual({ applied: true });
      }
      expect(db.select).toHaveBeenCalledTimes(3);
    });
  });

  it('drops an invalid progress payload without throwing', async () => {
    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 'not-a-number' as unknown as number },
    });

    expect(result).toEqual({ applied: false, reason: 'invalid-payload' });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('drops progress on a concurrent terminal transition between select and the guarded update', async () => {
    // The row is `running` at select time, but the guarded UPDATE (which carries
    // inArray(status, IN_FLIGHT)) matches zero rows because the job transitioned
    // to a terminal status in between. Dropping the `inArray` guard from the
    // UPDATE would let this write through and make this test fail.
    vi.mocked(db.select).mockReturnValue(
      selectChain([
        { id: 'job-1', deviceId: 'device-1', agentId: 'agent-1', status: 'running' },
      ]) as any
    );
    vi.mocked(db.update).mockReturnValue(updateChain([]) as any);

    const result = await applyBackupProgress({
      agentId: 'agent-1',
      commandId: JOB_UUID,
      progress: { current: 100, total: 200 },
    });

    expect(result).toEqual({ applied: false, reason: 'terminal-status' });
    expect(refreshDispatchedExpectationMock).not.toHaveBeenCalled();
  });
});

describe('tryParseBackupResultPayload', () => {
  it('parses a JSON string in result.result', () => {
    expect(tryParseBackupResultPayload('{"started":true}', undefined)).toEqual({ started: true });
  });

  it('falls back to result.stdout when result.result is absent', () => {
    expect(tryParseBackupResultPayload(undefined, '{"started":true}')).toEqual({ started: true });
  });

  it('unwraps output an older agent encoded twice, and leaves plain text alone', () => {
    expect(tryParseBackupResultPayload(undefined, JSON.stringify('{"queued":true}'))).toEqual({ queued: true });
    expect(tryParseBackupResultPayload(undefined, '"done"')).toBe('done');
  });

  it('returns undefined (no throw) on malformed JSON', () => {
    expect(tryParseBackupResultPayload('not-json{', undefined)).toBeUndefined();
  });

  it('passes through a non-string payload unchanged', () => {
    expect(tryParseBackupResultPayload({ started: true }, undefined)).toEqual({ started: true });
  });
});

describe('isBackupStartedAck', () => {
  it('recognizes a plain started-ack payload', () => {
    expect(isBackupStartedAck({ started: true })).toBe(true);
  });

  it('rejects a terminal completion payload', () => {
    expect(isBackupStartedAck({ snapshotId: 'snap-1', filesBackedUp: 10 })).toBe(false);
  });

  it('rejects non-object payloads', () => {
    expect(isBackupStartedAck(undefined)).toBe(false);
    expect(isBackupStartedAck('started')).toBe(false);
    expect(isBackupStartedAck(null)).toBe(false);
  });
});

describe('isLegacyBackupTimeoutResult', () => {
  it('recognizes the legacy 10-minute forwardToBackupHelper timeout', () => {
    expect(
      isLegacyBackupTimeoutResult({ status: 'failed', error: 'command timed out after 10m0s' })
    ).toBe(true);
  });

  it('checks stderr when error is absent', () => {
    expect(
      isLegacyBackupTimeoutResult({ status: 'timeout', stderr: 'Command timed out' })
    ).toBe(true);
  });

  it('does not match a completed result', () => {
    expect(
      isLegacyBackupTimeoutResult({ status: 'completed', error: 'command timed out' })
    ).toBe(false);
  });

  it('does not match a genuine (non-timeout) failure', () => {
    expect(
      isLegacyBackupTimeoutResult({ status: 'failed', error: 'disk full' })
    ).toBe(false);
  });
});

describe('applyBackupStartedAck', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    refreshDispatchedExpectationMock.mockResolvedValue(true);
  });

  it('sets lastKeepaliveAt/updatedAt (liveness, not progress) on an in-flight job and refreshes the expectation', async () => {
    vi.mocked(db.update).mockReturnValue(updateChain([{ id: 'job-1' }]) as any);

    const result = await applyBackupStartedAck({ jobId: 'job-1', deviceId: 'device-1' });

    expect(result).toBe(true);
    const updateCall = vi.mocked(db.update).mock.results[0]!.value;
    expect(updateCall.set).toHaveBeenCalledWith(
      expect.objectContaining({ lastKeepaliveAt: expect.any(Date), updatedAt: expect.any(Date) })
    );
    expect(updateCall.set.mock.calls[0][0]).not.toHaveProperty('lastProgressAt');
    expect(refreshDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'job-1');
  });

  it('does not refresh the expectation when the job is no longer in flight', async () => {
    vi.mocked(db.update).mockReturnValue(updateChain([]) as any);

    const result = await applyBackupStartedAck({ jobId: 'job-1', deviceId: 'device-1' });

    expect(result).toBe(false);
    expect(refreshDispatchedExpectationMock).not.toHaveBeenCalled();
  });
});


describe('queued backup lifecycle', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('recognizes queued acknowledgements without treating terminal data as admission', () => {
    expect(isBackupQueuedAck({ queued: true })).toBe(true);
    for (const payload of [null, [], 'queued', { queued: false }, { started: true }, { status: 'completed' }]) {
      expect(isBackupQueuedAck(payload)).toBe(false);
    }
  });

  it.each(['queued', 'starting', 'uploading', 'scanning', undefined])('guards %s lifecycle updates by owning agent and in-flight state', async (phase) => {
    vi.mocked(db.select).mockReturnValue(selectChain([{ id: JOB_UUID, deviceId: 'device-1', agentId: 'agent-1', status: 'pending' }]) as any);
    const update = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress: { phase } });
    const changes = update.set.mock.calls[0][0];
    expect(changes.lastKeepaliveAt).toBeInstanceOf(Date);
    // The database evaluates these guards atomically against the latest row,
    // not the SELECT snapshot: late queued messages cannot demote starting.
    const startedAt = JSON.stringify(changes.startedAt);
    expect(startedAt).toContain('lastKeepaliveAt');
    expect(startedAt).toContain('IS NULL');
    expect(startedAt).toContain('ELSE');
    if (phase !== 'queued') {
      expect(changes.status).toBe('running');
      expect(startedAt).toContain("= 'pending'");
    } else {
      expect(JSON.stringify(changes.status)).toContain("'pending'::backup_status ELSE");
    }
    expect(JSON.stringify(update.where.mock.calls[0][0])).toContain('running');
    expect(refreshDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', JOB_UUID);
  });

  it('does not apply queued/starting signals from a different device agent', async () => {
    vi.mocked(db.select).mockReturnValue(selectChain([{ id: JOB_UUID, agentId: 'owner', status: 'pending' }]) as any);
    for (const phase of ['queued', 'starting']) {
      expect(await applyBackupProgress({ agentId: 'other', commandId: JOB_UUID, progress: { phase } }))
        .toEqual({ applied: false, reason: 'agent-mismatch' });
    }
    expect(db.update).not.toHaveBeenCalled();
  });

  it('queued ack preserves an already-started row through an atomic first-signal guard', async () => {
    const update = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    await applyBackupStartedAck({ jobId: JOB_UUID, deviceId: 'device-1', queued: true });
    expect(JSON.stringify(update.set.mock.calls[0][0].status)).toContain('IS NULL');
    expect(JSON.stringify(update.set.mock.calls[0][0].startedAt)).toContain('ELSE');
    expect(refreshDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', JOB_UUID);
  });
});

describe('file restore progress', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetUnmatchedBackupProgressCache();
  });

  function sentRestore(age: number, restoreProgress?: Record<string, unknown>) {
    const chain = selectChain([]);
    chain.for = vi.fn().mockResolvedValue([{
      deviceId: 'device-1', executedAt: new Date(Date.now() - age), restoreProgress,
    }]);
    vi.mocked(db.select).mockReturnValue(chain as never);
    return chain.where;
  }

  it('keeps the job restoring while later files download and tracks the raw phase for timeouts', async () => {
    const chain = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(chain as never);
    const dialect = new PgDialect();
    let prior: Record<string, unknown> | undefined;
    for (const [phase, filesRestored, label] of [
      ['downloading', 0, 'downloading'], ['installing', 0, 'restoring'],
      ['checking', 0, 'restoring'], ['restoring', 1, 'restoring'],
      ['downloading', 1, 'restoring'], ['checking', 2, 'restoring'],
    ] as const) {
      sentRestore(1000, prior);
      chain.set.mockClear();
      const result = await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID,
        progress: { phase, current: 1, filesRestored, bytesRestored: filesRestored * 100 } });
      expect(result.applied).toBe(true);
      prior = JSON.parse(String(dialect.sqlToQuery(chain.set.mock.calls[0][0].payload).params.at(-1)));
      expect(prior?.phase).toBe(phase);
      expect(dialect.sqlToQuery(chain.set.mock.calls[2][0].targetConfig).params).toContain(label);
    }
  });

  it('accepts a new phase once per file even when phases alternate', async () => {
    const chain = updateChain([{ id: JOB_UUID }]);
    vi.mocked(db.update).mockReturnValue(chain as never);
    let prior: Record<string, unknown> | undefined;
    for (const [phase, current, applied] of [['checking', 1, true], ['installing', 1, true], ['checking', 1, false], ['checking', 2, true]] as const) {
      sentRestore(1000, prior);
      chain.set.mockClear();
      const result = await applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID,
        progress: { phase, current, filesRestored: 0, bytesRestored: 0 } });
      expect(result.applied).toBe(applied);
      if (applied) prior = JSON.parse(String(new PgDialect().sqlToQuery(chain.set.mock.calls[0][0].payload).params.at(-1)));
    }
  });

  it('ignores repeated counters and stops after seven days plus reply grace', async () => {
    const progress = { phase: 'checking', current: 10, filesRestored: 1, bytesRestored: 12, bytesProcessed: 300 };
    const send = () => applyBackupProgress({ agentId: 'agent-1', commandId: JOB_UUID, progress });
    const chain = updateChain([{ deviceId: 'device-1' }]);
    vi.mocked(db.update).mockReturnValue(chain as never);
    sentRestore(1000, progress);
    await send();
    expect(db.update).not.toHaveBeenCalled();
    const week = 7 * 86_400_000;
    sentRestore(week + 300_000, { ...progress, elapsedMs: week - 1000 });
    progress.bytesProcessed++;
    await send();
    expect(db.update).not.toHaveBeenCalled();
    sentRestore(36 * 60_000);
    await send();
    expect(db.update).not.toHaveBeenCalled();
    sentRestore(week - 60_000, { ...progress, bytesProcessed: 300, elapsedMs: week - 61_000 });
    expect((await send()).applied).toBe(true);
    const deadline = new PgDialect().sqlToQuery(chain.set.mock.calls[1][0].deadline).params.at(-1);
    expect(Date.parse(String(deadline))).toBeLessThanOrEqual(Date.now() + 360_000);
  });

  it('refreshes the command clock and saves completed counts while reading the manifest', async () => {
    const where = vi.fn().mockReturnValue({ returning: async () => [{ deviceId: 'device-1' }] });
    const set = vi.fn().mockReturnValue({ where });
    vi.mocked(db.update).mockReturnValue({ set } as never);
    const filter = sentRestore(1000);
    const result = await applyBackupProgress({
      agentId: 'agent-1', commandId: JOB_UUID,
      progress: { phase: 'reading_manifest', filesRestored: 0, bytesRestored: 0 },
    });
    expect(result.applied).toBe(true);
    const dialect = new PgDialect();
    const commandFilter = dialect.sqlToQuery(filter.mock.calls[0]![0]);
    expect(commandFilter.params).toEqual(expect.arrayContaining([
      'sent', 'backup_restore', 'agent-1', JOB_UUID, 'restores.commandId', 'pending', 'running',
    ]));
    expect(dialect.sqlToQuery(where.mock.calls[1]![0]).params).toEqual(
      expect.arrayContaining([JOB_UUID, 'device-1', 'snapshot_read', 'sessions.revokedAt', 'sessions.expiresAt']),
    );
    expect(dialect.sqlToQuery(set.mock.calls[2]![0].targetConfig).params).toContain('reading_manifest');
    expect(set.mock.calls[0]![0]).not.toHaveProperty('executedAt');
    expect(set.mock.calls[0]![0]).toHaveProperty('payload');
    expect(dialect.sqlToQuery(set.mock.calls[0]![0].payload).sql).toContain('jsonb_set');
    const session = set.mock.calls[1]![0];
    for (const field of ['maxCalls', 'maxResolvedObjects']) {
      const budget = dialect.sqlToQuery(session[field]);
      expect(budget.params).toEqual([
        `sessions.${field}`, 100, expect.any(String), 'sessions.createdAt', 120,
        'sessions.deadline', 'sessions.createdAt', 120,
      ]);
      expect(budget.sql.match(/ceil\(/g)).toHaveLength(2);
    }
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      restoredFiles: expect.anything(), restoredSize: expect.anything(), targetConfig: expect.anything(),
    }));
  });

  it('does not touch jobs when the agent owns no matching sent restore', async () => {
    const set = vi.fn().mockReturnValue({ where: () => ({ returning: async () => [] }) });
    vi.mocked(db.update).mockReturnValue({ set } as never);
    const chain = selectChain([]);
    chain.for = vi.fn().mockResolvedValue([]);
    vi.mocked(db.select).mockReturnValue(chain as never);
    const result = await applyBackupProgress({
      agentId: 'other-agent', commandId: JOB_UUID,
      progress: { filesRestored: 2, bytesRestored: 100 },
    });
    expect(result.applied).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });
});

it('adds omitted restricted paths to earlier omissions', () => {
  expect(boundCriticalResultLists({ securityDescriptorQuarantinedPaths: Array(120).fill('x'),
    securityDescriptorQuarantinedPathsOmitted: 4 })).toMatchObject({ securityDescriptorQuarantinedPathsOmitted: 24 });
});

it('fences sent restore expiry against the observed progress including missing progress', () => {
  const source = readFileSync(new URL('../jobs/staleCommandReaper.ts', import.meta.url), 'utf8');
  const guard = source.slice(source.indexOf('const observedGuard'), source.indexOf('.where(observedGuard)'));
  expect(guard).toContain('BACKUP_RESTORE');
  expect(guard).toContain("->'restoreProgress' IS NOT DISTINCT FROM");
  expect(guard).toContain('?? null');
});
