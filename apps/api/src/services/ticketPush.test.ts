import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  isApnsConfigured: vi.fn(() => true),
  checkNotificationThrottle: vi.fn(async () => ({ allowed: true, currentCount: 1, windowExpiresAt: 0 })),
  getUserPermissions: vi.fn(),
  captureException: vi.fn(),
  selectRows: vi.fn(async () => [] as unknown[]),
}));
vi.mock('./apns', () => ({ isApnsConfigured: m.isApnsConfigured }));
vi.mock('./notificationThrottle', () => ({ checkNotificationThrottle: m.checkNotificationThrottle }));
vi.mock('./sentry', () => ({ captureException: m.captureException }));
vi.mock('./permissions', async (orig) => {
  const actual = await orig<typeof import('./permissions')>();
  return { ...actual, getUserPermissions: m.getUserPermissions };
});
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      const chain: Record<string, unknown> = {};
      for (const k of ['from', 'innerJoin', 'where', 'orderBy']) chain[k] = vi.fn(() => chain);
      chain.limit = vi.fn(() => m.selectRows());
      // Awaited without a trailing .limit() (getUserPushTargets).
      chain.then = (res: (v: unknown) => void) => m.selectRows().then(res);
      return chain;
    }),
  },
}));

import { db } from '../db';
import {
  admitPush, assertSamePartner, isAuthorisedForTicket, isEligibleTicketRecipient,
  loadTicketPushPrefs, resolvePushJobs, __resetApnsWarnForTests, TICKET_PUSH_BUDGETS,
} from './ticketPush';
import { buildTicketPush } from './expoPush';

const spec = buildTicketPush({ ticketId: 't-1', reason: 'assigned', internalNumber: 'T-1', orgName: 'Acme' });

it('selects replies_enabled and preserves a stored reply opt-out', async () => {
  m.selectRows.mockResolvedValueOnce([{ assignedEnabled: true, repliesEnabled: false, slaScope: 'any' }]);
  expect(await loadTicketPushPrefs('u-1')).toMatchObject({ repliesEnabled: false });
  expect(db.select).toHaveBeenLastCalledWith(expect.objectContaining({
    repliesEnabled: expect.objectContaining({ name: 'replies_enabled' }),
  }));
});

describe('assertSamePartner', () => {
  beforeEach(() => { m.captureException.mockClear(); });

  it('returns false, warns and reports when the candidate is in another partner', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = assertSamePartner({ userId: 'u-9', partnerId: 'p-OTHER', status: 'active', email: null }, 'p-1', { ticketId: 't-1' });
    expect(ok).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(m.captureException).toHaveBeenCalled();
    warn.mockRestore();
  });
  it('returns true for the same partner', () => {
    expect(assertSamePartner({ userId: 'u-2', partnerId: 'p-1', status: 'active', email: null }, 'p-1', { ticketId: 't-1' })).toBe(true);
  });
  it('returns false when the event has no partner', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(assertSamePartner({ userId: 'u-2', partnerId: 'p-1', status: 'active', email: null }, null, { ticketId: 't-1' })).toBe(false);
    warn.mockRestore();
  });
});

describe('isAuthorisedForTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getUserPermissions.mockReset();
    m.selectRows.mockReset();
  });
  it('requires tickets:read AND org access', async () => {
    m.getUserPermissions.mockResolvedValueOnce({ scope: 'partner', orgAccess: 'selected', allowedOrgIds: ['o-2'], permissions: [{ resource: 'tickets', action: 'read' }] });
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1')).toBe(false);
    m.getUserPermissions.mockResolvedValueOnce({ scope: 'partner', orgAccess: 'all', permissions: [{ resource: 'devices', action: 'read' }] });
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1')).toBe(false);
    m.getUserPermissions.mockResolvedValueOnce({ scope: 'partner', orgAccess: 'all', permissions: [{ resource: 'tickets', action: 'read' }] });
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1')).toBe(true);
  });
  it('is false when permissions resolve to null', async () => {
    m.getUserPermissions.mockResolvedValueOnce(null);
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1')).toBe(false);
  });

  it('requires the current device site to remain inside a restricted org member ceiling', async () => {
    m.getUserPermissions.mockResolvedValueOnce({
      scope: 'org', orgId: 'o-1', allowedSiteIds: ['s-allowed'],
      permissions: [{ resource: 'tickets', action: 'read' }],
    });
    m.selectRows.mockResolvedValueOnce([{ orgId: 'o-1', siteId: 's-hidden' }]);
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1', 'd-1')).toBe(false);
  });

  it('fails closed for a restricted ticket whose current device is missing or site-null', async () => {
    for (const rows of [[], [{ orgId: 'o-1', siteId: null }]]) {
      m.getUserPermissions.mockResolvedValueOnce({
        scope: 'org', orgId: 'o-1', allowedSiteIds: ['s-allowed'],
        permissions: [{ resource: 'tickets', action: 'read' }],
      });
      m.selectRows.mockResolvedValueOnce(rows);
      expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1', 'd-1')).toBe(false);
    }
  });

  it('does not read the device for unrestricted or deviceless tickets', async () => {
    m.getUserPermissions.mockResolvedValue({
      scope: 'partner', orgAccess: 'all',
      permissions: [{ resource: 'tickets', action: 'read' }],
    });
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1', 'd-1')).toBe(true);
    expect(await isAuthorisedForTicket('u-2', 'p-1', 'o-1', null)).toBe(true);
    expect(m.selectRows).not.toHaveBeenCalled();
  });
});

