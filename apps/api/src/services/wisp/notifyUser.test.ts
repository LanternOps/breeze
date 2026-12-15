import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WISP_NUDGE_PREFERENCE_DEFAULTS, type WispNudgePreferences } from '@breeze/shared';

/**
 * services/wisp/notifyUser.ts — the one Wisp nudge delivery primitive (w00
 * "Nudges (W06)", A18, A20, A28, A29). Pure parts (decideNudgeDelivery,
 * nudgeDedupeKey) are tested directly; notifyUser runs against a select-chain
 * fake that yields, in order: thread+grant row, concern row (concern kind
 * only), device rows.
 */
const h = vi.hoisted(() => {
  const results: unknown[][] = [];
  const chain = (): Record<string, unknown> => {
    const p: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'where', 'limit', 'orderBy']) p[m] = vi.fn(() => p);
    p.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(results.shift() ?? []).then(res, rej);
    return p;
  };
  const ctx = { open: false };
  return {
    results,
    ctx,
    db: { select: vi.fn(() => chain()) },
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
      ctx.open = true;
      try { return await fn(); } finally { ctx.open = false; }
    }),
    deliverInApp: vi.fn(),
    recordThreadPost: vi.fn(),
    dispatchPushToTokens: vi.fn(),
    recipientState: vi.fn(),
    recordNudge: vi.fn(),
    loadNudgePrefs: vi.fn(),
    loadUrgentCapableSeverities: vi.fn(),
    checkNotificationThrottle: vi.fn(),
    userPushTargetsQuery: vi.fn(),
    resolveGrantCeiling: vi.fn(),
  };
});

vi.mock('../../db', () => ({
  db: h.db,
  runOutsideDbContext: h.runOutsideDbContext,
  withSystemDbAccessContext: h.withSystemDbAccessContext,
}));
vi.mock('./deliver', () => ({ deliverInApp: h.deliverInApp }));
vi.mock('./threadPosts', () => ({
  recordThreadPost: h.recordThreadPost,
  couldntLookDedupeKey: (grantId: string) => `wisp.first_look_failed:${grantId}`,
}));
vi.mock('../expoPush', async (orig) => ({
  ...(await orig<typeof import('../expoPush')>()),
  dispatchPushToTokens: h.dispatchPushToTokens,
}));
vi.mock('./concerns', () => ({ recipientState: h.recipientState, recordNudge: h.recordNudge }));
vi.mock('./nudgePreferences', () => ({ loadNudgePrefs: h.loadNudgePrefs }));
vi.mock('./partnerNudgeSettings', () => ({ loadUrgentCapableSeverities: h.loadUrgentCapableSeverities }));
vi.mock('../notificationThrottle', () => ({ checkNotificationThrottle: h.checkNotificationThrottle }));
vi.mock('../ticketPush', () => ({ userPushTargetsQuery: h.userPushTargetsQuery }));
vi.mock('./grantAuthority', () => ({
  resolveGrantCeiling: h.resolveGrantCeiling,
  GrantInactiveError: class GrantInactiveError extends Error {},
}));

import { GrantInactiveError } from './grantAuthority';
import { decideNudgeDelivery, notifyUser, nudgeDedupeKey, resolveSpecialistPostAudience, type NudgePayload } from './notifyUser';

const now = new Date('2026-10-24T10:07:00Z');
const quiet = { start: '00:00', end: '23:59', enabled: true };
const awake = null;
const tok = (t: string) => ({ token: t, platform: 'ios' as const, provider: 'apns' as const });
const prefs = WISP_NUDGE_PREFERENCE_DEFAULTS;
const P = (o: Partial<WispNudgePreferences>): WispNudgePreferences => ({ ...prefs, ...o });
const base = { kind: 'concern' as const, severity: 'high' as const, hasApprovalCard: false, urgentCapable: false, now };

