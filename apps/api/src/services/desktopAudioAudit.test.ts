import { beforeEach, describe, expect, it, vi } from 'vitest';

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('./sentry', () => ({ captureException }));

import {
  MAX_AUDIO_ROWS_PER_SESSION,
  decideAudioReport,
  desktopAudioReportSchema,
  handleDesktopAudioReport,
  recordDesktopAudioReport,
  type DesktopAudioAuditDeps,
  type RecordedAudioReport,
} from './desktopAudioAudit';

const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SEGMENT = 'ab'.repeat(16);
const on = { segmentId: SEGMENT, n: 1, enabled: true };
const off = { segmentId: SEGMENT, n: 2, enabled: false };
const commandIdFor = (audio: { segmentId: string; n: number }) => `desk-audio-${SESSION}-${audio.segmentId}-${audio.n}`;
const resultFor = (audio: unknown) => ({ sessionId: SESSION, event: 'session_audio', audio });

function deps(overrides: Partial<DesktopAudioAuditDeps> = {}): DesktopAudioAuditDeps {
  return {
    findSession: vi.fn(async () => ({ orgId: 'org-1', userId: 'user-1' })),
    writeAuditOnce: vi.fn(async () => 'recorded' as const),
    ...overrides,
  };
}

describe('recordDesktopAudioReport', () => {
  it.each([
    [on, 'session_audio_enabled'],
    [off, 'session_audio_disabled'],
  ] as const)('writes %o as one %s row attributed to the reporting agent', async (audio, action) => {
    const d = deps();
    expect(await recordDesktopAudioReport({ sessionId: SESSION, deviceId: 'device-1', audio }, d)).toBe('recorded');
    expect(d.findSession).toHaveBeenCalledWith(SESSION, 'device-1');
    expect(d.writeAuditOnce).toHaveBeenCalledExactlyOnceWith('device-1', 'org-1', action, {
      sessionId: SESSION,
      segmentId: SEGMENT,
      n: audio.n,
      sessionOwnerId: 'user-1',
      deviceId: 'device-1',
      reportedBy: 'authenticated_agent',
    });
  });

  it('writes nothing for a session that is not on the reporting device', async () => {
    const d = deps({ findSession: vi.fn(async () => null) });
    expect(await recordDesktopAudioReport({ sessionId: SESSION, deviceId: 'device-2', audio: on }, d)).toBe('unknown_session');
    expect(d.writeAuditOnce).not.toHaveBeenCalled();
  });
});

describe('decideAudioReport', () => {
  const rows = (count: number): RecordedAudioReport[] =>
    Array.from({ length: count }, (_, i) => ({ segmentId: SEGMENT, n: String(i + 1) }));

  it('writes a report once per segment and n', () => {
    expect(decideAudioReport([], on)).toBe('write');
    expect(decideAudioReport(rows(1), on)).toBe('duplicate');
    expect(decideAudioReport(rows(1), { ...on, enabled: false })).toBe('duplicate');
    expect(decideAudioReport(rows(1), off)).toBe('write');
    expect(decideAudioReport(rows(1), { ...on, segmentId: 'cd'.repeat(16) })).toBe('write');
  });

  it('stops at the row limit, except for one switched-off report', () => {
    expect(MAX_AUDIO_ROWS_PER_SESSION).toBe(60);
    const next = (enabled: boolean) => ({ segmentId: SEGMENT, n: 500, enabled });
    expect(decideAudioReport(rows(59), next(true))).toBe('write');
    expect(decideAudioReport(rows(60), next(true))).toBe('limit');
    expect(decideAudioReport(rows(60), next(false))).toBe('write_last');
    expect(decideAudioReport(rows(61), next(false))).toBe('limit');
    expect(decideAudioReport(rows(61), next(true))).toBe('limit');
  });

  it('still calls a resend at the limit a duplicate', () => {
    expect(decideAudioReport(rows(60), off)).toBe('duplicate');
  });
});

describe('desktopAudioReportSchema', () => {
  const parses = (audio: unknown) => desktopAudioReportSchema.safeParse(audio).success;

  it('accepts what the agent sends', () => {
    expect(parses(on)).toBe(true);
    expect(parses(off)).toBe(true);
  });

  it.each([
    ['a segment id that is not hex', { ...on, segmentId: 'not hex at all!!' }],
    ['a segment id that is too short', { ...on, segmentId: 'abc' }],
    ['a segment id that is too long', { ...on, segmentId: 'a'.repeat(65) }],
    ['no segment id', { n: 1, enabled: true }],
    ['n below 1', { ...on, n: 0 }],
    ['a fractional n', { ...on, n: 1.5 }],
    ['an n without bound', { ...on, n: 10_001 }],
    ['an n that is text', { ...on, n: '1' }],
    ['enabled as text', { ...on, enabled: 'true' }],
    ['no enabled', { segmentId: SEGMENT, n: 1 }],
    ['an extra key', { ...on, note: 'free text' }],
  ])('refuses %s', (_name, audio) => {
    expect(parses(audio)).toBe(false);
  });
});

describe('handleDesktopAudioReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('records a report whose command id names the same session, segment and n', async () => {
    const d = deps();
    await handleDesktopAudioReport(commandIdFor(on), 'device-1', resultFor(on), d);
    expect(d.writeAuditOnce).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['another session', commandIdFor(on), { ...resultFor(on), sessionId: 'bbbbbbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
    ['another n', commandIdFor(off), resultFor(on)],
    ['a session id that is not a UUID', `desk-audio-session-123-${SEGMENT}-1`, { ...resultFor(on), sessionId: 'session-123' }],
    ['another event', commandIdFor(on), { ...resultFor(on), event: 'clipboard_summary' }],
    ['no audio', commandIdFor(on), resultFor(undefined)],
    ['no result', commandIdFor(on), undefined],
  ])('ignores a report with %s, and says so', async (_name, commandId, result) => {
    const d = deps();
    await handleDesktopAudioReport(commandId, 'device-1', result, d);
    expect(d.findSession).not.toHaveBeenCalled();
    expect(d.writeAuditOnce).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledOnce();
  });

  it('says when the session is not on the reporting device', async () => {
    await handleDesktopAudioReport(commandIdFor(on), 'device-1', resultFor(on), deps({ findSession: vi.fn(async () => null) }));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('names no session on this device'));
  });

  it('says when the session is at its row limit', async () => {
    await handleDesktopAudioReport(commandIdFor(on), 'device-1', resultFor(on), deps({ writeAuditOnce: vi.fn(async () => 'limit' as const) }));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('limit'));
  });

  it('reports a failed write to error tracking and does not throw', async () => {
    const failure = new Error('audit insert failed');
    await expect(
      handleDesktopAudioReport(commandIdFor(on), 'device-1', resultFor(on), deps({ writeAuditOnce: vi.fn(async () => { throw failure; }) })),
    ).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledWith(failure);
  });
});
