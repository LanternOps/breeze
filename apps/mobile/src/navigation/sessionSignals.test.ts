import { describe, expect, it, vi } from 'vitest';
import { blockedDeviceText, wireSessionSignals, type DeviceBlock } from './sessionSignals';
import type { SessionEndReason } from '../services/api';

function setup(session: { token: string | null; user: { email: string } | null }) {
  let ended!: (reason: SessionEndReason) => void;
  let blocked!: (reason: string | null) => void;
  const offEnded = vi.fn();
  const offBlocked = vi.fn();
  const signOut = vi.fn();
  const pages: DeviceBlock[] = [];
  const off = wireSessionSignals({
    subscribeEnded: (listener) => { ended = listener; return offEnded; },
    subscribeBlocked: (listener) => { blocked = listener; return offBlocked; },
    getSession: () => session,
    signOut,
    showBlocked: (block) => pages.push(block),
  });
  return { ended: (r: SessionEndReason) => ended(r), blocked: (r: string | null) => blocked(r), off, offEnded, offBlocked, signOut, pages };
}

const signedIn = { token: 't', user: { email: 'tech@example.com' } };

describe('wireSessionSignals', () => {
  it.each(['session_ended', 'password_changed'] as const)('%s signs out with the reason and the address', (reason) => {
    const s = setup(signedIn);
    s.ended(reason);
    expect(s.signOut).toHaveBeenCalledExactlyOnceWith({ notice: reason, email: 'tech@example.com' });
    expect(s.pages).toEqual([]);
  });

  it('ignores a signal while nobody is signed in, so it cannot disturb a sign-in', () => {
    const s = setup({ token: null, user: null });
    s.ended('session_ended');
    expect(s.signOut).not.toHaveBeenCalled();
  });

  it('shows the blocked page when the server gives no reason (M15)', () => {
    const s = setup(signedIn);
    s.blocked(null);
    expect(s.pages).toEqual([{ reason: null }]);
    expect(s.signOut).toHaveBeenCalledTimes(1);
  });

  it('shows it again for the next refusal, also one that answers a sign-in (M15)', () => {
    const session = { ...signedIn } as { token: string | null; user: { email: string } | null };
    const s = setup(session);
    s.blocked(null);
    session.token = null;
    s.blocked('Lost phone');
    expect(s.pages).toEqual([{ reason: null }, { reason: 'Lost phone' }]);
  });

  it('unsubscribes from both', () => {
    const s = setup(signedIn);
    s.off();
    expect(s.offEnded).toHaveBeenCalledTimes(1);
    expect(s.offBlocked).toHaveBeenCalledTimes(1);
  });
});

describe('blockedDeviceText', () => {
  it('uses the reason of the server, and a sentence of its own without one', () => {
    expect(blockedDeviceText({ reason: 'Lost phone' })).toBe('Lost phone');
    for (const reason of [null, '', '  ']) {
      expect(blockedDeviceText({ reason })).toMatch(/revoked access/);
    }
  });
});
