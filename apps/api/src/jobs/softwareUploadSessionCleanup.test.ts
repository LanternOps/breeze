import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock, upsertMock, getRepeatableJobsMock, removeRepeatableByKeyMock,
  selectMock, deleteMock, unlinkMock, readdirMock, statMock, dirLstatMock, realpathMock,
  withSystemDbAccessContextMock, capturedWorkerProcessor,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  upsertMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(async () => []),
  removeRepeatableByKeyMock: vi.fn(),
  selectMock: vi.fn(),
  deleteMock: vi.fn(),
  unlinkMock: vi.fn(async () => undefined),
  readdirMock: vi.fn(async (_dir?: string): Promise<string[]> => []),
  statMock: vi.fn(async (_path?: string): Promise<{ mtimeMs: number; ctimeMs?: number; isFile: () => boolean }> => ({ mtimeMs: 0, ctimeMs: 0, isFile: () => true })),
  // The upload directory itself, and where it resolves to.
  dirLstatMock: vi.fn(async (): Promise<{ isDirectory: () => boolean; isSymbolicLink: () => boolean; isFile: () => boolean }> =>
    ({ isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false })),
  realpathMock: vi.fn(async (p: string) => p),
  withSystemDbAccessContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  capturedWorkerProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor(public name: string) {}
    upsertJobScheduler = (...args: unknown[]) => upsertMock(...(args as []));
    add = (...args: unknown[]) => addMock(...(args as []));
    getRepeatableJobs = () => getRepeatableJobsMock();
    removeRepeatableByKey = (...args: unknown[]) => removeRepeatableByKeyMock(...(args as []));
    close = vi.fn();
  },
  Worker: class {
    constructor(public name: string, processor: (job: unknown) => Promise<unknown>) {
      capturedWorkerProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

// stat and lstat share one mock: a test describes the entry, whichever call reads it. A test names the
// directory's entries through `readdirMock`, whether the code lists it whole or streams it through `opendir`.
vi.mock('node:fs/promises', () => ({
  unlink: unlinkMock,
  readdir: readdirMock,
  opendir: async (dir: string) => {
    const names = await readdirMock(dir);
    return {
      async *[Symbol.asyncIterator]() {
        for (const name of names) yield { name };
      },
      close: async () => undefined,
    };
  },
  stat: statMock,
  lstat: async (p: string) => (p.endsWith('breeze-uploads') ? dirLstatMock() : statMock(p)),
  realpath: (p: string) => realpathMock(p),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

// Wrap the condition builders in spies (behavior preserved, same pattern as
// software.test.ts) so tests can assert BOTH reap conditions — idle and
// absolute age — are built, independently, with the right cutoffs.
vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm');
  return { ...actual, lt: vi.fn(actual.lt), or: vi.fn(actual.or) };
});
import { lt, or } from 'drizzle-orm';

vi.mock('../db', () => ({
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => withSystemDbAccessContextMock(fn),
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
  },
}));

vi.mock('../db/schema', () => ({
  softwareUploadSessions: {
    id: 'id', tempPath: 'temp_path',
    lastActivityAt: 'last_activity_at', createdAt: 'created_at',
  },
}));

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureException } from '../services/sentry';
import {
  initializeSoftwareUploadSessionCleanupWorker,
  __testOnly,
} from './softwareUploadSessionCleanup';

describe('softwareUploadSessionCleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    getRepeatableJobsMock.mockResolvedValue([]);
    selectMock.mockReset();
    readdirMock.mockResolvedValue([]);
    statMock.mockResolvedValue({ mtimeMs: 0, ctimeMs: 0, isFile: () => true });
    dirLstatMock.mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false });
    realpathMock.mockImplementation(async (p: string) => p);
    delete process.env.SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED;
    delete process.env.SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS;
    delete process.env.SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS;
  });

  it('registers an hourly repeatable job with a fixed jobId', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    expect(upsertMock).toHaveBeenCalledWith(
      __testOnly.REPEAT_JOB_ID,
      { pattern: __testOnly.HOURLY_CRON },
      expect.objectContaining({ name: __testOnly.JOB_NAME }),
    );
  });

  it('skips scheduling when disabled via env', async () => {
    process.env.SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED = 'false';
    await initializeSoftwareUploadSessionCleanupWorker();
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('deletes the stale rows (conditionally) then unlinks each returned temp file, at system scope', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    const stale = [
      { id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' },
      { id: 's-2', tempPath: '/tmp/breeze-uploads/session-s-2.part' },
    ];
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve(stale) }),
    });
    deleteMock.mockReturnValueOnce({
      where: () => ({ returning: () => Promise.resolve(stale) }),
    });

    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });
    // One system-scope transaction for the reap. The orphan sweep opens one only
    // per batch of row lookups, and an empty upload directory needs none.
    expect(withSystemDbAccessContextMock).toHaveBeenCalledTimes(1);
    expect(unlinkMock).toHaveBeenCalledTimes(2);
    expect(unlinkMock).toHaveBeenCalledWith('/tmp/breeze-uploads/session-s-1.part');
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ deletedCount: 2 });
    // The SELECT and the DELETE share the same computed reap condition
    // (built once, reused) rather than each calling or(...) independently.
    expect(or).toHaveBeenCalledTimes(1);
  });

  it('reports a non-ENOENT unlink failure via captureException but still deletes the row', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    const stale = [{ id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' }];
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve(stale) }),
    });
    deleteMock.mockReturnValueOnce({
      where: () => ({ returning: () => Promise.resolve(stale) }),
    });
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    unlinkMock.mockRejectedValueOnce(eacces);

    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

    expect(captureException).toHaveBeenCalledWith(eacces);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ deletedCount: 1 });
  });

  it('a missing temp file (ENOENT) is treated as success, not reported', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    const stale = [{ id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' }];
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve(stale) }),
    });
    deleteMock.mockReturnValueOnce({
      where: () => ({ returning: () => Promise.resolve(stale) }),
    });
    const enoent = Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
    unlinkMock.mockRejectedValueOnce(enoent);

    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

    expect(captureException).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deletedCount: 1 });
  });

  it('a session revived between SELECT and DELETE (conditional delete matches fewer rows) is neither deleted nor unlinked for the survivor', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    const stale = [
      { id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' },
      { id: 's-2', tempPath: '/tmp/breeze-uploads/session-s-2.part' },
    ];
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve(stale) }),
    });
    // s-2's last_activity_at advanced past the idle cutoff between the
    // SELECT and the DELETE (a legitimate chunk append resumed it) — the
    // conditional DELETE's repeated cutoff predicate excludes it from the
    // returned rows, simulating that race.
    deleteMock.mockReturnValueOnce({
      where: () => ({ returning: () => Promise.resolve([stale[0]]) }),
    });

    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

    expect(unlinkMock).toHaveBeenCalledTimes(1);
    expect(unlinkMock).toHaveBeenCalledWith('/tmp/breeze-uploads/session-s-1.part');
    expect(unlinkMock).not.toHaveBeenCalledWith('/tmp/breeze-uploads/session-s-2.part');
    expect(result).toMatchObject({ deletedCount: 1 });
  });

  it('reaps on BOTH ceilings independently: idle (2h, last_activity_at) OR absolute age (24h, created_at)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-02T12:00:00.000Z'));
    await initializeSoftwareUploadSessionCleanupWorker();
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve([]) }),
    });

    await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

    // Idle condition: last_activity_at < now - 2h.
    expect(lt).toHaveBeenCalledWith(
      'last_activity_at',
      new Date('2026-08-02T10:00:00.000Z'),
    );
    // Absolute-lifetime condition: created_at < now - 24h — fires even for a
    // session that keeps itself warm forever.
    expect(lt).toHaveBeenCalledWith(
      'created_at',
      new Date('2026-08-01T12:00:00.000Z'),
    );
    // The two conditions are OR'd — either alone is sufficient to reap.
    expect(or).toHaveBeenCalledTimes(1);
  });

  it('honors both env knobs independently', async () => {
    process.env.SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS = '6';
    process.env.SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS = '48';
    expect(__testOnly.getIdleTtlHours()).toBe(6);
    expect(__testOnly.getMaxAgeHours()).toBe(48);

    process.env.SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS = 'garbage';
    process.env.SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS = '-1';
    expect(__testOnly.getIdleTtlHours()).toBe(__testOnly.DEFAULT_IDLE_TTL_HOURS);
    expect(__testOnly.getMaxAgeHours()).toBe(__testOnly.DEFAULT_MAX_AGE_HOURS);
  });

  it('is a no-op when nothing is stale', async () => {
    await initializeSoftwareUploadSessionCleanupWorker();
    selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve([]) }),
    });
    const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });
    expect(unlinkMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deletedCount: 0 });
  });
  describe('orphan temp file sweep', () => {
    const DIR = join(tmpdir(), 'breeze-uploads');
    const ORPHAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const LIVE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const noStaleRows = () => selectMock.mockReturnValueOnce({
      from: () => ({ where: () => Promise.resolve([]) }),
    });
    const liveRows = (rows: Array<{ id: string }>) => {
      selectMock.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(rows) }) });
    };

    it('removes a session temp file that no session row references', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      readdirMock.mockResolvedValueOnce([
        `session-${ORPHAN}.part`,
        `session-${LIVE}.part`,
        // A legacy multipart staging file past the session age limit goes too
        // (#14327); anything else in the directory is never touched.
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc.upload',
        'notes.txt',
      ]);
      liveRows([{ id: LIVE }]);
      liveRows([]); // the legacy file's lookup

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(readdirMock).toHaveBeenCalledWith(DIR);
      expect(unlinkMock).toHaveBeenCalledTimes(2);
      expect(unlinkMock).toHaveBeenCalledWith(join(DIR, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc.upload'));
      expect(unlinkMock).toHaveBeenCalledWith(join(DIR, `session-${ORPHAN}.part`));
      expect(result).toMatchObject({ deletedCount: 0, orphanFilesRemoved: 2 });
    });

    // Every run streams the directory from the top. Files a live session
    // still references (or that cannot be removed) do not use up the run, so
    // an orphan listed after many of them is still reached.
    it('reaches an orphan listed after more referenced files than one run removes', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      const referenced = Array.from({ length: 10_000 }, (_, i) =>
        `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      readdirMock.mockResolvedValueOnce([
        ...referenced.map((id) => `session-${id}.part`),
        `session-${ORPHAN}.part`,
      ]);
      const referencedRows = referenced.map((id) => ({ id }));
      selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve(referencedRows) }) });

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(unlinkMock).toHaveBeenCalledTimes(1);
      expect(unlinkMock).toHaveBeenCalledWith(join(DIR, `session-${ORPHAN}.part`));
      expect(result).toMatchObject({ orphanFilesRemoved: 1 });
    });

    it('leaves an unreferenced temp file modified within the idle window', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      readdirMock.mockResolvedValueOnce([`session-${ORPHAN}.part`]);
      liveRows([]);
      statMock.mockResolvedValueOnce({ mtimeMs: Date.now(), isFile: () => true });

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(unlinkMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ orphanFilesRemoved: 0 });
    });

    it('a missing upload directory is not an error', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      readdirMock.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(captureException).not.toHaveBeenCalled();
      expect(result).toMatchObject({ deletedCount: 0, orphanFilesRemoved: 0 });
    });

    it('runs the sweep after the reap transaction has finished, outside any transaction', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      const events: string[] = [];
      withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => {
        events.push('begin');
        try {
          return await fn();
        } finally {
          events.push('end');
        }
      });
      const stale = [{ id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' }];
      selectMock.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(stale) }) });
      deleteMock.mockImplementationOnce(() => {
        events.push('delete');
        return { where: () => ({ returning: () => Promise.resolve(stale) }) };
      });
      readdirMock.mockImplementationOnce(async () => {
        events.push('readdir');
        return [];
      });

      try {
        await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });
      } finally {
        withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
      }

      expect(events).toEqual(['begin', 'delete', 'end', 'readdir']);
    });

    it('reads the directory and touches files with no transaction open; only each row lookup runs in one', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      const events: string[] = [];
      let open = false;
      withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => {
        open = true;
        try {
          return await fn();
        } finally {
          open = false;
        }
      });
      const at = (label: string) => events.push(open ? `${label}:in-transaction` : label);
      readdirMock.mockImplementationOnce(async () => {
        at('readdir');
        return [`session-${ORPHAN}.part`];
      });
      selectMock.mockImplementationOnce(() => ({
        from: () => ({ where: () => { at('lookup'); return Promise.resolve([]); } }),
      }));
      statMock.mockImplementationOnce(async () => {
        at('lstat');
        return { mtimeMs: 0, isFile: () => true };
      });
      unlinkMock.mockImplementationOnce(async () => {
        at('unlink');
      });

      try {
        const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });
        expect(result).toMatchObject({ orphanFilesRemoved: 1 });
      } finally {
        withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
      }

      expect(events).toEqual(['readdir', 'lookup:in-transaction', 'lstat', 'unlink']);
    });

    it('a failed directory read is reported and the reap result is still returned', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      const stale = [{ id: 's-1', tempPath: '/tmp/breeze-uploads/session-s-1.part' }];
      selectMock.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(stale) }) });
      deleteMock.mockReturnValueOnce({
        where: () => ({ returning: () => Promise.resolve(stale) }),
      });
      const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      readdirMock.mockRejectedValueOnce(eacces);

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(result).toMatchObject({ deletedCount: 1, orphanFilesRemoved: 0 });
      expect(captureException).toHaveBeenCalledWith(eacces);
    });

    it('leaves an entry with a session file name that is not a regular file, without reporting it', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      readdirMock.mockResolvedValueOnce([`session-${ORPHAN}.part`]);
      liveRows([]);
      // A directory (or a link) that happens to carry a session file's name.
      statMock.mockResolvedValueOnce({ mtimeMs: 0, isFile: () => false });

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(unlinkMock).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(result).toMatchObject({ orphanFilesRemoved: 0 });
    });

    describe('legacy multipart staging files', () => {
      const LEGACY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const LEGACY_FILE = `${LEGACY}.upload`;
      const run = () => capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });
      const hoursAgo = (h: number) => Date.now() - h * 3_600_000;

      it('a failed row lookup is reported and does not fail the run', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        readdirMock.mockResolvedValueOnce([LEGACY_FILE, `session-${ORPHAN}.part`]);
        const down = new Error('connection refused');
        selectMock.mockImplementation(() => ({ from: () => ({ where: () => Promise.reject(down) }) }));

        await expect(run()).resolves.toMatchObject({ deletedCount: 0, orphanFilesRemoved: 0 });
        expect(captureException).toHaveBeenCalledWith(down);
        expect(unlinkMock).not.toHaveBeenCalled();
      });

      it('leaves a file whose status changed within the age limit, however old its modification time', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        readdirMock.mockResolvedValueOnce([LEGACY_FILE]);
        liveRows([]);
        statMock.mockResolvedValueOnce({ mtimeMs: hoursAgo(48), ctimeMs: hoursAgo(1), isFile: () => true });

        const result = await run();

        expect(unlinkMock).not.toHaveBeenCalled();
        expect(result).toMatchObject({ orphanFilesRemoved: 0 });
      });

      it('leaves a file modified within the age limit, however old its status change', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        readdirMock.mockResolvedValueOnce([LEGACY_FILE]);
        liveRows([]);
        statMock.mockResolvedValueOnce({ mtimeMs: hoursAgo(1), ctimeMs: hoursAgo(48), isFile: () => true });

        expect(await run()).toMatchObject({ orphanFilesRemoved: 0 });
        expect(unlinkMock).not.toHaveBeenCalled();
      });

      it('leaves a file a session row names, by path or by id', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        const BY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        readdirMock.mockResolvedValueOnce([LEGACY_FILE, `${BY_ID}.upload`]);
        liveRows([
          { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', tempPath: join(DIR, LEGACY_FILE) } as { id: string },
          { id: BY_ID, tempPath: '/elsewhere' } as { id: string },
        ]);

        expect(await run()).toMatchObject({ orphanFilesRemoved: 0 });
        expect(unlinkMock).not.toHaveBeenCalled();
      });

      it('skips legacy files in a directory that is a symbolic link, and still sweeps session files there', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        dirLstatMock.mockResolvedValue({ isDirectory: () => false, isSymbolicLink: () => true, isFile: () => false });
        readdirMock.mockResolvedValueOnce([LEGACY_FILE, `session-${ORPHAN}.part`]);
        selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve([]) }) });

        const result = await run();

        expect(unlinkMock).toHaveBeenCalledTimes(1);
        expect(unlinkMock).toHaveBeenCalledWith(join(DIR, `session-${ORPHAN}.part`));
        expect(result).toMatchObject({ orphanFilesRemoved: 1 });
      });

      it('skips legacy files in a directory that resolves somewhere else', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        realpathMock.mockImplementation(async (p: string) => (p === DIR ? '/srv/other' : p));
        readdirMock.mockResolvedValueOnce([LEGACY_FILE]);
        selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve([]) }) });

        expect(await run()).toMatchObject({ orphanFilesRemoved: 0 });
        expect(unlinkMock).not.toHaveBeenCalled();
      });

      // 100 young files in the first batch leave the run 100 short of a whole
      // batch when the last batch starts: it stops at the limit, not at its end.
      const young = (i: number) => `99999999-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const legacyNames = (n: number, prefix = '00000000') => Array.from({ length: n }, (_, i) =>
        `${prefix}-0000-4000-8000-${String(i).padStart(12, '0')}.upload`);
      const sessionNames = (n: number, prefix = '11111111') => Array.from({ length: n }, (_, i) =>
        `session-${prefix}-1111-4111-8111-${String(i).padStart(12, '0')}.part`);
      const youngIsRecent = () => statMock.mockImplementation(async (p?: string) => (
        p?.includes('99999999-') ? { mtimeMs: Date.now(), ctimeMs: Date.now(), isFile: () => true } : { mtimeMs: 0, ctimeMs: 0, isFile: () => true }));

      it('never removes more than the run limit when a session batch starts near it', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        youngIsRecent();
        readdirMock.mockResolvedValueOnce([
          ...Array.from({ length: 100 }, (_, i) => `${young(i)}.upload`),
          ...legacyNames(9_900),
          ...sessionNames(500),
        ]);
        selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve([]) }) });

        const result = await run();

        expect(unlinkMock).toHaveBeenCalledTimes(10_000);
        expect(result).toMatchObject({ orphanFilesRemoved: 10_000 });
      });

      it('never removes more than the run limit when a legacy batch starts near it', async () => {
        await initializeSoftwareUploadSessionCleanupWorker();
        noStaleRows();
        youngIsRecent();
        readdirMock.mockResolvedValueOnce([
          ...Array.from({ length: 100 }, (_, i) => `session-${young(i)}.part`),
          ...sessionNames(400),
          ...legacyNames(10_000),
        ]);
        selectMock.mockReturnValue({ from: () => ({ where: () => Promise.resolve([]) }) });

        const result = await run();

        expect(unlinkMock).toHaveBeenCalledTimes(10_000);
        expect(result).toMatchObject({ orphanFilesRemoved: 10_000 });
    });
    });

    it('reports a failed orphan unlink and keeps going', async () => {
      await initializeSoftwareUploadSessionCleanupWorker();
      noStaleRows();
      const SECOND = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      readdirMock.mockResolvedValueOnce([`session-${ORPHAN}.part`, `session-${SECOND}.part`]);
      liveRows([]);
      const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      unlinkMock.mockRejectedValueOnce(eacces);

      const result = await capturedWorkerProcessor.current!({ name: __testOnly.JOB_NAME });

      expect(captureException).toHaveBeenCalledWith(eacces);
      expect(unlinkMock).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ orphanFilesRemoved: 1 });
    });
  });
});