describe('isEligibleTicketRecipient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getUserPermissions.mockReset();
  });

  it('bypasses cached permissions when revalidating a changed ticket scope', async () => {
    m.getUserPermissions.mockResolvedValueOnce(null);
    const active = { userId: 'u-2', partnerId: 'p-1', status: 'active', email: null };
    expect(await isEligibleTicketRecipient(active, 'p-1', 'o-1', null, { bypassCache: true })).toBe(false);
    expect(m.getUserPermissions).toHaveBeenCalledWith('u-2', { partnerId: 'p-1', orgId: 'o-1' }, { bypassCache: true });
  });

  it('requires an active same-partner recipient before resolving permissions', async () => {
    const invited = { userId: 'u-2', partnerId: 'p-1', status: 'invited', email: 'u@example.test' };
    const foreign = { userId: 'u-3', partnerId: 'p-2', status: 'active', email: null };
    expect(await isEligibleTicketRecipient(invited, 'p-1', 'o-1')).toBe(false);
    expect(await isEligibleTicketRecipient(foreign, 'p-1', 'o-1')).toBe(false);
    expect(m.getUserPermissions).not.toHaveBeenCalled();
  });

  it('admits an active same-partner recipient only through the canonical ticket check', async () => {
    m.getUserPermissions.mockResolvedValueOnce({
      scope: 'partner', orgAccess: 'all',
      permissions: [{ resource: 'tickets', action: 'read' }],
    });
    const active = { userId: 'u-2', partnerId: 'p-1', status: 'active', email: null };
    expect(await isEligibleTicketRecipient(active, 'p-1', 'o-1')).toBe(true);
  });
});

/**
 * Two-phase by design (#4281 review): `admitPush` is Redis-only so the worker
 * can run it with NO DB context open, and `resolvePushJobs` does ONE batched
 * device read inside a short system context. Previously both ran per-recipient
 * inside the single open fan-out transaction (#1105 class).
 */