describe('decideNudgeDelivery', () => {
  it('Review Focus 1: pushes to the awake phone and skips the quiet one', () => {
    const r = decideNudgeDelivery({ ...base, prefs, devices: [{ tokens: [tok('a')], quietHours: quiet }, { tokens: [tok('b')], quietHours: awake }] });
    expect(r).toEqual({ inApp: true, pushTokens: [tok('b')], suppressed: null });
  });

  it('all phones quiet + quietOverride never → quiet_hours, in-app still true', () => {
    expect(decideNudgeDelivery({ ...base, prefs, urgentCapable: true, devices: [{ tokens: [tok('a')], quietHours: quiet }] }))
      .toEqual({ inApp: true, pushTokens: [], suppressed: 'quiet_hours' });
  });

  it('urgent-capable + urgent_only breaks through quiet hours', () => {
    const r = decideNudgeDelivery({ ...base, prefs: P({ quietOverride: 'urgent_only' }), urgentCapable: true, devices: [{ tokens: [tok('a')], quietHours: quiet }] });
    expect(r).toEqual({ inApp: true, pushTokens: [tok('a')], suppressed: null });
  });

  it('Review Focus 5: urgent-capable alone (quietOverride never) does not break through', () => {
    expect(decideNudgeDelivery({ ...base, prefs, urgentCapable: true, devices: [{ tokens: [tok('a')], quietHours: quiet }] }).suppressed).toBe('quiet_hours');
  });

  it('urgent_only without an urgent-capable concern does not break through', () => {
    expect(decideNudgeDelivery({ ...base, prefs: P({ quietOverride: 'urgent_only' }), urgentCapable: false, devices: [{ tokens: [tok('a')], quietHours: quiet }] }).suppressed).toBe('quiet_hours');
  });

  it('both channels off → prefs, nothing delivered', () => {
    expect(decideNudgeDelivery({ ...base, prefs: P({ channels: { inApp: false, push: false } }), devices: [] }))
      .toEqual({ inApp: false, pushTokens: [], suppressed: 'prefs' });
  });

  it('push off → in-app only, reported as prefs', () => {
    expect(decideNudgeDelivery({ ...base, prefs: P({ channels: { inApp: true, push: false } }), devices: [{ tokens: [tok('a')], quietHours: awake }] }))
      .toEqual({ inApp: true, pushTokens: [], suppressed: 'prefs' });
  });

  it('in-app off → push only', () => {
    expect(decideNudgeDelivery({ ...base, prefs: P({ channels: { inApp: false, push: true } }), devices: [{ tokens: [tok('a')], quietHours: awake }] }))
      .toEqual({ inApp: false, pushTokens: [tok('a')], suppressed: null });
  });

  it('no devices → nothing to push, not a suppression', () => {
    expect(decideNudgeDelivery({ ...base, prefs, devices: [] })).toEqual({ inApp: true, pushTokens: [], suppressed: null });
  });

  describe('proactivity floor (w00 A29) — applied before quiet hours', () => {
    const dev = [{ tokens: [tok('a')], quietHours: awake }];
    it('a low concern under normal → in-app only, prefs', () => {
      expect(decideNudgeDelivery({ ...base, severity: 'low', prefs, devices: dev })).toEqual({ inApp: true, pushTokens: [], suppressed: 'prefs' });
    });
    it('a medium concern under normal is pushed; under quiet it is not', () => {
      expect(decideNudgeDelivery({ ...base, severity: 'medium', prefs, devices: dev }).pushTokens).toEqual([tok('a')]);
      expect(decideNudgeDelivery({ ...base, severity: 'medium', prefs: P({ proactivity: 'quiet' }), devices: dev }).suppressed).toBe('prefs');
    });
    it('a low concern under chatty is pushed; info too', () => {
      expect(decideNudgeDelivery({ ...base, severity: 'low', prefs: P({ proactivity: 'chatty' }), devices: dev }).pushTokens).toEqual([tok('a')]);
      expect(decideNudgeDelivery({ ...base, severity: 'info', prefs: P({ proactivity: 'chatty' }), devices: dev }).pushTokens).toEqual([tok('a')]);
    });
    it('a low concern WITH an approval card under quiet is pushed', () => {
      expect(decideNudgeDelivery({ ...base, severity: 'low', hasApprovalCard: true, prefs: P({ proactivity: 'quiet' }), devices: dev }).pushTokens).toEqual([tok('a')]);
    });
    it('the brief under quiet is pushed, and ignores quiet hours', () => {
      expect(decideNudgeDelivery({ ...base, kind: 'brief', severity: null, prefs: P({ proactivity: 'quiet' }), devices: [{ tokens: [tok('a')], quietHours: quiet }] }))
        .toEqual({ inApp: true, pushTokens: [tok('a')], suppressed: null });
    });
    it('a check_in passes a quiet proactivity floor (the user asked for it)', () => {
      expect(decideNudgeDelivery({ ...base, kind: 'check_in', severity: null, prefs: P({ proactivity: 'quiet' }), devices: dev }))
        .toEqual({ inApp: true, pushTokens: [tok('a')], suppressed: null });
    });
    it('a check_in still withholds push in quiet hours, even with urgent_only', () => {
      expect(decideNudgeDelivery({ ...base, kind: 'check_in', severity: null, prefs, devices: [{ tokens: [tok('a')], quietHours: quiet }] }))
        .toEqual({ inApp: true, pushTokens: [], suppressed: 'quiet_hours' });
      expect(decideNudgeDelivery({ ...base, kind: 'check_in', severity: null, prefs: P({ quietOverride: 'urgent_only' }), devices: [{ tokens: [tok('a')], quietHours: quiet }] }).suppressed)
        .toBe('quiet_hours');
    });
    it('a digest pushes under normal but not under quiet, and keeps quiet hours', () => {
      expect(decideNudgeDelivery({ ...base, kind: 'digest', severity: null, prefs, devices: dev }).pushTokens).toEqual([tok('a')]);
      expect(decideNudgeDelivery({ ...base, kind: 'digest', severity: null, prefs: P({ proactivity: 'quiet' }), devices: dev }).suppressed).toBe('prefs');
      expect(decideNudgeDelivery({ ...base, kind: 'digest', severity: null, prefs, devices: [{ tokens: [tok('a')], quietHours: quiet }] }).suppressed).toBe('quiet_hours');
    });
  });
});

describe('nudgeDedupeKey', () => {
  const k = { kind: 'concern' as const, concernId: 'c1', grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: new Date('2026-10-19T10:00:00Z'), now, digestCadenceMinutes: 240 };
  it('is a pure function of its inputs', () => { expect(nudgeDedupeKey(k)).toBe(nudgeDedupeKey({ ...k })); });
  it('concern key carries concernId, grantId and the backoff instant', () => {
    expect(nudgeDedupeKey(k)).toBe('wisp.nudge:c1:g1:2026-10-19T10:00:00.000Z');
    expect(nudgeDedupeKey({ ...k, nextEligibleNudgeAt: null })).toBe('wisp.nudge:c1:g1:first');
  });
  it('digest key floors now to the cadence', () => {
    const at = (s: string) => nudgeDedupeKey({ kind: 'digest', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now: new Date(s), digestCadenceMinutes: 15 });
    expect(at('2026-10-19T10:07:00Z')).toBe(at('2026-10-19T10:14:59Z'));
    expect(at('2026-10-19T10:16:00Z')).not.toBe(at('2026-10-19T10:14:59Z'));
    expect(at('2026-10-19T10:07:00Z')).toBe('wisp.digest:t1:2026-10-19T10:00:00.000Z');
  });
  it('brief key is the thread and the local date', () => {
    expect(nudgeDedupeKey({ kind: 'brief', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now, digestCadenceMinutes: 240, briefLocalDate: '2026-10-24' }))
      .toBe('wisp.brief:t1:2026-10-24');
  });
});

