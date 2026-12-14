import { DatabaseSync } from 'node:sqlite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../db';
import { tickets } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import { ticketsRoutes } from './index';
import { unreadRepliesCondition, unreadReplyCounts, waitingForTechnicianCondition } from './replyFilters';

let store: DatabaseSync;
const { lookup, grants, statements } = vi.hoisted(() => ({
  lookup: vi.fn<typeof import('./tickets').getScopedTicketOr404>(),
  grants: vi.fn<typeof import('../../services/permissions').getUserPermissions>(),
  statements: [] as string[],
}));
vi.mock('./tickets', async original => ({
  ...await original<typeof import('./tickets')>(), getScopedTicketOr404: lookup,
}));
vi.mock('../../services/permissions', async original => ({
  ...await original<typeof import('../../services/permissions')>(), getUserPermissions: grants,
}));
vi.mock('../../db', async original => ({
  ...await original<typeof import('../../db')>(),
  db: drizzle(async (statement, params) => {
    statements.push(statement);
    const bindings = Object.fromEntries(params.map((v, i) => [`$${i + 1}`, typeof v === 'boolean' ? Number(v) : v]));
    return { rows: store.prepare(statement).all(bindings).map(row => Object.values(row)) };
  }),
}));

const id = crypto.randomUUID();
const other = crypto.randomUUID();
const userId = crypto.randomUUID();
const colleague = crypto.randomUUID();
const orgId = crypto.randomUUID();
const auth: AuthContext = {
  principal: { kind: 'user_session' }, user: { id: userId, name: 'Pat', email: 'pat@example.com', isPlatformAdmin: false },
  token: null, scope: 'organization', orgId, partnerId: null, accessibleOrgIds: [orgId],
  orgCondition: () => sql`true`, canAccessOrg: org => org === orgId,
};
const permissions: UserPermissions = {
  scope: 'organization', orgId, partnerId: null, roleId: crypto.randomUUID(),
  permissions: [{ resource: 'tickets', action: 'read' }],
};
const app = new Hono();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/tickets', ticketsRoutes);
const send = (target: string = id) => app.request(`/tickets/${target}/reply-notifications/read`, { method: 'POST' });

beforeEach(() => {
  vi.clearAllMocks();
  statements.length = 0;
  grants.mockResolvedValue(permissions);
  auth.principal = { kind: 'user_session' };
  lookup.mockResolvedValue({ id, orgId } as typeof tickets.$inferSelect);
  store = new DatabaseSync(':memory:');
  store.function('split_part', (value, delimiter, field) =>
    value == null ? null : String(value).split(String(delimiter))[Number(field) - 1] ?? '');
  store.exec(`
    CREATE TABLE tickets (id, status, submitted_by, requester_contact_id);
    CREATE TABLE ticket_comments (id integer primary key, ticket_id, created_at, is_public, deleted_at,
      author_role, comment_type, author_type, origin_principal_kind, original_author_kind, portal_user_id, sender_contact_id);
    CREATE TABLE user_notifications (id integer primary key, user_id, read, read_at, dedupe_key);
  `);
  const ticket = store.prepare("INSERT INTO tickets VALUES (?, 'open', null, null)");
  ticket.run(id);
  ticket.run(other);
  const notice = store.prepare('INSERT INTO user_notifications VALUES (null, ?, ?, null, ?)');
  notice.run(userId, 0, `ticket:${id}:reply:a:${userId}`);
  notice.run(userId, 0, `ticket:${id}:reply:b:${userId}`);
  notice.run(userId, 1, `ticket:${other}:reply:c:${userId}`);
  notice.run(userId, 0, `ticket:${other}:assigned`);
  notice.run(userId, 0, null);
  for (const target of [id, other]) notice.run(colleague, 0, `ticket:${target}:reply:d:${colleague}`);
});
afterEach(() => store.close());

