import { describe, expect, it } from 'vitest';
import { oemRunStartedAt, restartedSince, uptimePredatesReconnect } from './bootReading';

const RUN = new Date('2027-01-20T01:20:00.000Z');
const at = (minutes: number, seconds = 0) => new Date(RUN.getTime() + minutes * 60_000 + seconds * 1000);
/** The row a heartbeat at `seen` leaves for a device that started at `started`. */
const beat = (seen: Date, started: Date) => ({
  lastSeenAt: seen,
  uptimeSeconds: Math.floor((seen.getTime() - started.getTime()) / 1000),
  powerReportedAt: new Date(seen.getTime() + 40).toISOString(),
});
const LONG_AGO = at(-60 * 24 * 30);

describe('uptimePredatesReconnect', () => {
  it('a heartbeat writes the stamp a moment after last_seen_at: not stale', () => {
    expect(uptimePredatesReconnect(beat(at(5), LONG_AGO))).toBe(false);
  });

  it('a socket opened since: stale', () => {
    expect(uptimePredatesReconnect({ ...beat(at(5), LONG_AGO), lastSeenAt: at(12) })).toBe(true);
  });

  it.each([null, '', 'not a date'])('no usable stamp (%s): not called stale, or the device would wait for ever', (powerReportedAt) => {
    expect(uptimePredatesReconnect({ lastSeenAt: at(12), uptimeSeconds: 60, powerReportedAt })).toBe(false);
  });

  it('never seen: not stale', () => {
    expect(uptimePredatesReconnect({ lastSeenAt: null, uptimeSeconds: null, powerReportedAt: at(0).toISOString() })).toBe(false);
  });
});

describe('restartedSince', () => {
  it('a start after it: yes, also from a heartbeat before the reading asked for', () => {
    expect(restartedSince(beat(at(30), at(25)), RUN, at(20))).toBe('yes');
    expect(restartedSince(beat(at(30), at(25)), RUN, at(60))).toBe('yes');
  });

  it('a start before it: no', () => {
    expect(restartedSince(beat(at(30), LONG_AGO), RUN, at(28))).toBe('no');
  });

  it('within the uptime lag of it: no', () => {
    expect(restartedSince(beat(at(30), at(1)), RUN, at(28))).toBe('no');
    expect(restartedSince(beat(at(30), at(1, 5)), RUN, at(28))).toBe('yes');
  });

  it('reconnected since the heartbeat: unknown, whatever the uptime reads', () => {
    expect(restartedSince({ ...beat(at(5), LONG_AGO), lastSeenAt: at(30) }, RUN, at(28))).toBe('unknown');
    // A short uptime seen before the run reads as a start after it once last_seen_at moves on.
    expect(restartedSince({ ...beat(at(-1), at(-3)), lastSeenAt: at(30) }, RUN, at(28))).toBe('unknown');
  });

  it('no restart seen, but the heartbeat is older than the reading asked for: unknown', () => {
    expect(restartedSince(beat(at(20), LONG_AGO), RUN, at(28))).toBe('unknown');
  });

  it('no stamp, no uptime or never seen: no, as before', () => {
    const row = beat(at(30), at(25));
    expect(restartedSince({ ...row, powerReportedAt: null }, RUN, at(28))).toBe('no');
    expect(restartedSince({ ...row, uptimeSeconds: null }, RUN, at(28))).toBe('no');
    expect(restartedSince({ ...row, lastSeenAt: null }, RUN, at(28))).toBe('no');
  });
});

describe('oemRunStartedAt', () => {
  it('when the command went out, never at or before it was queued, and null when not recorded', () => {
    expect(oemRunStartedAt({ createdAt: at(-1), executedAt: RUN })).toEqual(RUN);
    expect(oemRunStartedAt({ createdAt: at(0, 2), executedAt: RUN })).toEqual(new Date(at(0, 2).getTime() + 1));
    expect(oemRunStartedAt({ createdAt: RUN, executedAt: null })).toBeNull();
  });
});