describe('nudgeDedupeKey check_in', () => {
  it('a check_in key is wisp.check_in:<checkInId>, independent of time and cadence', () => {
    const key = (n: Date, cadence: number) => nudgeDedupeKey({ kind: 'check_in', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now: n, digestCadenceMinutes: cadence, checkInId: 'ci1' });
    expect(key(now, 240)).toBe('wisp.check_in:ci1');
    expect(key(new Date('2027-01-01T00:00:00Z'), 15)).toBe('wisp.check_in:ci1');
  });
  it('a check_in key without a checkInId throws (it would collide across check-ins)', () => {
    expect(() => nudgeDedupeKey({ kind: 'check_in', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now, digestCadenceMinutes: 15 })).toThrow();
  });
});

describe('nudgeDedupeKey nudge_resolved (#11427)', () => {
  it('is one key per concern, independent of grant, thread, time and backoff', () => {
    const k = { kind: 'nudge_resolved' as const, concernId: 'c1', grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: new Date(), now: new Date(), digestCadenceMinutes: 60 };
    expect(nudgeDedupeKey(k)).toBe('wisp.nudge_resolved:c1');
    expect(nudgeDedupeKey({ ...k, grantId: 'g2', threadId: 't2', nextEligibleNudgeAt: null, now: new Date(0) })).toBe('wisp.nudge_resolved:c1');
  });
});

describe('nudgeDedupeKey first_look (#10402)', () => {
  it("#11145: the couldn't-look variant has its own key, so it cannot block the real first look", () => {
    const key = nudgeDedupeKey({ kind: 'first_look', firstLookVariant: 'couldnt_look', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now, digestCadenceMinutes: 240 });
    expect(key).toBe('wisp.first_look_failed:g1');
  });

  it('is one key per grant, independent of time, thread and cadence', () => {
    const key = (n: Date, cadence: number) => nudgeDedupeKey({ kind: 'first_look', concernId: null, grantId: 'g1', threadId: 't1', nextEligibleNudgeAt: null, now: n, digestCadenceMinutes: cadence });
    expect(key(now, 240)).toBe('wisp.first_look:g1');
    expect(key(new Date('2027-01-01T00:00:00Z'), 15)).toBe('wisp.first_look:g1');
  });
});

