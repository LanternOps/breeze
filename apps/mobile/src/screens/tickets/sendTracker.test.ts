import { describe, expect, it, vi } from 'vitest';

import { beginSend, commentSendKey, endSend, isSending, onSendEnd } from './sendTracker';

describe('sendTracker', () => {
  it('refuses a second send until the first has ended', () => {
    const key = commentSendKey('u1', 'a');
    expect(beginSend(key)).toBe(true);
    expect(beginSend(key)).toBe(false);
    expect(beginSend(commentSendKey('u1', 'b'))).toBe(true);
    endSend(key, { ok: false });
    expect(isSending(key)).toBe(false);
    expect(beginSend(key)).toBe(true);
    endSend(key, { ok: false });
    endSend(commentSendKey('u1', 'b'), { ok: false });
  });

  it('tells a screen that was opened during the send', () => {
    const key = commentSendKey('u1', 'c');
    beginSend(key);
    const first = vi.fn();
    const second = vi.fn();
    onSendEnd(key, first)();
    onSendEnd(key, second);
    expect(isSending(key)).toBe(true);
    endSend(key, { ok: true, sent: 'hi' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith({ ok: true, sent: 'hi' });
  });
});
