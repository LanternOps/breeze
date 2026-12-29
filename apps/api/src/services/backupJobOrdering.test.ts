import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/schema', () => ({
  backupJobs: {
    id: 'backup_jobs.id',
    startedAt: 'backup_jobs.started_at',
    createdAt: 'backup_jobs.created_at',
    status: 'backup_jobs.status',
    errorLog: 'backup_jobs.error_log',
  },
}));

vi.mock('drizzle-orm', () => ({
  desc: (value: unknown) => ({ op: 'desc', value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings, values }),
}));

const {
  backupJobHistoryOrderBy,
  compareBackupRunRecency,
  latestBackupRunOrderBy,
} = await import('./backupJobOrdering');

/** Renders a mocked drizzle order term to a comparable string. */
function render(term: any): string {
  if (typeof term === 'string') return term;
  if (term.op === 'desc') return `${term.value} desc`;
  return term.strings
    .map((s: string, i: number) => s + (i < term.values.length ? render(term.values[i]) : ''))
    .join('')
    .trim();
}

function job(overrides: Partial<{ id: string; startedAt: Date | null; createdAt: Date }> = {}) {
  return {
    id: 'job-a',
    startedAt: new Date('2026-08-05T06:35:00.000Z'),
    createdAt: new Date('2026-08-05T06:32:11.829738Z'),
    ...overrides,
  };
}

describe('latestBackupRunOrderBy', () => {
  it('orders by the time of the run NULLS LAST, then created_at, then id', () => {
    const terms = latestBackupRunOrderBy.map(render);
    // started_at first; created_at stands in only for a run that ended without starting.
    expect(terms[0]).toMatch(/^coalesce\(backup_jobs\.started_at, case when .* then backup_jobs\.created_at end\) desc nulls last$/s);
    expect(terms.slice(1)).toEqual(['backup_jobs.created_at desc', 'backup_jobs.id desc']);
  });
});

describe('backupJobHistoryOrderBy', () => {
  it('keeps created_at primary but makes the order total', () => {
    expect(backupJobHistoryOrderBy.map(render)).toEqual([
      'backup_jobs.created_at desc',
      'backup_jobs.started_at desc nulls last',
      'backup_jobs.id desc',
    ]);
  });
});

describe('compareBackupRunRecency', () => {
  it('breaks an identical created_at tie in favour of the later started_at', () => {
    // The exact release-QA shape: two jobs written by one profile fan-out inside
    // a single transaction, so created_at matches to the microsecond. Ordering by
    // created_at alone is not a total order and the planner returned the OLDER
    // run first, which hid the device tab's VSS Status panel.
    const sameCreatedAt = new Date('2026-08-05T06:32:11.829738Z');
    const older = job({ id: 'job-older', createdAt: sameCreatedAt, startedAt: new Date('2026-08-05T06:32:20.000Z') });
    const newer = job({ id: 'job-newer', createdAt: sameCreatedAt, startedAt: new Date('2026-08-05T06:40:00.000Z') });

    expect([older, newer].sort(compareBackupRunRecency)[0]).toBe(newer);
    // ...and from the opposite input order, because a tie-break that depends on
    // input order is exactly the bug.
    expect([newer, older].sort(compareBackupRunRecency)[0]).toBe(newer);
  });

  it('is deterministic on id when started_at AND created_at both tie', () => {
    const startedAt = new Date('2026-08-05T06:40:00.000Z');
    const createdAt = new Date('2026-08-05T06:32:11.829738Z');
    const a = job({ id: 'aaaa', startedAt, createdAt });
    const b = job({ id: 'bbbb', startedAt, createdAt });

    expect([a, b].sort(compareBackupRunRecency).map((j) => j.id)).toEqual(['bbbb', 'aaaa']);
    expect([b, a].sort(compareBackupRunRecency).map((j) => j.id)).toEqual(['bbbb', 'aaaa']);
  });

  it('does not let a never-started job displace a real completed run', () => {
    // A `pending` job has no started_at: it has not run, so it carries no
    // snapshot, no VSS metadata and no error log. Letting it win would blank the
    // device tab every time a backup was queued.
    const completed = job({ id: 'job-completed', startedAt: new Date('2026-08-05T06:35:00.000Z'), createdAt: new Date('2026-08-05T06:32:00.000Z') });
    const pending = job({ id: 'job-pending', startedAt: null, createdAt: new Date('2026-08-05T07:00:00.000Z') });

    expect([completed, pending].sort(compareBackupRunRecency)[0]).toBe(completed);
    expect([pending, completed].sort(compareBackupRunRecency)[0]).toBe(completed);
  });

  it('puts runs that failed before they started where they were created', () => {
    const at = (time: string) => new Date(`2026-08-05T${time}:00.000Z`);
    const completed = { ...job({ id: 'completed', startedAt: at('06:35'), createdAt: at('06:32') }), status: 'completed' };
    const failed = ['07:00', '08:00', '09:00'].map((time) => ({
      ...job({ id: `failed-${time}`, startedAt: null, createdAt: at(time) }), status: 'failed', errorLog: 'Device is offline',
    }));

    expect([completed, ...failed].sort(compareBackupRunRecency).map((j) => j.id))
      .toEqual(['failed-09:00', 'failed-08:00', 'failed-07:00', 'completed']);
  });

  it.each(['Cancelled by user', 'Skipped: the previous backup is still running'])('lets no run that was taken out of the queue (%s) hide how the last run went', (errorLog) => {
    // Cancelling a queued run says nothing about the backups of the device: the failed one before it still needs attention.
    const cancelled = { ...job({ id: 'cancelled', startedAt: null, createdAt: new Date('2026-08-05T09:00:00.000Z') }), status: 'cancelled', errorLog };
    const failed = { ...job({ id: 'failed', startedAt: null, createdAt: new Date('2026-08-05T07:00:00.000Z') }), status: 'failed' };
    const running = { ...job({ id: 'running', startedAt: new Date('2026-08-05T06:35:00.000Z') }), status: 'running' };

    expect([cancelled, failed, running].sort(compareBackupRunRecency).map((j) => j.id)).toEqual(['failed', 'running', 'cancelled']);
  });

  it('keeps a run that was cancelled while it ran as the latest', () => {
    const completed = { ...job({ id: 'completed' }), status: 'completed' };
    const cancelled = { ...job({ id: 'cancelled', startedAt: new Date('2026-08-05T07:00:00.000Z') }), status: 'cancelled', errorLog: 'Cancelled by user' };
    expect([completed, cancelled].sort(compareBackupRunRecency)[0]).toBe(cancelled);
  });

  it('still surfaces a pending job when nothing has ever run', () => {
    // NULLS LAST only demotes — a device whose every job is queued must not
    // report "no backup jobs at all".
    const p1 = job({ id: 'p1', startedAt: null, createdAt: new Date('2026-08-05T06:00:00.000Z') });
    const p2 = job({ id: 'p2', startedAt: null, createdAt: new Date('2026-08-05T07:00:00.000Z') });

    expect([p1, p2].sort(compareBackupRunRecency)[0]).toBe(p2);
  });

  it('accepts ISO strings as well as Dates (JSON-decoded rows)', () => {
    const older = { id: 'a', startedAt: '2026-08-05T06:00:00.000Z', createdAt: '2026-08-05T06:00:00.000Z' };
    const newer = { id: 'b', startedAt: '2026-08-05T08:00:00.000Z', createdAt: '2026-08-05T06:00:00.000Z' };

    expect([older, newer].sort(compareBackupRunRecency)[0]).toBe(newer);
  });
});