describe('notifyUser', () => {
  const payload: NudgePayload = {
    userId: 'u1', category: 'wisp_nudge', kind: 'concern', title: 'Ticket 4021 stale', body: '3 days, printer driver',
    deepLink: 'breeze://wisp/thread/t1?concern=c1', concernId: 'c1', threadId: 't1', grantId: 'g1', approvalIntentId: 'i1',
  };
  const threadRow = { grantId: 'g1', partnerId: 'p1', grantorUserId: 'u1' };
  const concernRow = { orgId: 'o1', partnerId: 'p1', severity: 'high', status: 'open' };
  const deviceRows = [{ userId: 'u1', fcm: null, apns: 'apns-a', platform: 'ios', quietHours: null }, { userId: 'u1', fcm: 'fcm-b', apns: null, platform: 'android', quietHours: null }];
  const queue = (...rows: unknown[][]) => { h.results.push(...rows); };

  beforeEach(() => {
    h.results.length = 0;
    vi.clearAllMocks();
    h.recipientState.mockResolvedValue({ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: null });
    h.loadNudgePrefs.mockResolvedValue(WISP_NUDGE_PREFERENCE_DEFAULTS);
    h.loadUrgentCapableSeverities.mockResolvedValue([]);
    h.checkNotificationThrottle.mockResolvedValue({ allowed: true, currentCount: 1 });
    h.deliverInApp.mockResolvedValue({ created: true });
    h.dispatchPushToTokens.mockResolvedValue({ tokensFound: 2, dispatched: 2, errors: 0 });
    h.recordNudge.mockResolvedValue({ nudgeCount: 1, nextEligibleNudgeAt: new Date() });
    h.userPushTargetsQuery.mockImplementation(() => h.db.select());
  });

  it('Review Focus 2: a future nextEligibleNudgeAt short-circuits as backoff with no writes', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.recipientState.mockResolvedValue({ nudgeCount: 1, nextEligibleNudgeAt: new Date(Date.now() + 60_000), snoozedUntil: null, dismissedAt: null });
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
    expect(h.deliverInApp).not.toHaveBeenCalled();
    expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(h.recordNudge).not.toHaveBeenCalled();
  });

  it('a dismissed, snoozed or closed concern is backoff with no writes', async () => {
    for (const [rs, concern] of [
      [{ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: new Date() }, concernRow],
      [{ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: new Date(Date.now() + 60_000), dismissedAt: null }, concernRow],
      [{ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: null }, { ...concernRow, status: 'resolved' }],
    ] as const) {
      // A backoff returns before the device read: queue only what is consumed.
      queue([threadRow], [concern]);
      h.recipientState.mockResolvedValue(rs);
      await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
    }
    expect(h.deliverInApp).not.toHaveBeenCalled();
  });

  it('an existing dedupe key (deliverInApp → { created: false }) pushes nothing but counts the nudge once (crash recovery)', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.deliverInApp.mockResolvedValue({ created: false });
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
    expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(h.recordNudge).toHaveBeenCalledTimes(1);
  });

  it('a dedupe hit after a concurrent caller already counted the nudge does not count it twice', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.deliverInApp.mockResolvedValue({ created: false });
    h.recipientState
      .mockResolvedValueOnce({ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: null })
      .mockResolvedValueOnce({ nudgeCount: 1, nextEligibleNudgeAt: new Date(Date.now() + 30 * 60_000), snoozedUntil: null, dismissedAt: null });
    await notifyUser(payload);
    expect(h.recordNudge).not.toHaveBeenCalled();
  });

  it('a thread whose grant_id differs from payload.grantId throws (caller bug) and writes nothing', async () => {
    queue([{ ...threadRow, grantId: 'g2' }]);
    await expect(notifyUser(payload)).rejects.toThrow(/grant/);
    expect(h.deliverInApp).not.toHaveBeenCalled();
  });

  it('a concern under another partner than the thread throws and writes nothing (tenancy backstop)', async () => {
    queue([threadRow], [{ ...concernRow, partnerId: 'p2' }]);
    await expect(notifyUser(payload)).rejects.toThrow(/not found under the thread's partner/);
    expect(h.deliverInApp).not.toHaveBeenCalled();
    expect(h.recordNudge).not.toHaveBeenCalled();
    expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  it('a grantor other than payload.userId throws and writes nothing', async () => {
    queue([{ ...threadRow, grantorUserId: 'u2' }]);
    await expect(notifyUser(payload)).rejects.toThrow(/grantor/);
    expect(h.deliverInApp).not.toHaveBeenCalled();
  });

  it('a payload whose kind and concernId disagree throws', async () => {
    await expect(notifyUser({ ...payload, kind: 'digest' })).rejects.toThrow();
    await expect(notifyUser({ ...payload, concernId: null })).rejects.toThrow();
    await expect(notifyUser({ ...payload, kind: 'brief', concernId: null })).rejects.toThrow(/briefLocalDate/);
  });

  it('happy path writes the in-app row, counts the nudge, then pushes after the context closes', async () => {
    queue([threadRow], [concernRow], deviceRows);
    const order: string[] = [];
    h.deliverInApp.mockImplementation(async () => { order.push(`inApp:ctx=${h.ctx.open}`); return { created: true }; });
    h.recordNudge.mockImplementation(async () => { order.push('record'); return { nudgeCount: 1, nextEligibleNudgeAt: new Date() }; });
    h.dispatchPushToTokens.mockImplementation(async () => { order.push(`push:ctx=${h.ctx.open}`); return { tokensFound: 2, dispatched: 2, errors: 0 }; });
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 2, suppressed: null });
    expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', orgId: 'o1', priority: 'high', link: '/ai/wisp/thread/t1#concern=c1',
      dedupeKey: 'wisp.nudge:c1:g1:first', threadId: 't1', concernId: 'c1', grantId: 'g1', approvalIntentId: 'i1',
      deepLink: 'breeze://wisp/thread/t1?concern=c1', title: 'Ticket 4021 stale', body: '3 days, printer driver',
    }));
    expect(h.dispatchPushToTokens).toHaveBeenCalledWith(
      [tok('apns-a'), { token: 'fcm-b', platform: 'android', provider: 'fcm' }],
      expect.objectContaining({ data: expect.objectContaining({ type: 'wisp_nudge', threadId: 't1', grantId: 'g1', concernId: 'c1', approvalIntentId: 'i1' }) }),
      'wisp-nudge',
    );
    expect(h.recordNudge).toHaveBeenCalledWith('c1', 'g1', expect.any(Date));
    expect(order).toEqual(['inApp:ctx=false', 'record', 'push:ctx=false']);
    // Reads ran inside ONE system context opened from outside any request context.
    expect(h.runOutsideDbContext).toHaveBeenCalled();
    expect(h.withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it('the urgent-capable set comes from the thread partner and lets an urgent_only user break quiet hours', async () => {
    queue([threadRow], [concernRow], [{ ...deviceRows[0], quietHours: quiet }]);
    h.loadNudgePrefs.mockResolvedValue(P({ quietOverride: 'urgent_only' }));
    h.loadUrgentCapableSeverities.mockResolvedValue(['high']);
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 2, suppressed: null });
    expect(h.loadUrgentCapableSeverities).toHaveBeenCalledWith('p1');
  });

  it('a failing recordNudge after the row is written still pushes (the retry counts it via the dedupe path)', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.recordNudge.mockRejectedValue(new Error('db blip'));
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 2, suppressed: null });
    expect(h.dispatchPushToTokens).toHaveBeenCalledTimes(1);
  });

  it('a throwing throttle check fails open (the push is not lost after the row is committed)', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.checkNotificationThrottle.mockRejectedValue(new Error('redis down'));
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 2, suppressed: null });
  });

  it('a throwing dispatch after the row is committed reports pushed 0 instead of throwing', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.dispatchPushToTokens.mockRejectedValue(new Error('apns down'));
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
  });

  it('throttle denied → in-app written, push withheld, reported as backoff', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.checkNotificationThrottle.mockResolvedValue({ allowed: false, currentCount: 13 });
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: true, pushed: 0, suppressed: 'backoff' });
    expect(h.checkNotificationThrottle).toHaveBeenCalledWith('wisp-nudge', 'user:u1', 12, 3600);
    expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  it('both channels off → prefs, no notification, no push; the post is still written and the nudge still counts', async () => {
    queue([threadRow], [concernRow], deviceRows);
    h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: false } }));
    await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'prefs' });
    expect(h.deliverInApp).not.toHaveBeenCalled();
    expect(h.recordThreadPost).toHaveBeenCalledTimes(1);
    expect(h.recordNudge).toHaveBeenCalledTimes(1);
  });

  describe('thread posts (W02a, quorum B)', () => {
    const sections = [{ heading: 'Needs you', lines: ['Approve the patch'] }];
    const brief: NudgePayload = {
      ...payload, kind: 'brief', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1',
      briefLocalDate: '2026-10-24', briefSections: sections,
    };

    it('Review Focus 1: a brief with both channels off writes a post (inside a system context) and no notification', async () => {
      queue([threadRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: false } }));
      let ctxOpen: boolean | null = null;
      h.recordThreadPost.mockImplementation(async () => { ctxOpen = h.ctx.open; return { created: true, id: 'post1' }; });
      await expect(notifyUser(brief)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'prefs' });
      expect(h.deliverInApp).not.toHaveBeenCalled();
      expect(h.recordThreadPost).toHaveBeenCalledWith({
        threadId: 't1', partnerId: 'p1', grantId: 'g1', orgId: null, kind: 'brief',
        title: 'Ticket 4021 stale', body: '3 days, printer driver', link: '/ai/wisp/thread/t1',
        sections, concernId: null, notificationId: null, dedupeKey: 'wisp.brief:t1:2026-10-24',
      });
      expect(ctxOpen).toBe(true);
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });

    it('a nudge with in-app on hands the post to deliverInApp (one callback with the notification), never writing it separately', async () => {
      queue([threadRow], [concernRow], deviceRows);
      await notifyUser(payload);
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        dedupeKey: 'wisp.nudge:c1:g1:first',
        post: {
          threadId: 't1', partnerId: 'p1', grantId: 'g1', orgId: 'o1', kind: 'nudge',
          title: 'Ticket 4021 stale', body: '3 days, printer driver', link: '/ai/wisp/thread/t1#concern=c1',
          sections: null, concernId: 'c1',
        },
      }));
      expect(h.recordThreadPost).not.toHaveBeenCalled();
    });

    it('a digest post is kind digest with no org and no sections', async () => {
      queue([threadRow], deviceRows);
      await notifyUser({ ...payload, kind: 'digest', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1' });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        post: expect.objectContaining({ kind: 'digest', orgId: null, sections: null, concernId: null, link: '/ai/wisp/thread/t1' }),
      }));
    });

    it('a brief with in-app on carries its sections on the post too', async () => {
      queue([threadRow], deviceRows);
      await notifyUser(brief);
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        brief: sections,
        post: expect.objectContaining({ kind: 'brief', sections, orgId: null }),
      }));
    });

    it('Review Focus 2: a retry inside the same dedupe key (in-app on) writes nothing new and pushes nothing', async () => {
      queue([threadRow], [concernRow], deviceRows);
      h.deliverInApp.mockResolvedValue({ created: false, id: null });
      await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
      expect(h.deliverInApp).toHaveBeenCalledTimes(1);
      expect(h.recordThreadPost).not.toHaveBeenCalled();
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });

    it('in-app off, push on: the post is written inside a system context BEFORE the push, which runs after it closed', async () => {
      queue([threadRow], [concernRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: true } }));
      const order: string[] = [];
      h.recordThreadPost.mockImplementation(async () => { order.push(`post:ctx=${h.ctx.open}`); return { created: true, id: 'post1' }; });
      h.recordNudge.mockImplementation(async () => { order.push('record'); return { nudgeCount: 1, nextEligibleNudgeAt: new Date() }; });
      h.dispatchPushToTokens.mockImplementation(async () => { order.push(`push:ctx=${h.ctx.open}`); return { tokensFound: 2, dispatched: 2, errors: 0 }; });
      await expect(notifyUser(payload)).resolves.toEqual({ inApp: false, pushed: 2, suppressed: null });
      expect(order).toEqual(['post:ctx=true', 'record', 'push:ctx=false']);
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({ kind: 'nudge', notificationId: null, dedupeKey: 'wisp.nudge:c1:g1:first' }));
    });

    it('a failing post write with in-app off throws before anything is counted or pushed (the caller retries)', async () => {
      queue([threadRow], [concernRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: true } }));
      h.recordThreadPost.mockRejectedValue(new Error('db blip'));
      await expect(notifyUser(payload)).rejects.toThrow('db blip');
      expect(h.recordNudge).not.toHaveBeenCalled();
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });
  });

  describe('check_in nudges (#10991)', () => {
    const checkIn: NudgePayload = {
      ...payload, kind: 'check_in', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1',
      title: 'Check-in due: verify msiexec', body: 'Verify no msiexec processes remain', checkIn: { id: 'ci1', orgId: 'o7' },
    };

    it('a check_in nudge without checkIn throws; a non-check_in nudge with checkIn throws', async () => {
      const { checkIn: _drop, ...noCheckIn } = checkIn;
      await expect(notifyUser(noCheckIn)).rejects.toThrow(/check_in nudge needs checkIn/);
      await expect(notifyUser({ ...payload, checkIn: { id: 'ci1', orgId: null } })).rejects.toThrow(/carries no checkIn/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });

    it('uses dedupe key wisp.check_in:<id>; the post is kind check_in with the check-in org and the #checkin link', async () => {
      queue([threadRow], deviceRows);
      await notifyUser(checkIn);
      expect(h.recipientState).not.toHaveBeenCalled();
      expect(h.recordNudge).not.toHaveBeenCalled();
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'o7',
        priority: 'normal',
        dedupeKey: 'wisp.check_in:ci1',
        link: '/ai/wisp/thread/t1#checkin=ci1',
        concernId: null,
        post: {
          threadId: 't1', partnerId: 'p1', grantId: 'g1', orgId: 'o7', kind: 'check_in',
          title: 'Check-in due: verify msiexec', body: 'Verify no msiexec processes remain', link: '/ai/wisp/thread/t1#checkin=ci1',
          sections: null, concernId: null,
        },
      }));
      expect(h.dispatchPushToTokens).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ collapseId: 'wisp:check_in:t1' }), 'wisp-nudge');
    });

    it('with in-app off the check_in post is still written, keyed wisp.check_in:<id>', async () => {
      queue([threadRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: false } }));
      h.recordThreadPost.mockResolvedValue({ created: true, id: 'post1' });
      await notifyUser(checkIn);
      expect(h.deliverInApp).not.toHaveBeenCalled();
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({ kind: 'check_in', orgId: 'o7', dedupeKey: 'wisp.check_in:ci1', notificationId: null }));
    });
  });

  describe('first_look (#10402)', () => {
    const firstLook: NudgePayload = {
      ...payload, kind: 'first_look', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1',
      title: 'First look done: 2 of 2 organizations', body: 'I looked at your 2 organizations.', push: false,
    };

    it('writes the in-app row + a first_look post with no org and the per-grant key, and pushes nothing', async () => {
      queue([threadRow], deviceRows);
      await expect(notifyUser(firstLook)).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        orgId: null, dedupeKey: 'wisp.first_look:g1', concernId: null,
        post: expect.objectContaining({ kind: 'first_look', orgId: null, title: firstLook.title, body: firstLook.body, concernId: null }),
      }));
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
      expect(h.checkNotificationThrottle).not.toHaveBeenCalled();
    });

    it("#11145: the couldn't-look variant is a first_look post under its own key, and pushes nothing", async () => {
      queue([threadRow], deviceRows);
      await expect(notifyUser({ ...firstLook, firstLookVariant: 'couldnt_look', title: "I couldn't look yet: 0 of 2 organizations" }))
        .resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        dedupeKey: 'wisp.first_look_failed:g1',
        post: expect.objectContaining({ kind: 'first_look', title: "I couldn't look yet: 0 of 2 organizations" }),
      }));
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });

    it('never pushes, even if a caller forgets push:false', async () => {
      queue([threadRow], deviceRows);
      await expect(notifyUser({ ...firstLook, push: undefined })).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });

    it('with the in-app channel off the post is still written, under the same key', async () => {
      queue([threadRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: true } }));
      h.recordThreadPost.mockResolvedValue({ created: true, id: 'post1' });
      await notifyUser(firstLook);
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'first_look', orgId: null, dedupeKey: 'wisp.first_look:g1', notificationId: null,
      }));
    });
  });

  describe('nudge_resolved (#11427)', () => {
    const resolvedRow = { ...concernRow, status: 'resolved' };
    const followUp: NudgePayload = {
      ...payload, kind: 'nudge_resolved', approvalIntentId: null,
      title: 'Resolved: Ticket 4021 stale', body: 'Ticket 4021 stale — the customer replied; no action needed.',
    };

    it('writes the in-app row + a nudge_resolved post on the concern, keyed per concern; counts and pushes nothing', async () => {
      queue([threadRow], [resolvedRow], deviceRows);
      await expect(notifyUser(followUp)).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'o1', dedupeKey: 'wisp.nudge_resolved:c1', concernId: 'c1', approvalIntentId: null, priority: 'normal',
        post: {
          threadId: 't1', partnerId: 'p1', grantId: 'g1', orgId: 'o1', kind: 'nudge_resolved',
          title: followUp.title, body: followUp.body, link: '/ai/wisp/thread/t1#concern=c1', sections: null, concernId: 'c1',
        },
      }));
      // Not a nudge: no backoff read, no count, no push.
      expect(h.recipientState).not.toHaveBeenCalled();
      expect(h.recordNudge).not.toHaveBeenCalled();
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
      expect(h.checkNotificationThrottle).not.toHaveBeenCalled();
    });

    it('a concern that is not (yet) resolved — e.g. an uncommitted or rolled-back resolve — writes nothing', async () => {
      for (const status of ['open', 'snoozed', 'dismissed']) {
        queue([threadRow], [{ ...concernRow, status }]);
        await expect(notifyUser(followUp)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
      }
      expect(h.deliverInApp).not.toHaveBeenCalled();
      expect(h.recordThreadPost).not.toHaveBeenCalled();
    });

    it('a concern under another partner than the thread throws and writes nothing', async () => {
      queue([threadRow], [{ ...resolvedRow, partnerId: 'p2' }]);
      await expect(notifyUser(followUp)).rejects.toThrow(/not found under the thread's partner/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });

    it('shape: a nudge_resolved needs a concernId', async () => {
      await expect(notifyUser({ ...followUp, concernId: null })).rejects.toThrow(/needs a concernId/);
    });

    it('a repeat (dedupe hit) writes nothing new and counts nothing', async () => {
      queue([threadRow], [resolvedRow], deviceRows);
      h.deliverInApp.mockResolvedValue({ created: false });
      await expect(notifyUser(followUp)).resolves.toEqual({ inApp: false, pushed: 0, suppressed: 'backoff' });
      expect(h.recordNudge).not.toHaveBeenCalled();
      expect(h.recipientState).not.toHaveBeenCalled();
    });

    it('with the in-app channel off the post is still written, under the same key', async () => {
      queue([threadRow], [resolvedRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: true } }));
      h.recordThreadPost.mockResolvedValue({ created: true, id: 'post1' });
      await notifyUser(followUp);
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'nudge_resolved', orgId: 'o1', concernId: 'c1', dedupeKey: 'wisp.nudge_resolved:c1', notificationId: null,
      }));
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });
  });

  describe('specialist_result (W2 #11085)', () => {
    const ceiling = (o: { orgIds?: string[]; siteIds?: string[] | null; orgTerms?: Map<string, { siteIds: Set<string> | null }> } = {}) => ({
      grantorUserId: 'u1',
      orgIds: new Set(o.orgIds ?? ['o2']),
      siteIds: o.siteIds === undefined || o.siteIds === null ? null : new Set(o.siteIds),
      orgTerms: o.orgTerms ?? new Map(),
    });
    const specialist: NudgePayload = {
      ...payload, kind: 'specialist_result', concernId: null, approvalIntentId: null, deepLink: '/ai-agents/runs/r1',
      push: false,
      specialist: { orgId: 'o2', grantRevisionId: 'rev1', dedupeKey: 'wisp.specialist_result:r1:completed', link: '/ai-agents/runs/r1' },
    };
    beforeEach(() => { h.resolveGrantCeiling.mockResolvedValue(ceiling()); });

    it("writes the in-app row + post with the run's org, the run link and the run dedupe key, and pushes nothing", async () => {
      queue([threadRow], deviceRows);
      await expect(notifyUser(specialist)).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
      expect(h.resolveGrantCeiling).toHaveBeenCalledWith('g1', 'rev1', { allowPaused: true });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'o2', link: '/ai-agents/runs/r1', dedupeKey: 'wisp.specialist_result:r1:completed', concernId: null,
        post: expect.objectContaining({ kind: 'specialist_result', orgId: 'o2', link: '/ai-agents/runs/r1', concernId: null }),
      }));
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
      expect(h.checkNotificationThrottle).not.toHaveBeenCalled();
      expect(h.recordNudge).not.toHaveBeenCalled();
    });

    it('a step dedupe key is accepted too', async () => {
      queue([threadRow], deviceRows);
      await notifyUser({ ...specialist, specialist: { ...specialist.specialist!, dedupeKey: 'wisp.specialist_step:i1:completed' } });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'wisp.specialist_step:i1:completed' }));
    });

    it('an org the thread timeline cannot show (outside the ceiling, or site-restricted) throws and writes nothing', async () => {
      for (const c of [
        ceiling({ orgIds: ['o9'] }),
        ceiling({ siteIds: ['s1'] }),
        ceiling({ orgTerms: new Map([['o2', { siteIds: new Set(['s1']) }]]) }),
      ]) {
        h.resolveGrantCeiling.mockResolvedValueOnce(c);
        queue([threadRow], deviceRows);
        await expect(notifyUser(specialist)).rejects.toThrow(/outside/);
      }
      expect(h.deliverInApp).not.toHaveBeenCalled();
      expect(h.recordThreadPost).not.toHaveBeenCalled();
    });

    it('an inactive grant (the ceiling cannot be resolved even paused) throws and writes nothing', async () => {
      h.resolveGrantCeiling.mockRejectedValueOnce(new (GrantInactiveError as unknown as new () => Error)());
      queue([threadRow], deviceRows);
      await expect(notifyUser(specialist)).rejects.toThrow(/grant_inactive/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });

    it('a ceiling read that fails for another reason propagates as itself (not a refusal)', async () => {
      h.resolveGrantCeiling.mockRejectedValueOnce(new Error('db down'));
      await expect(resolveSpecialistPostAudience('g1', 'rev1', 'o2')).rejects.toThrow('db down');
    });

    it('a recipient other than the ceiling\'s grantor throws and writes nothing', async () => {
      queue([threadRow], deviceRows);
      await expect(notifyUser({ ...specialist, userId: 'u9' })).rejects.toThrow(/not the grantor/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });

    it('shape: specialist is required for, and only for, specialist_result; the dedupe key must be a specialist key', async () => {
      await expect(notifyUser({ ...specialist, specialist: undefined })).rejects.toThrow(/needs specialist/);
      await expect(notifyUser({ ...payload, specialist: specialist.specialist })).rejects.toThrow(/carries no specialist/);
      await expect(notifyUser({ ...specialist, specialist: { ...specialist.specialist!, dedupeKey: 'wisp.brief:t1:2026-10-24' } }))
        .rejects.toThrow(/dedupe key/);
      await expect(notifyUser({ ...specialist, specialist: { ...specialist.specialist!, link: 'https://evil.example/x' } }))
        .rejects.toThrow(/relative/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });

    it('with the in-app channel off the post is still written, under the run dedupe key', async () => {
      queue([threadRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: true } }));
      h.recordThreadPost.mockResolvedValue({ created: true, id: 'post1' });
      await notifyUser(specialist);
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'specialist_result', orgId: 'o2', dedupeKey: 'wisp.specialist_result:r1:completed', notificationId: null,
      }));
      expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
    });
  });

  it('push: false withholds the push of any nudge kind (in-app still written)', async () => {
    queue([threadRow], [concernRow], deviceRows);
    await expect(notifyUser({ ...payload, push: false })).resolves.toEqual({ inApp: true, pushed: 0, suppressed: null });
    expect(h.deliverInApp).toHaveBeenCalledTimes(1);
    expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  it('digest payload (concernId null) skips recipientState, counts nothing and uses the digest key', async () => {
    queue([threadRow], deviceRows);
    await notifyUser({ ...payload, kind: 'digest', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1' });
    expect(h.recipientState).not.toHaveBeenCalled();
    expect(h.recordNudge).not.toHaveBeenCalled();
    expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({ orgId: null, priority: 'normal', link: '/ai/wisp/thread/t1', dedupeKey: expect.stringMatching(/^wisp\.digest:t1:/) }));
  });

  describe('digest link override (#12956)', () => {
    const digest: NudgePayload = { ...payload, kind: 'digest', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1' };
    const review = '/ai/wisp/thread/t1#review=c2,c1';

    it('a relative link override is the in-app row link and the post link; the mobile deepLink is untouched', async () => {
      queue([threadRow], deviceRows);
      await notifyUser({ ...digest, link: review });
      expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({
        link: review,
        deepLink: 'breeze://wisp/thread/t1',
        post: expect.objectContaining({ kind: 'digest', link: review }),
      }));
    });

    it('with the in-app channel off the post still carries the override', async () => {
      queue([threadRow], deviceRows);
      h.loadNudgePrefs.mockResolvedValue(P({ channels: { inApp: false, push: false } }));
      h.recordThreadPost.mockResolvedValue({ created: true, id: 'post1' });
      await notifyUser({ ...digest, link: review });
      expect(h.recordThreadPost).toHaveBeenCalledWith(expect.objectContaining({ kind: 'digest', link: review }));
    });

    it.each(['https://evil.example/x', '//evil.example', 'javascript:alert(1)', '/ai/wisp/thread/t1 x', '', `/${'a'.repeat(500)}`])(
      'an absolute, protocol-relative or malformed override %j is refused before anything is written',
      async (bad) => {
        queue([threadRow], deviceRows);
        await expect(notifyUser({ ...digest, link: bad })).rejects.toThrow(/link/);
        expect(h.deliverInApp).not.toHaveBeenCalled();
        expect(h.recordThreadPost).not.toHaveBeenCalled();
        expect(h.dispatchPushToTokens).not.toHaveBeenCalled();
      },
    );

    it('a link override on any kind other than digest is refused', async () => {
      await expect(notifyUser({ ...payload, link: review })).rejects.toThrow(/carries no link/);
      expect(h.deliverInApp).not.toHaveBeenCalled();
    });
  });

  it('brief payload carries its sections into the in-app row and keys on the local date', async () => {
    queue([threadRow], deviceRows);
    const sections = [{ heading: 'Needs you', lines: ['Approve the patch'] }];
    await notifyUser({ ...payload, kind: 'brief', concernId: null, approvalIntentId: null, deepLink: 'breeze://wisp/thread/t1', briefLocalDate: '2026-10-24', briefSections: sections });
    expect(h.deliverInApp).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'wisp.brief:t1:2026-10-24', brief: sections }));
    expect(h.dispatchPushToTokens).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ collapseId: 'wisp:brief:t1' }), 'wisp-nudge');
  });
});

