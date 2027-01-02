import { describe, expect, it } from 'vitest';
import { forecastBackupFinish, withoutDiscardNote, type UnfinishedRun } from './backupUnfinishedNotice';

const HOUR = 60 * 60 * 1000;
const GB = 1024 ** 3;
const issuedAt = new Date('2026-12-01T20:00:00Z');
const at = (hours: number) => new Date(issuedAt.getTime() + hours * HOUR);

/** A run from `from` to `to` (hours after the first one began) that ended with this much uploaded in all. */
function run(from: number, to: number, doneGb: number, over: Partial<UnfinishedRun> = {}): UnfinishedRun {
  return {
    createdAt: at(from), startedAt: at(from), completedAt: at(to), lastProgressAt: at(to),
    totalSize: 1800 * GB, bytesProcessed: doneGb * GB, transferredSize: null,
    totalFiles: 4_000_000, fileCount: Math.round((4_000_000 * doneGb) / 1800), ...over,
  };
}
const forecast = (runs: UnfinishedRun[], nowHours: number) => forecastBackupFinish({ issuedAt, runs, now: at(nowHours) });

describe('forecastBackupFinish', () => {
  // 1.8 TB at 5 MB/s, eight hours a night: twelve nights of work, five nights of time.
  const nightly = [run(0, 8, 140), run(24, 32, 280)];

  it('says how long the rest takes and how long there is, after the second night', () => {
    expect(forecast(nightly, 32)).toEqual({ needHours: 174, leftHours: 76 });
  });

  it('counts the time left from now, not from the end of the run', () => {
    expect(forecast(nightly, 42)).toEqual({ needHours: 174, leftHours: 66 });
  });

  it('takes the runs in any order', () => {
    expect(forecast([...nightly].reverse(), 32)).toEqual({ needHours: 174, leftHours: 76 });
  });

  it('reads an older agent, which reports everything done so far as transferred', () => {
    const older = nightly.map((r) => ({ ...r, transferredSize: r.bytesProcessed, bytesProcessed: null }));
    expect(forecast(older, 32)).toEqual({ needHours: 174, leftHours: 76 });
  });

  it('keeps what earlier runs uploaded when the last one stopped while it checked that', () => {
    const checked = run(48, 50, 0, { bytesProcessed: null, transferredSize: 0, fileCount: 0 });
    expect(forecast([...nightly, checked], 50)).toEqual({ needHours: 271, leftHours: 58 });
  });

  // The device works off its backups one after another.
  it('does not count the time a run waited in line as time it worked', () => {
    // Ten hours of waiting, then a day of work for a tenth of the backup.
    expect(forecast([run(10, 34, 180, { createdAt: at(0) })], 34)).toEqual({ needHours: 216, leftHours: 74 });
    // The second night waited 14 hours in line: the pause before it was 16 hours, not 30.
    expect(forecast([run(0, 8, 140), run(38, 46, 280, { createdAt: at(24) })], 46)).toEqual({ needHours: 174, leftHours: 62 });
  });

  it.each([
    ['the rest fits', [run(0, 8, 700), run(24, 32, 1400)], 32],
    // 28 h of time left, and a run that begins in it may go on for 24 h more: 45 h of work can still fit.
    ['the last run can still finish it', [run(0, 80, 1152)], 80],
    ['the first run was short', [run(0, 8, 20)], 8],
    ['the first run was short, after a long wait in line', [run(10, 13, 90, { createdAt: at(0) })], 13],
    ['a later run was short, after a long wait in line', [run(0, 5, 10), run(20, 23, 20, { createdAt: at(6) })], 23],
    ['the time is over', nightly, 109],
    ['less than an hour is left', nightly, 107.5],
    ['nothing was uploaded', [run(0, 14, 0)], 14],
    ['the size of the selection is not known', nightly.map((r) => ({ ...r, totalSize: null })), 32],
    ['the number of files is not known', nightly.map((r) => ({ ...r, totalFiles: null })), 32],
    ['the device was off for more than a day', [run(0, 8, 140), run(40, 48, 280)], 48],
    // The files so far were small ones: the few that are left can go much faster.
    ['almost all files are done and only large ones are left', nightly.map((r) => ({ ...r, fileCount: 3_900_000 })), 32],
    ['no run began', [run(0, 14, 40, { startedAt: null })], 14],
  ])('says nothing when %s', (_label, runs, now) => {
    expect(forecast(runs, now)).toBeNull();
  });
});

describe('withoutDiscardNote', () => {
  const note = "journal_discarded_other_run: an interrupted run's checkpoint for a different job was discarded; this run started a new snapshot";

  it.each([
    [note, null],
    [`${note}; 2 files changed while they were read`, '2 files changed while they were read'],
    [`backup stopped; ${note}`, 'backup stopped'],
    [`a; ${note}; b`, 'a; b'],
    [`${note} || bounded: 3 more warnings`, 'bounded: 3 more warnings'],
    [`a; ${note} || bounded: 3 more warnings`, 'a || bounded: 3 more warnings'],
    [`${note}\nBackup stalled`, 'Backup stalled'],
    [note.replace('different job', 'different snapshot'), null],
  ])('drops the agent\'s own line about the earlier run from a run that says it in words', (text, rest) => {
    expect(withoutDiscardNote({ startedOver: true, errorLog: text, warning: text })).toMatchObject({ errorLog: rest, warning: rest });
  });

  it('keeps every text of a run that did not start over, and a line with another reason', () => {
    const kept = { startedOver: false, errorLog: note, warning: null };
    expect(withoutDiscardNote(kept)).toEqual(kept);
    const other = { startedOver: true, errorLog: note.replace('different job', 'different destination'), warning: null };
    expect(withoutDiscardNote(other)).toEqual(other);
  });
});
