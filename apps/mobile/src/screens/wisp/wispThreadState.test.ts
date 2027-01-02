import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined) },
}));

import { noteServerDate, resetServerClock } from '../../services/serverClock';
import type { ChatMessage } from '../../store/aiChatSlice';
import type { WispConcern, WispConcernSeverity } from '../../services/wisp';
import {
  INITIAL_WISP_SESSION,
  approvalOpenTarget,
  approvalRequestIdForIntent,
  concernSections,
  errorStatus,
  resolveApprovalFocus,
  shouldAutoOpenApproval,
  initialExpandedConcern,
  wispSessionReducer,
  WISP_NO_ANSWER,
  type WispSessionEvent,
  type WispSessionState,
} from './wispThreadState';

const now = new Date('2026-10-19T12:00:00Z');
const c = (id: string, sev: WispConcernSeverity, extra: Partial<WispConcern> = {}): WispConcern =>
  ({
    id,
    orgId: 'o',
    subject: { kind: 'ticket', id },
    summary: id,
    severity: sev,
    status: 'open',
    snoozedUntil: null,
    approvalIntentId: null,
    updatedAt: '2026-10-19T10:00:00Z',
    recipient: null,
    ...extra,
  }) as WispConcern;

describe('concernSections', () => {
  it('groups and orders sections', () => {
    const s = concernSections(
      [c('a', 'low'), c('b', 'high', { approvalIntentId: 'i1' }), c('x', 'medium', { status: 'resolved' })],
      now,
    );
    expect(s.map((x) => x.key)).toEqual(['needs_you', 'open', 'done']);
    expect(s.map((x) => x.title)).toEqual(['Needs you', 'Open', 'Done']);
    expect(s[1].concerns.map((x) => x.id)).toEqual(['a']);
  });
  it('sorts by severity then updatedAt desc, unparseable last', () => {
    const s = concernSections(
      [
        c('l', 'low'),
        c('h-old', 'high', { updatedAt: '2026-10-18T10:00:00Z' }),
        c('h-new', 'high', { updatedAt: '2026-10-19T11:00:00Z' }),
        c('h-bad', 'high', { updatedAt: 'nope' }),
        c('m', 'medium'),
        c('i', 'info'),
      ],
      now,
    );
    expect(s[0].concerns.map((x) => x.id)).toEqual(['h-new', 'h-old', 'h-bad', 'm', 'l', 'i']);
  });
  it('treats expired/invalid snoozes as open, future as snoozed', () => {
    const s = concernSections(
      [
        c('past', 'low', { status: 'snoozed', snoozedUntil: '2026-10-19T11:00:00Z' }),
        c('nul', 'low', { status: 'snoozed', snoozedUntil: null }),
        c('bad', 'low', { status: 'snoozed', snoozedUntil: 'zzz' }),
        c('fut', 'low', { status: 'snoozed', snoozedUntil: '2026-10-20T11:00:00Z' }),
        c('dis', 'low', { status: 'dismissed' }),
      ],
      now,
    );
    expect(s.map((x) => x.key)).toEqual(['open', 'snoozed', 'done']);
    expect(s[0].concerns.map((x) => x.id).sort()).toEqual(['bad', 'nul', 'past']);
    expect(s[1].concerns.map((x) => x.id)).toEqual(['fut']);
  });
  it('expired snoozed with approval goes to needs_you; empty input gives []', () => {
    const s = concernSections(
      [c('p', 'low', { status: 'snoozed', snoozedUntil: '2026-10-01T00:00:00Z', approvalIntentId: 'i' })],
      now,
    );
    expect(s.map((x) => x.key)).toEqual(['needs_you']);
    expect(concernSections([], now)).toEqual([]);
  });
  it('does not mutate input', () => {
    const input = [c('a', 'low'), c('b', 'high')];
    const copy = structuredClone(input);
    concernSections(input, now);
    expect(input).toEqual(copy);
  });
});