// --- W07 Task 8: metrics call sites ---
const wm = vi.hoisted(() => ({
  incWispAssessment: vi.fn(), incWispNudge: vi.fn(), incWispConcern: vi.fn(),
  incWispGrantPause: vi.fn(), incWispBudgetExhausted: vi.fn(), setWispGrantsActive: vi.fn(),
}));
vi.mock('../wispMetrics', () => wm);

describe('notifyUser metrics', () => {
  it('maps the delivery decision to wisp_nudges_total{result}', async () => {
    h.results.length = 0;
    vi.clearAllMocks();
    h.recipientState.mockResolvedValue({ nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: null });
    h.loadNudgePrefs.mockResolvedValue(WISP_NUDGE_PREFERENCE_DEFAULTS);
    h.loadUrgentCapableSeverities.mockResolvedValue([]);
    h.checkNotificationThrottle.mockResolvedValue({ allowed: true, currentCount: 1 });
    h.deliverInApp.mockResolvedValue({ created: true });
    h.dispatchPushToTokens.mockResolvedValue({ tokensFound: 2, dispatched: 2, errors: 0 });
    h.recordNudge.mockResolvedValue({ nudgeCount: 1, nextEligibleNudgeAt: new Date() });
    h.userPushTargetsQuery.mockImplementation(() => h.db.select());
    const p: NudgePayload = {
      userId: 'u1', category: 'wisp_nudge', kind: 'concern', title: 't', body: 'b',
      deepLink: 'breeze://wisp/thread/t1?concern=c1', concernId: 'c1', threadId: 't1', grantId: 'g1', approvalIntentId: 'i1',
    };
    const threadRow = { grantId: 'g1', partnerId: 'p1', grantorUserId: 'u1' };
    const concernRow = { orgId: 'o1', partnerId: 'p1', severity: 'high', status: 'open' };
    const devices = [{ userId: 'u1', fcm: null, apns: 'apns-a', platform: 'ios', quietHours: null }];

    h.results.push([threadRow], [concernRow], devices);
    await notifyUser(p);
    expect(wm.incWispNudge).toHaveBeenLastCalledWith('sent');

    h.recipientState.mockResolvedValue({ nudgeCount: 1, nextEligibleNudgeAt: new Date(Date.now() + 60_000), snoozedUntil: null, dismissedAt: null });
    h.results.push([threadRow], [concernRow], devices);
    await notifyUser(p);
    expect(wm.incWispNudge).toHaveBeenLastCalledWith('suppressed_backoff');
  });
});
