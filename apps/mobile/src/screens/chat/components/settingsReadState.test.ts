import { describe, expect, it } from 'vitest';

import { listReadState, prefsControlState, retryAnnouncement, wispPrefsUnread } from './settingsReadState';

const read = { loaded: true, loading: false, error: null, count: 0 };

describe('listReadState', () => {
  it.each([
    ['before the first request', { ...read, loaded: false }, 'loading'],
    ['first read', { ...read, loaded: false, loading: true }, 'loading'],
    ['none', read, 'empty'],
    ['the list', { ...read, count: 2 }, 'list'],
    ['first read failed', { ...read, loaded: false, error: 'offline' }, 'failed'],
    // "none" from an earlier answer says nothing about now.
    ['none earlier, then a failure', { ...read, error: 'offline' }, 'failed'],
    ['none earlier, being read again', { ...read, loading: true }, 'loading'],
    ['a list that is being read again', { ...read, count: 2, loading: true }, 'list'],
    ['a list whose refresh failed', { ...read, count: 2, error: 'offline' }, 'stale'],
  ] as const)('%s', (_name, input, expected) => {
    expect(listReadState(input)).toBe(expected);
  });
});

describe('prefsControlState', () => {
  const ready = { known: true, failed: false, connected: true, saving: false };
  it('is free only for a value that was read, online, with no save on its way', () => {
    expect(prefsControlState(ready)).toEqual({ disabled: false, reason: null });
    expect(prefsControlState({ ...ready, saving: true })).toEqual({ disabled: true, reason: null });
    expect(prefsControlState({ ...ready, connected: false })).toEqual({ disabled: true, reason: 'offline' });
  });
  it('is off limits with a reason while the value is not known, also offline', () => {
    expect(prefsControlState({ ...ready, known: false })).toEqual({ disabled: true, reason: 'Loading…' });
    for (const connected of [true, false]) {
      expect(prefsControlState({ ...ready, known: false, failed: true, connected })).toEqual({
        disabled: true,
        reason: 'Could not load this setting, so it cannot be changed.',
      });
    }
  });
});

describe('wispPrefsUnread', () => {
  it('holds from a failed read, through the retry, until a read succeeds', () => {
    const seen: boolean[] = [];
    let unread = false;
    for (const status of ['idle', 'loading', 'ready', 'loading', 'error', 'loading', 'error', 'loading', 'ready'] as const) {
      unread = wispPrefsUnread(unread, status);
      seen.push(unread);
    }
    expect(seen).toEqual([false, false, false, false, true, true, true, true, false]);
  });
});

describe('retryAnnouncement', () => {
  it('is silent while reading and says how the retry ended', () => {
    expect(retryAnnouncement('reading', 'paired devices')).toBeNull();
    expect(retryAnnouncement('failed', 'paired devices')).toBe('Could not load paired devices.');
    expect(retryAnnouncement('read', 'paired devices')).toBe('Loaded paired devices.');
  });
});