describe('approvalOpenTarget', () => {
  it('only for open with an intent', () => {
    expect(approvalOpenTarget({ status: 'open', approvalIntentId: 'i1' })).toBe('i1');
    expect(approvalOpenTarget({ status: 'resolved', approvalIntentId: 'i1' })).toBeNull();
    expect(approvalOpenTarget({ status: 'dismissed', approvalIntentId: 'i1' })).toBeNull();
    expect(approvalOpenTarget({ status: 'open', approvalIntentId: null })).toBeNull();
    expect(approvalOpenTarget({ status: 'open', approvalIntentId: '' })).toBeNull();
    expect(approvalOpenTarget({ status: 'snoozed', approvalIntentId: 'i1' })).toBeNull();
  });
});

describe('initialExpandedConcern', () => {
  const list = [c('a', 'low')];
  const p = (concernId?: string | null) => ({ threadId: 't', grantId: 'g', concernId });
  it('resolves only present ids', () => {
    expect(initialExpandedConcern(p('zzz'), list)).toBeNull();
    expect(initialExpandedConcern(p('a'), list)).toBe('a');
    expect(initialExpandedConcern(p(undefined), list)).toBeNull();
    expect(initialExpandedConcern(p(null), list)).toBeNull();
    expect(initialExpandedConcern(p(''), list)).toBeNull();
  });
});

