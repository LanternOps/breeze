import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_LIVE_CHECK_GRACE_MS,
  judgeLiveCheck,
  warnUnanswered,
  withLiveCheckTimeout,
} from './remoteLiveCheck';

const NOW = 1_800_000_000_000;
const ok = { ok: true } as const;
const denied = (reason: string) => ({ ok: false, reason }) as const;

describe('judgeLiveCheck', () => {
  it('confirms on a positive answer from the database, with Redis present or away', () => {
    for (const teardownFlag of ['clear', 'unavailable'] as const) {
      expect(judgeLiveCheck({ teardownFlag, authority: ok, lastConfirmedAt: 0, now: NOW })).toBe('confirmed');
    }
  });

  it('ends on the teardown flag even when the database still says yes', () => {
    expect(judgeLiveCheck({ teardownFlag: 'revoked', authority: ok, lastConfirmedAt: NOW, now: NOW })).toBe('end');
  });

  it.each([
    'credential_revoked', 'user_inactive', 'site_denied', 'permission_denied', 'session_not_owned',
    'session_inactive', 'session_missing', 'policy_denied', 'partner_trust_denied', 'consent_required',
    'device_offline',
  ])('ends at once on %s, however recent the last confirmation is', (reason) => {
    expect(judgeLiveCheck({
      teardownFlag: 'clear', authority: denied(reason), lastConfirmedAt: NOW, now: NOW,
    })).toBe('end');
  });

  it.each(['authorization_unavailable', 'prompt_policy_unavailable'])(
    'keeps a session through %s until the grace is over, counted from the last answer',
    (reason) => {
      const at = (now: number) => judgeLiveCheck({
        teardownFlag: 'unavailable', authority: denied(reason), lastConfirmedAt: NOW, now,
      });
      expect(at(NOW + 30_000)).toBe('unverified');
      expect(at(NOW + REMOTE_LIVE_CHECK_GRACE_MS - 1)).toBe('unverified');
      expect(at(NOW + REMOTE_LIVE_CHECK_GRACE_MS)).toBe('end_unverified');
    },
  );
});

describe('warnUnanswered', () => {
  it('writes one line per kind in 30 seconds and counts what it held back', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 500; i += 1) warnUnanswered('kind-a', 'no answer', NOW + i);
      warnUnanswered('kind-b', 'no answer either', NOW);
      expect(warn).toHaveBeenCalledTimes(2);
      warnUnanswered('kind-a', 'no answer', NOW + 30_000);
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenLastCalledWith('[RemoteLiveCheck] no answer (499 more since the last line)');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('withLiveCheckTimeout', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns the answer and leaves no timer behind', async () => {
    await expect(withLiveCheckTimeout(Promise.resolve('answer'), 'late', 1_000)).resolves.toBe('answer');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops waiting for a check that never answers', async () => {
    const result = withLiveCheckTimeout(new Promise<string>(() => undefined), 'late', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe('late');
  });

  it('passes a rejection on', async () => {
    await expect(withLiveCheckTimeout(Promise.reject(new Error('boom')), 'late', 1_000)).rejects.toThrow('boom');
  });
});
