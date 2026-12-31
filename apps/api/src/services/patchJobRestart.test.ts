import { describe, expect, it } from 'vitest';
import { restartAfter } from './patchJobRestart';

const DONE = new Date('2026-09-01T10:00:00.000Z');
const after = (minutes: number) => new Date(DONE.getTime() + minutes * 60_000);

describe('the restart of a device after its result', () => {
  /** A heartbeat an hour after the result, from a device that started that many minutes after it. */
  const heard = (startedAfter: number, over = {}) => ({
    lastSeenAt: after(60), uptimeSeconds: (60 - startedAfter) * 60, powerReportedAt: after(60).toISOString(), ...over,
  });
  const silent = { lastSeenAt: null, uptimeSeconds: null, powerReportedAt: null };

  it.each([[2, true], [1.1, true], [0.5, false], [-30, false]])('by the heartbeat, a start %s minutes after the result is one: %s', (minutes, is) => {
    expect(restartAfter(DONE, heard(minutes), null)).toEqual(is ? after(minutes) : null);
  });

  it.each([[6, true], [5, false], [2, false], [-30, false]])('by a reported start alone, %s minutes after the result is one: %s', (minutes, is) => {
    expect(restartAfter(DONE, silent, after(minutes))).toEqual(is ? after(minutes) : null);
  });

  it('is decided by the heartbeat, and told by the reported time of the same start', () => {
    expect(restartAfter(DONE, heard(2), after(1.5))).toEqual(after(1.5));
    expect(restartAfter(DONE, heard(0.5), after(4))).toBeNull();
    // The clock of the device is behind: a restart after the result is not told with a time before it.
    expect(restartAfter(DONE, heard(2), after(-1))).toEqual(after(2));
  });

  it('is not hidden or made by a reported start of another time', () => {
    expect(restartAfter(DONE, heard(30), after(-6000))).toEqual(after(30));
    expect(restartAfter(DONE, heard(-60), after(30))).toBeNull();
  });

  it('is not known from an uptime without its time', () => {
    const untimed = heard(30, { powerReportedAt: null });
    expect(restartAfter(DONE, untimed, null)).toBeNull();
    expect(restartAfter(DONE, untimed, after(6))).toEqual(after(6));
    expect(restartAfter(DONE, heard(30, { powerReportedAt: 'soon' }), null)).toBeNull();
  });

  it('is never made by a later contact without an uptime', () => {
    // Up for 30 minutes when the result ended; its socket came back days later.
    const before = { uptimeSeconds: 30 * 60, powerReportedAt: DONE.toISOString() };
    expect(restartAfter(DONE, { ...before, lastSeenAt: after(5000) }, null)).toBeNull();
    // A restart that the heartbeat did show stays told.
    expect(restartAfter(DONE, heard(30, { lastSeenAt: after(5000) }), null)).toEqual(after(30));
  });

  it('is none after a result that has not ended', () => expect(restartAfter(null, heard(30), after(30))).toBeNull());
});