describe('wispSessionReducer', () => {
  const run = (events: WispSessionEvent[], s: WispSessionState = INITIAL_WISP_SESSION) =>
    events.reduce(wispSessionReducer, s);
  const streamed = (): WispSessionState =>
    run([
      { type: 'creating' },
      { type: 'created', sessionId: 's1' },
      { type: 'userSent', id: 'u1', content: 'hi', sentAt: 't0' },
      { type: 'delta', id: 'a1', delta: 'Hel', sentAt: 't1' },
      { type: 'delta', id: 'a1', delta: 'lo', sentAt: 't1' },
    ]);

  it('creating/created', () => {
    const s = run([{ type: 'creating' }]);
    expect(s.status).toBe('creating');
    expect(wispSessionReducer(s, { type: 'created', sessionId: 's1' })).toMatchObject({
      sessionId: 's1',
      status: 'idle',
    });
    const s3 = wispSessionReducer({ ...INITIAL_WISP_SESSION, status: 'streaming' }, { type: 'created', sessionId: 's' });
    expect(s3.status).toBe('streaming');
  });
  it('streams deltas into one assistant row', () => {
    const s = streamed();
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]).toMatchObject({ role: 'user', content: 'hi' });
    expect(s.messages[1]).toMatchObject({ role: 'assistant', content: 'Hello', isStreaming: true });
    expect(s.status).toBe('streaming');
  });
  it('done', () => {
    const s = wispSessionReducer(streamed(), { type: 'done' });
    expect(s.status).toBe('idle');
    expect(s.messages[1]).toMatchObject({ isStreaming: false });
  });
  it('failed', () => {
    const s = wispSessionReducer(streamed(), { type: 'failed', error: 'boom' });
    expect(s).toMatchObject({ status: 'error', error: 'boom' });
    expect(s.messages[1]).toMatchObject({ failed: true, isStreaming: false });
    expect(s.messages[0]).not.toHaveProperty('failed');
  });
  it('reset', () => {
    expect(wispSessionReducer(streamed(), { type: 'reset' })).toEqual(INITIAL_WISP_SESSION);
  });
  it('merges tool events keeping placeholder name and input', () => {
    const s = run([
      {
        type: 'toolEvent',
        id: 'a1',
        sentAt: 't',
        event: { toolUseId: 'x', toolName: 'wisp_foo', state: 'started', input: { k: 1 } },
      },
      {
        type: 'toolEvent',
        id: 'a1',
        sentAt: 't',
        event: { toolUseId: 'x', toolName: 'tool', state: 'completed', output: 'ok' },
      },
      { type: 'toolEvent', id: 'a1', sentAt: 't', event: { toolUseId: 'y', toolName: 'other', state: 'started' } },
    ]);
    const m = s.messages[0];
    if (m.role !== 'assistant') throw new Error('expected assistant');
    expect(m.toolEvents).toHaveLength(2);
    expect(m.toolEvents[0]).toEqual({
      toolUseId: 'x',
      toolName: 'wisp_foo',
      state: 'completed',
      output: 'ok',
      input: { k: 1 },
    });
    expect(m.content).toBe('');
    expect(m.isStreaming).toBe(true);
  });
  describe('a reply that fails', () => {
    const sent = (): WispSessionState => run([
      { type: 'created', sessionId: 's1' },
      { type: 'userSent', id: 'u1', content: 'hi', sentAt: 't', assistantId: 'a1' },
    ]);
    const user = (id: string, content = id): ChatMessage => ({ id, role: 'user', content, sentAt: 't' });

    it('shows at once that Wisp is at work', () => {
      expect(sent().messages[1]).toMatchObject({ id: 'a1', role: 'assistant', content: '', isStreaming: true });
    });

    it('before the first word gives the retry a row', () => {
      const withRow = wispSessionReducer(sent(), { type: 'failed', error: 'Why.' });
      expect(withRow.messages).toMatchObject([{ id: 'u1' }, { id: 'a1', failed: true, isStreaming: false }]);
      const noRow = run([{ type: 'userSent', id: 'u1', content: 'hi', sentAt: 't' }, { type: 'failed', error: 'Why.' }]);
      expect(noRow.messages).toMatchObject([{ id: 'u1' }, { role: 'assistant', failed: true }]);
      expect(noRow).toMatchObject({ status: 'error', error: 'Why.' });
    });

    it('keeps its reason when the stream ends', () => {
      const s = run([{ type: 'failed', error: 'Monthly AI budget used up.' }, { type: 'done' }], sent());
      expect(s).toMatchObject({ status: 'error', error: 'Monthly AI budget used up.' });
    });

    it('an end without a word is an error, not silence', () => {
      const s = run([{ type: 'done' }], sent());
      expect(s).toMatchObject({ status: 'error', error: WISP_NO_ANSWER });
      expect(s.messages[1]).toMatchObject({ failed: true });
    });

    it('that did not go out is kept apart, with its reason', () => {
      const s = run([{ type: 'notSent', id: 'u1', content: 'hi', sentAt: 't', reason: 'Why.' }], sent());
      expect(s.messages).toEqual([]);
      expect(s.unsent).toMatchObject([{ id: 'u1', content: 'hi', state: 'not_sent', reason: 'Why.', sessionId: 's1' }]);
      expect(s).toMatchObject({ status: 'idle', error: null });
    });

    it('runs again in place of the failed answer, keeping what was written', () => {
      const failed = run([{ type: 'delta', id: 'a1', delta: 'half', sentAt: 't' }, { type: 'failed', error: 'x' }], sent());
      const s = run([{ type: 'rerun', userMessageId: 'u1', assistantId: 'a2', sentAt: 't' }], failed);
      expect(s.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'a2']);
      expect(s.messages[1]).not.toHaveProperty('failed');
      expect(s).toMatchObject({ status: 'streaming', error: null });
    });

    it('sent anew offers no second retry, and the other failed answers keep theirs', () => {
      const two = run([
        { type: 'failed', error: 'x' },
        { type: 'created', sessionId: 's2' },
        { type: 'userSent', id: 'u2', content: 'b', sentAt: 't', assistantId: 'a2' },
        { type: 'failed', error: 'y' },
      ], sent());
      const s = run([{ type: 'resent', userMessageId: 'u1' }], two);
      expect(s.messages.map((m) => m.id)).toEqual(['u1', 'u2', 'a2']);
      expect(s.messages[2]).toMatchObject({ failed: true });
      expect(s.messages[s.sessionFrom].id).toBe('u2');
    });

    it('reading the open conversation leaves the ended one before it alone', () => {
      const rolled = run([
        { type: 'delta', id: 'a1', delta: 'old answer', sentAt: 't' },
        { type: 'done' },
        { type: 'created', sessionId: 's2' },
        { type: 'userSent', id: 'u2', content: 'b', sentAt: 't', assistantId: 'a2' },
      ], sent());
      const answer: ChatMessage = { id: 'sa', role: 'assistant', content: 'new', toolEvents: [], sentAt: 't', isStreaming: false };
      const s = run([{ type: 'loaded', messages: [user('su', 'b'), answer], complete: true }], rolled);
      expect(s.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'su', 'sa']);
      expect(s).toMatchObject({ status: 'idle', error: null });
      const open = run([{ type: 'loaded', messages: [user('su', 'b')], complete: true }], rolled);
      expect(open).toMatchObject({ status: 'error', error: WISP_NO_ANSWER });
      expect(open.messages.at(-1)).toMatchObject({ role: 'assistant', failed: true });
      const writing = run([{ type: 'loaded', messages: [user('su', 'b'), answer], complete: false }], rolled);
      expect(writing).toMatchObject({ status: 'streaming', error: null });
      expect(writing.messages.at(-1)).toMatchObject({ content: 'new', isStreaming: true });
      // A turn of the ended conversation takes its own place; the open one stays where it is.
      const earlier = run([{ type: 'earlierTurn', userMessageId: 'u1', messages: [user('s-u1', 'hi'), { ...answer, id: 's-a1' }] }], rolled);
      expect(earlier.messages.map((m) => m.id)).toEqual(['s-u1', 's-a1', 'u2', 'a2']);
      const added = run([{ type: 'earlierTurn', userMessageId: 'gone', messages: [user('s-x', 'x')] }], rolled);
      expect(added.messages.map((m) => m.id)).toEqual(['u1', 'a1', 's-x', 'failed-s-x', 'u2', 'a2']);
      expect(added.messages[added.sessionFrom].id).toBe('u2');
    });
  });

  it('never mutates its input', () => {
    const base = streamed();
    const snapshot = structuredClone(base);
    const deepFreeze = (o: unknown): void => {
      if (o && typeof o === 'object') {
        Object.values(o as object).forEach(deepFreeze);
        Object.freeze(o);
      }
    };
    deepFreeze(base);
    const events: WispSessionEvent[] = [
      { type: 'delta', id: 'a1', delta: '!', sentAt: 't' },
      { type: 'toolEvent', id: 'a1', sentAt: 't', event: { toolUseId: 'x', toolName: 'n', state: 'started' } },
      { type: 'userSent', id: 'u2', content: 'x', sentAt: 't' },
      { type: 'done' },
      { type: 'failed', error: 'e' },
      { type: 'reset' },
    ];
    for (const e of events) wispSessionReducer(base, e);
    expect(base).toEqual(snapshot);
  });
});

