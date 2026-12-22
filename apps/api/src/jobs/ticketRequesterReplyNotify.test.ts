import { beforeEach, expect, it, vi } from 'vitest';
import { REQUESTER_REPLY_PUSH_MIN_APP_VERSION } from '@breeze/shared';
import type { TicketEvent } from '../services/ticketEvents';
import { collectRequesterReplyNotifications } from './ticketRequesterReplyNotify';

const m = vi.hoisted(() => ({
  query: vi.fn(), managers: vi.fn(), notify: vi.fn(), permissions: vi.fn(), candidate: vi.fn(),
}));
vi.mock('../db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  return { db: drizzle(m.query) };
});
vi.mock('../services/userNotifications', () => ({ createNotification: m.notify }));
vi.mock('../services/usersWithPermission', () => ({ resolveUsersWithPermissionForOrg: m.managers }));
vi.mock('../services/permissions', async (orig) => ({
  ...await orig<typeof import('../services/permissions')>(), getUserPermissions: m.permissions,
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/ticketPush', async (orig) => ({
  ...await orig<typeof import('../services/ticketPush')>(),
  loadUserCandidate: m.candidate,
  loadTicketPushPrefs: async () => ({ repliesEnabled: true }),
}));

const event: Extract<TicketEvent, { type: 'ticket.requester_replied' }> = {
  type: 'ticket.requester_replied', ticketId: 'new', eventId: 'e', orgId: 'org', partnerId: null,
  payload: { channel: 'portal', commentId: 'c', liveUserId: null, previousTicketId: null },
};
const ticket = {
  id: 'new', org_id: 'org', partner_id: 'p', device_id: 'device', assigned_to: 'tech',
  internal_number: 'T-1', ticket_number: 'public', deleted_at: null,
};
let authorName: string;
let current: Record<string, unknown> | null;
let previous: Record<string, unknown>;
let staff: Record<string, string>;
const recipients = () => m.notify.mock.calls.map(([row]) => row.userId);
const collect = (payload: Partial<typeof event.payload> = {}, presenceHolderUserId?: string) =>
  collectRequesterReplyNotifications({ ...event, payload: { ...event.payload, ...payload } }, 'e', { presenceHolderUserId });

beforeEach(() => {
  vi.resetAllMocks();
  authorName = '  Sam  ';
  current = { ...ticket };
  previous = { ...ticket, id: 'old', org_id: 'old-org', device_id: 'old-device', assigned_to: 'prior' };
  staff = {};
  m.notify.mockResolvedValue('row');
  m.managers.mockResolvedValue([]);
  m.candidate.mockImplementation((userId: string) => ({
    userId, status: userId === 'inactive' ? 'inactive' : 'active', partnerId: userId === 'foreign' ? 'other' : 'p',
  }));
  m.permissions.mockImplementation((id: string) => ({
    scope: 'organization', orgId: id === 'wrong-org' ? 'other' : 'org',
    allowedSiteIds: id === 'wrong-site' ? ['elsewhere'] : undefined,
    permissions: id === 'no-read' ? [] : [{ resource: 'tickets', action: 'read' }],
  }));
  // Exercise the real SQL, returning positional rows in projection order.
  m.query.mockImplementation((sql: string, params: string[]) => {
    const row = (record?: Record<string, unknown> | null) => ({
      rows: record ? [Array.from(sql.split(' from ')[0]!.matchAll(/"([^"]+)"/g), match => record[match[1]!] ?? null)] : [],
    });
    if (sql.includes('from "tickets"')) return row(params[0] === 'new' ? current : previous);
    if (sql.includes('from "organizations"')) return row({ name: 'Org' });
    if (sql.includes('from "devices"')) {
      expect(params).toContain('device');
      return row({ org_id: 'org', site_id: 'site' });
    }
    expect(sql).toContain('from "ticket_comments"');
    expect(sql).not.toContain('"content"');
    if (sql.includes('"author_name"')) {
      expect(params).toEqual(expect.arrayContaining(['new', 'c']));
      return row({ author_name: authorName });
    }
    expect(sql).toMatch(/"is_public" = \$\d/);
    expect(params).toContain(true);
    expect(sql).toMatch(/"comment_type" = \$\d/);
    expect(params).toContain('comment');
    expect(sql).toContain('"deleted_at" is null');
    expect(sql).toContain('"user_id" is not null');
    expect(sql).toMatch(/order by .*"created_at" desc/);
    const id = staff[params[0]!];
    return row(id ? { user_id: id } : null);
  });
});

it('notifies the assignee and live user once each with only name and ticket identifiers', async () => {
  const { pushes } = await collect({ liveUserId: 'live' });
  expect(recipients()).toEqual(['tech', 'live']);
  expect(pushes.map(p => p.userId)).toEqual(recipients());
  expect(m.permissions).toHaveBeenCalledWith('tech', { partnerId: 'p', orgId: 'org' }, { bypassCache: true });
  expect(pushes[0]?.minAppVersion).toBe(REQUESTER_REPLY_PUSH_MIN_APP_VERSION);
  expect(pushes.map(p => p.budget)).toEqual(['reply', 'reply']);
  expect(m.notify).toHaveBeenCalledWith({
    userId: 'tech', orgId: 'org', type: 'ticket', priority: 'normal', message: null,
    title: 'Sam replied on T-1', link: '/tickets#T-1', dedupeKey: 'ticket:new:reply:e:tech',
    metadata: { reason: 'requester_reply', ticketId: 'new', commentId: 'c' },
  });
  m.notify.mockClear();
  await collect({ liveUserId: 'tech' });
  expect(recipients()).toEqual(['tech']);
});

it('suppresses the eligible holder and all fallback, while keeping other primary recipients', async () => {
  staff.new = 'staff';
  expect((await collect({}, 'tech')).pushes).toEqual([]);
  expect(recipients()).toEqual([]);
  current = { ...ticket, assigned_to: null };
  await collect({}, 'watching');
  expect(recipients()).toEqual([]);
  await collect({ liveUserId: 'live' }, 'watching');
  expect(recipients()).toEqual(['live']);
  expect(m.managers).not.toHaveBeenCalled();
});

it('falls back to the latest public staff author when primary users and holder are ineligible', async () => {
  current = { ...ticket, assigned_to: 'foreign' };
  staff.new = 'staff';
  await collect({ liveUserId: 'inactive', commentId: null }, 'wrong-site');
  expect(recipients()).toEqual(['staff']);
  expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'A person replied on T-1' }));
});