it('filters unread replies by caller and ticket and groups the whole page in one query', async () => {
  expect(await unreadReplyCounts(userId, [])).toEqual(new Map());
  expect(await unreadReplyCounts(userId, [other])).toEqual(new Map());
  expect(statements).toHaveLength(1);
  statements.length = 0;
  expect(await unreadReplyCounts(userId, [id, other])).toEqual(new Map([[id, 2]]));
  expect(statements).toHaveLength(1);
  expect(statements[0]).toMatch(/group by/i);
  expect(statements[0]).not.toContain('"tickets"');
  for (const value of [true, false]) {
    const rows = await db.select({ id: tickets.id }).from(tickets).where(unreadRepliesCondition(userId, value));
    expect(rows).toEqual([{ id: value ? id : other }]);
    expect(statements.at(-1)).toMatch(/in \(select split_part\(/i);
  }
});

it('waits only for the latest public, undeleted, non-system customer comment on an open ticket', async () => {
  const matching = (value = true) => db.select({ id: tickets.id }).from(tickets)
    .where(waitingForTechnicianCondition(['open'], value));
  const add = store.prepare(`INSERT INTO ticket_comments VALUES (null, ?, ?, ?, ?, ?, 'comment', ?, 'user', null, null, null)`);
  expect(await matching()).toEqual([]);
  add.run(id, 1, 1, null, 'requester', null);
  add.run(id, 2, 0, null, 'technician', null);
  add.run(id, 3, 1, 3, 'technician', null);
  add.run(id, 4, 1, null, 'system', null);
  expect(await matching()).toEqual([{ id }]);
  expect(await matching(false)).toEqual([{ id: other }]);
  add.run(id, 5, 1, null, 'technician', null);
  expect(await matching()).toEqual([]);
  add.run(id, 6, 1, null, 'participant', null);
  expect(await matching()).toEqual([{ id }]);
  add.run(id, 7, 1, null, 'ai_assistant', null);
  expect(await matching()).toEqual([]);
  add.run(id, 8, 1, null, null, 'assist');
  expect(await matching()).toEqual([{ id }]);
  add.run(id, 9, 1, null, null, 'ai_agent');
  expect(await matching()).toEqual([]);
  add.run(id, 10, 1, null, null, 'portal');
  expect(await matching()).toEqual([{ id }]);
  store.exec("UPDATE tickets SET status = 'closed'");
  expect(await matching()).toEqual([]);
  expect(await matching(false)).toHaveLength(2);
});

it('marks only this caller’s replies for the visible ticket and is idempotent', async () => {
  store.prepare('INSERT INTO user_notifications VALUES (null, ?, 0, null, ?)').run(userId, `ticket:${other}:reply:x:${userId}`);
  const response = await send();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ marked: 2 });
  expect(lookup).toHaveBeenCalledWith(auth, id);
  expect(store.prepare('select id from user_notifications where read_at is not null').all()).toEqual([{ id: 1 }, { id: 2 }]);
  expect(store.prepare('select read from user_notifications where user_id = ? and dedupe_key = ?')
    .all(colleague, `ticket:${id}:reply:d:${colleague}`)).toEqual([{ read: 0 }]);
  expect(await (await send()).json()).toEqual({ marked: 0 });
});

it('returns 404 without writing for an inaccessible ticket', async () => {
  lookup.mockResolvedValue(null);
  expect((await send()).status).toBe(404);
  expect(lookup).toHaveBeenCalledWith(auth, id);
  expect(statements).toEqual([]);
});

it('requires ticket read, an interactive session and a valid ticket id', async () => {
  expect((await send('invalid')).status).toBe(400);
  grants.mockResolvedValue({ ...permissions, permissions: [] });
  expect((await send()).status).toBe(403);
  grants.mockResolvedValue(permissions);
  auth.principal = { kind: 'api_key' };
  expect((await send()).status).toBe(403);
  expect(lookup).not.toHaveBeenCalled();
});