describe('approvalRequestIdForIntent (Review Focus 4)', () => {
  // A concern names its approval card by ACTION INTENT id; the mobile takeover
  // is keyed by APPROVAL REQUEST id (one row per approver). Focusing the intent
  // id directly would 404 and never open the card.
  const row = (id: string, intentId: string | null | undefined, status = 'pending', expiresAt = '2999-01-01T00:00:00Z') => ({
    id,
    intentId,
    status,
    expiresAt,
  });

  it('skips a pending row whose expiresAt already passed (the slice expires lazily)', () => {
    const at = new Date('2026-10-19T12:00:00Z');
    expect(approvalRequestIdForIntent([row('a1', 'i1', 'pending', '2026-10-19T11:59:59Z')], 'i1', at)).toBeNull();
    expect(approvalRequestIdForIntent([row('a1', 'i1', 'pending', '2026-10-19T12:05:00Z')], 'i1', at)).toBe('a1');
  });

  it("maps the intent to this user's pending approval row", () => {
    expect(approvalRequestIdForIntent([row('a1', 'i0'), row('a2', 'i1')], 'i1')).toBe('a2');
  });

  it('is null when the matching row was decided elsewhere', () => {
    expect(approvalRequestIdForIntent([row('a2', 'i1', 'approved')], 'i1')).toBeNull();
  });

  it('is null when no row carries the intent (older server, or not this user)', () => {
    expect(approvalRequestIdForIntent([row('a1', undefined), row('a3', null)], 'i1')).toBeNull();
    expect(approvalRequestIdForIntent([], 'i1')).toBeNull();
  });

  it('never matches an empty intent id', () => {
    expect(approvalRequestIdForIntent([row('a1', '')], '')).toBeNull();
  });
});