it.each(['prior', 'wrong-site'])('checks previous assignee %s then staff against the new ticket', async assigned => {
  current = { ...ticket, assigned_to: null };
  previous.assigned_to = assigned;
  staff.old = 'older';
  const { pushes } = await collect({ previousTicketId: 'old' });
  expect(recipients()).toEqual([assigned === 'prior' ? 'prior' : 'older']);
  expect(pushes.map(p => p.userId)).toEqual(recipients());
  for (const [, scope] of m.permissions.mock.calls) expect(scope).toEqual({ partnerId: 'p', orgId: 'org' });
});

it.each(['foreign', 'inactive', 'no-read', 'wrong-org', 'wrong-site'])('rejects %s without reviving the previous assignee', async id => {
  current = { ...ticket, assigned_to: id };
  expect((await collect({ previousTicketId: 'old' })).pushes).toEqual([]);
  expect(recipients()).toEqual([]);
  expect(m.managers).toHaveBeenCalledWith('org', { resource: 'tickets', action: 'manage' });
});

it('caps the sorted eligible managers at 25 and never pushes', async () => {
  current = { ...ticket, assigned_to: null };
  const ids = Array.from({ length: 26 }, (_, i) => 'user-' + (10 + i));
  m.managers.mockResolvedValue([...ids].reverse().concat('inactive'));
  expect((await collect()).pushes).toEqual([]);
  expect(recipients()).toEqual(ids.slice(0, 25));
});

it('retries a missing ticket and ignores a deleted one', async () => {
  current = null;
  await expect(collect()).rejects.toThrow('Ticket not found for requester reply: new');
  current = { ...ticket, deleted_at: new Date().toISOString() };
  expect((await collect()).pushes).toEqual([]);
  expect(recipients()).toEqual([]);
});

it('warns when the partner cannot be resolved unless the ticket was deleted', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    current = { ...ticket, partner_id: null, deleted_at: new Date().toISOString() };
    expect(await collect()).toEqual({ pushes: [] });
    expect(warn).not.toHaveBeenCalled();
    current = { ...ticket, partner_id: null };
    expect(await collect()).toEqual({ pushes: [] });
    expect(warn).toHaveBeenCalledWith(expect.any(String), { ticketId: 'new', orgId: 'org' });
    expect(recipients()).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

it('preserves the ticket label for long or blank author names', async () => {
  current = { ...ticket, internal_number: null };
  authorName = 'A'.repeat(255);
  await collect();
  expect(m.notify.mock.calls[0]![0].title).toHaveLength(255);
  expect(m.notify.mock.calls[0]![0].title).toMatch(/ replied on public$/);
  authorName = '   ';
  await collect();
  expect(m.notify).toHaveBeenLastCalledWith(expect.objectContaining({
    title: 'A person replied on public', link: '/tickets#new',
  }));
});