describe('admitPush', () => {
  beforeEach(() => { vi.clearAllMocks(); __resetApnsWarnForTests(); m.isApnsConfigured.mockReturnValue(true); m.checkNotificationThrottle.mockResolvedValue({ allowed: true, currentCount: 1, windowExpiresAt: 0 }); });

  it('admits nobody and reads no tokens when APNs is not configured (D8)', async () => {
    m.isApnsConfigured.mockReturnValue(false);
    expect(await admitPush([{ userId: 'u-2', spec }])).toEqual([]);
    expect(m.checkNotificationThrottle).not.toHaveBeenCalled();
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('drops a throttled recipient (D6), keeps the rest, and touches no DB at all', async () => {
    m.checkNotificationThrottle
      .mockResolvedValueOnce({ allowed: false, currentCount: 21, windowExpiresAt: 0 })
      .mockResolvedValueOnce({ allowed: true, currentCount: 1, windowExpiresAt: 0 });
    const out = await admitPush([{ userId: 'u-2', spec }, { userId: 'u-3', spec }]);
    expect(out.map((p) => p.userId)).toEqual(['u-3']);
    expect(m.checkNotificationThrottle).toHaveBeenCalledWith('mobile-ticket', 'user:u-2', 20, 300);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });
});

describe('resolvePushJobs', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns no job for a recipient whose devices are all in quiet hours (D12)', async () => {
    m.selectRows.mockResolvedValueOnce([{ userId: 'u-2', apns: 'tok-1', fcm: null, platform: 'ios', quietHours: { start: '00:00', end: '00:00', timezone: 'UTC' } }]);
    expect(await resolvePushJobs([{ userId: 'u-2', spec }])).toEqual([]);
  });

  it('reads every recipient in ONE batched query and tags each job with its own tokens', async () => {
    m.selectRows.mockResolvedValueOnce([
      { userId: 'u-2', apns: 'tok-1', fcm: null, platform: 'ios', quietHours: null },
      { userId: 'u-3', apns: null, fcm: 'tok-2', platform: 'android', quietHours: null },
    ]);
    const jobs = await resolvePushJobs([{ userId: 'u-2', spec }, { userId: 'u-3', spec }]);
    expect(jobs).toEqual([
      { tokens: [{ token: 'tok-1', platform: 'ios', provider: 'apns' }], spec },
      { tokens: [{ token: 'tok-2', platform: 'android', provider: 'fcm' }], spec },
    ]);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('is a no-op with no pending pushes', async () => {
    expect(await resolvePushJobs([])).toEqual([]);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });
});

describe('requester reply pushes', () => {
  const reply = buildTicketPush({
    ticketId: 't-1', reason: 'requester_reply', authorName: null, internalNumber: null, orgName: 'Org',
  });
  const pending = { userId: 'u', spec: reply, minAppVersion: '1.10.0' };
  const pendingReply = { ...pending, budget: 'reply' as const };

  it('omits absent identifiers and uses the generic author', () => {
    expect(reply.title).toBe('A person replied');
    expect(reply.data).toEqual({ type: 'ticket', ticketId: 't-1', reason: 'requester_reply' });
    expect(reply.ttl).toBe(spec.ttl);
  });

  it('gates each device by semantic version without filtering another push for the same user', async () => {
    m.selectRows.mockResolvedValueOnce([null, '', 'invalid', '1.9.9', '1.10.0', '2.0.0'].map((appVersion, i) => ({
      userId: 'u', appVersion, apns: String(i), platform: 'ios', quietHours: null,
    })));
    const jobs = await resolvePushJobs([pending, { userId: 'u', spec }]);
    expect(jobs.map(job => job.tokens.map(t => t.token))).toEqual([['4', '5'], ['0', '1', '2', '3', '4', '5']]);
  });

  it('honors the reply throttle and device quiet hours even on supported versions', async () => {
    m.checkNotificationThrottle.mockResolvedValueOnce({ allowed: false, currentCount: 21, windowExpiresAt: 0 });
    expect(await admitPush([pendingReply])).toEqual([]);
    expect(m.checkNotificationThrottle).toHaveBeenCalledWith('mobile-ticket-reply', 'user:u', 20, 300);
    m.selectRows.mockResolvedValueOnce([{
      userId: 'u', appVersion: '2.0.0', apns: 'quiet', platform: 'ios',
      quietHours: { start: '00:00', end: '00:00', timezone: 'UTC' },
    }]);
    expect(await resolvePushJobs([pendingReply])).toEqual([]);
  });
});

/**
 * #14033: a reply push and the other ticket pushes are counted in separate
 * windows, so a burst of one cannot use up the other. The fake below counts per
 * (channel, scope) exactly as the Redis throttle keys them.
 */
describe('ticket push throttle budgets', () => {
  const reply = buildTicketPush({ ticketId: 't-1', reason: 'requester_reply', authorName: 'Sam', internalNumber: 'T-1', orgName: 'Org' });
  const replyPush = { userId: 'u', spec: reply, budget: 'reply' as const };
  const ticketPush = { userId: 'u', spec };

  beforeEach(() => {
    vi.clearAllMocks();
    m.isApnsConfigured.mockReturnValue(true);
    const counts = new Map<string, number>();
    m.checkNotificationThrottle.mockImplementation((async (channel: string, scope: string, max: number) => {
      const key = `${channel}:${scope}`;
      const count = (counts.get(key) ?? 0) + 1;
      if (count > max) return { allowed: false, currentCount: count - 1, windowExpiresAt: 0 };
      counts.set(key, count);
      return { allowed: true, currentCount: count, windowExpiresAt: 0 };
    }) as never);
  });

  const burst = (p: { userId: string; spec: typeof spec }, n: number) => Array.from({ length: n }, () => p);

  it('names each budget in one place with distinct keys', () => {
    expect(TICKET_PUSH_BUDGETS.ticket).toEqual({ channel: 'mobile-ticket', max: 20, windowSeconds: 300 });
    expect(TICKET_PUSH_BUDGETS.reply).toEqual({ channel: 'mobile-ticket-reply', max: 20, windowSeconds: 300 });
  });

  it('still admits a reply push after an assignment burst used up the ticket budget', async () => {
    const max = TICKET_PUSH_BUDGETS.ticket.max;
    expect(await admitPush(burst(ticketPush, max + 5))).toHaveLength(max);
    expect(await admitPush([ticketPush])).toEqual([]);
    expect(await admitPush([replyPush])).toEqual([replyPush]);
  });

  it('still admits an assignment push after a reply burst used up the reply budget', async () => {
    const max = TICKET_PUSH_BUDGETS.reply.max;
    expect(await admitPush(burst(replyPush, max + 5))).toHaveLength(max);
    expect(await admitPush([replyPush])).toEqual([]);
    expect(await admitPush([ticketPush])).toEqual([ticketPush]);
  });

  it('throttles reply pushes per user within the reply budget', async () => {
    const max = TICKET_PUSH_BUDGETS.reply.max;
    const other = { ...replyPush, userId: 'u-2' };
    expect(await admitPush(burst(replyPush, max))).toHaveLength(max);
    expect(await admitPush([replyPush, other])).toEqual([other]);
    expect(m.checkNotificationThrottle).toHaveBeenLastCalledWith('mobile-ticket-reply', 'user:u-2', max, 300);
  });
});