describe('resolveApprovalFocus (Review Focus 4)', () => {
  const pendingRow = { id: 'a1', intentId: 'i1', status: 'pending', expiresAt: '2999-01-01T00:00:00Z' };

  it('focuses straight from the store without refreshing', async () => {
    const refresh = vi.fn();
    await expect(resolveApprovalFocus({ getPending: () => [pendingRow], refresh, intentId: 'i1' })).resolves.toEqual({
      kind: 'focus',
      approvalId: 'a1',
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("measures the time of a request with the server's clock, as the approval page does", async () => {
    // The phone runs an hour fast: to it, this request has already expired.
    const server = Date.now() - 3_600_000;
    noteServerDate(new Date(server).toUTCString());
    const row = { ...pendingRow, expiresAt: new Date(server + 600_000).toISOString() };
    try {
      await expect(
        resolveApprovalFocus({ getPending: () => [row], refresh: async () => undefined, intentId: 'i1' }),
      ).resolves.toEqual({ kind: 'focus', approvalId: 'a1' });
    } finally {
      resetServerClock();
    }
  });

  it('refreshes once when the row is not yet in the store, then focuses', async () => {
    let pending: (typeof pendingRow)[] = [];
    const refresh = vi.fn(async () => {
      pending = [pendingRow];
    });
    await expect(resolveApprovalFocus({ getPending: () => pending, refresh, intentId: 'i1' })).resolves.toEqual({
      kind: 'focus',
      approvalId: 'a1',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('reports decided only after a SUCCESSFUL refresh found nothing', async () => {
    await expect(
      resolveApprovalFocus({ getPending: () => [], refresh: async () => undefined, intentId: 'i1' }),
    ).resolves.toEqual({ kind: 'decided' });
  });

  it('a failed refresh is not "already decided"', async () => {
    const err = new Error('offline');
    await expect(
      resolveApprovalFocus({ getPending: () => [], refresh: async () => Promise.reject(err), intentId: 'i1' }),
    ).resolves.toEqual({ kind: 'refresh_failed', error: err });
  });
});

describe('shouldAutoOpenApproval (Review Focus 3/4)', () => {
  const base = { threadId: 't1', grantId: 'g1', concernId: 'c1', approvalIntentId: 'i1' };

  it('opens for an open pushed concern, once per thread+intent', () => {
    const list = [c('c1', 'high', { approvalIntentId: 'i1' })];
    expect(shouldAutoOpenApproval(base, list, null)).toEqual({ open: true, key: 't1:i1' });
    expect(shouldAutoOpenApproval(base, list, 't1:i1')).toEqual({ open: false, key: 't1:i1' });
  });

  it('never opens for a pushed concern that is resolved, dismissed or snoozed', () => {
    for (const status of ['resolved', 'dismissed', 'snoozed'] as const) {
      const list = [c('c1', 'high', { status, approvalIntentId: 'i1' })];
      expect(shouldAutoOpenApproval(base, list, null).open).toBe(false);
    }
  });

  it('still tries when the pushed concern is not in the list (the pending-row lookup decides)', () => {
    expect(shouldAutoOpenApproval(base, [], null).open).toBe(true);
    expect(shouldAutoOpenApproval({ ...base, concernId: null }, [], null).open).toBe(true);
  });

  it('does nothing without an approval intent', () => {
    expect(shouldAutoOpenApproval({ ...base, approvalIntentId: null }, [], null)).toEqual({ open: false, key: null });
  });
});

describe('errorStatus', () => {
  it('reads statusCode (ApiError) first, then status, else undefined', () => {
    expect(errorStatus(Object.assign(new Error('x'), { statusCode: 404 }))).toBe(404);
    expect(errorStatus({ status: 409 })).toBe(409);
    expect(errorStatus({ statusCode: '404' })).toBeUndefined();
    expect(errorStatus(null)).toBeUndefined();
    expect(errorStatus('boom')).toBeUndefined();
  });
});
