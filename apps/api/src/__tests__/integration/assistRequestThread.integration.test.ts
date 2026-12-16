import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { helperRoutes } from '../../routes/helper';
import { describe, expect, it, vi } from 'vitest';
import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { aiSessions, assistRequests, auditLogs, contacts, devices, organizations, partners, ticketComments, tickets } from '../../db/schema';
import { createAssistRequest } from '../../services/assistRequests/create';
import { listAssistRequests } from '../../services/assistRequests/list';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { addTicketComment, changeTicketStatus } from '../../services/ticketService';
import { insertEmailAuthoredComment } from '../../services/inboundEmail/emailComments';
import { mergeTickets } from '../../services/ticketMerge';
import { TicketMergedError } from '../../services/ticketMerge/errors';
import { getTestDb } from './setup';

async function requestFixture(displayUsername: string | null = 'Dana') {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const enrolled = await createDevice({ orgId: org.id, siteId: site.id });
  const [device] = await getTestDb().select({
    id: devices.id, agentId: devices.agentId, ownershipEpoch: devices.ownershipEpoch, orgId: devices.orgId,
  }).from(devices).where(eq(devices.id, enrolled.id));
  if (!device) throw new Error('Missing enrolled device');
  const principal = { principalKind: 'windows_sid' as const, principalKey: 'win:S-1-5-21-101', displayUsername };
  const ctx = { scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id],
    accessiblePartnerIds: [], currentPartnerId: partner.id, userId: null };
  const input = { entryPoint: 'form' as const, text: 'Printer is offline\nIt started this morning',
    blocking: false, wantsPerson: false, clientNonce: randomUUID() };
  const inHelper = <T>(fn: () => Promise<T>) => withDbAccessContext(ctx, fn);
  return { device, principal, ctx, input, inHelper, partner };
}

describe('creating and listing Assist requests', () => {
  it('a repeated create with the same nonce returns the first request and creates one ticket', async () => {
    const { device, principal, input, inHelper } = await requestFixture();
    // Postgres treats both spellings as the same UUID.
    const send = (clientNonce: string) => createAssistRequest(device, principal, { ...input, clientNonce }, inHelper);
    const nonce = 'af67253b-0ded-4a21-aae1-f47c599b4770';
    const results = await Promise.all([send(nonce), send(nonce.toUpperCase())]);
    expect(results.map(r => r?.created).sort()).toEqual([false, true]);
    expect(results[0]?.request).toEqual(results[1]?.request);
    expect(await getTestDb().select({ id: tickets.id }).from(tickets)
      .where(and(eq(tickets.orgId, device.orgId), eq(tickets.source, 'assist')))).toHaveLength(1);
    expect(await getTestDb().select({ id: auditLogs.id }).from(auditLogs)
      .where(and(eq(auditLogs.orgId, device.orgId), eq(auditLogs.action, 'ticket.create')))).toHaveLength(1);
  });

  it.each([
    { name: 'x'.repeat(256), stored: 'x'.repeat(255), blocking: true },
    { name: '😀'.repeat(255), stored: '😀'.repeat(255), blocking: false },
    { name: null, stored: null, blocking: false },
  ])('stores the attested owner and a bounded nullable submitter on the ticket', async ({ name, stored, blocking }) => {
    const { device, principal, input, inHelper } = await requestFixture(name);
    const result = await inHelper(() => createAssistRequest(device, principal, { ...input, blocking }));
    expect(result?.created).toBe(true);
    const [pair] = await getTestDb().select({ ticket: tickets, owner: assistRequests.ownerDisplayName })
      .from(assistRequests).innerJoin(tickets, eq(tickets.id, assistRequests.ticketId))
      .where(eq(assistRequests.id, result!.request.id));
    expect(pair?.owner).toBe(name);
    expect(pair?.ticket).toMatchObject({
      source: 'assist', deviceId: device.id, deviceLinkSource: 'assist', priority: blocking ? 'high' : 'normal',
      subject: 'Printer is offline', description: input.text, submitterName: stored,
      submitterEmail: null, submittedBy: null, requesterContactId: null,
    });
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const nonce = randomUUID();
    await replyToAssistRequest(device, principal, result!.request.id, {
      body: 'More information', attachmentIds: [], clientNonce: nonce,
    }, inHelper);
    const [comment] = await getTestDb().execute(sql`SELECT author_name FROM ticket_comments
      WHERE ticket_id=${pair!.ticket.id} AND client_nonce=${nonce}`);
    expect(comment?.author_name).toBe(stored);
  });

  it('a chat request requires a session belonging to the credential owner', async () => {
    const { device, principal, input, inHelper } = await requestFixture();
    const [other, own] = await getTestDb().insert(aiSessions).values(['win:S-1-5-21-102', principal.principalKey]
      .map(principalKey => ({ deviceId: device.id, orgId: device.orgId, model: 'test',
        contextSnapshot: { source: 'helper', principalKey } }))).returning({ id: aiSessions.id });
    const send = (sessionId?: string) => inHelper(() => createAssistRequest(device, principal,
      { ...input, clientNonce: randomUUID(), entryPoint: 'chat', sessionId, subject: 'Previewed summary' }));
    expect(await send(other!.id)).toBeNull();
    expect(await send()).toBeNull();
    expect((await send(own!.id))?.request.subject).toBe('Previewed summary');
  });

  it.each(['device', 'chat session'] as const)('rechecks the %s under lock after helper preflight', async change => {
    const { device, principal, input, inHelper } = await requestFixture();
    const [session] = await getTestDb().insert(aiSessions).values({ orgId: device.orgId, deviceId: device.id,
      model: 'test', contextSnapshot: { source: 'helper', principalKey: principal.principalKey },
    }).returning({ id: aiSessions.id });
    const afterRead = async <T>(fn: () => Promise<T>) => {
      const result = await inHelper(fn);
      if (change === 'device') {
        await getTestDb().update(devices).set({ agentId: randomUUID() }).where(eq(devices.id, device.id));
      } else {
        await getTestDb().update(aiSessions).set({ contextSnapshot: { source: 'helper', principalKey: 'win:S-1-5-21-102' } })
          .where(eq(aiSessions.id, session!.id));
      }
      return result;
    };
    expect(await createAssistRequest(device, principal, { ...input, entryPoint: 'chat', sessionId: session!.id }, afterRead)).toBeNull();
    expect(await getTestDb().select({ id: tickets.id }).from(tickets).where(eq(tickets.orgId, device.orgId))).toHaveLength(0);
  });

  it('replay rechecks service management after helper preflight', async () => {
    const { device, principal, input, inHelper, partner } = await requestFixture();
    expect((await inHelper(() => createAssistRequest(device, principal, input)))?.created).toBe(true);
    const afterRead = async <T>(fn: () => Promise<T>) => {
      const result = await inHelper(fn);
      await getTestDb().update(partners).set({ serviceManagementMode: 'off' }).where(eq(partners.id, partner.id));
      return result;
    };
    await expect(createAssistRequest(device, principal, input, afterRead)).rejects.toMatchObject({ code: 'service_management_off', status: 409 });
  });

  it('list returns only this owner’s requests on this install in the device’s org', async () => {
    const { device, principal, input, inHelper } = await requestFixture();
    const created = await inHelper(() => createAssistRequest(device, principal, input));
    const list = (d = device, p = principal) => inHelper(() => listAssistRequests(d, p));
    expect(await list()).toEqual([created!.request]);
    for (const other of [
      { ...device, id: randomUUID() }, { ...device, agentId: randomUUID() },
      { ...device, ownershipEpoch: device.ownershipEpoch + 1 }, { ...device, orgId: randomUUID() },
    ]) expect(await list(other)).toEqual([]);
    expect(await list(device, { ...principal, principalKey: 'win:S-1-5-21-102' })).toEqual([]);
  });
});

describe('Assist staff activity', () => {
  async function setupWriters() {
    const f = await requestFixture();
    const user = await createUser({ partnerId: f.partner.id, withMembership: true });
    const actor = { kind: 'user' as const, userId: user.id, name: user.name };
    const asTech = <T>(fn: () => Promise<T>) => withDbAccessContext({ ...f.ctx, userId: user.id }, fn);
    async function makeRequest() {
      const created = await f.inHelper(() => createAssistRequest(f.device, f.principal, {
        ...f.input, clientNonce: randomUUID(),
      }));
      const [request] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, created!.request.id));
      return request!;
    }
    async function seq(ticketId: string) {
      const [r] = await getTestDb().select({ staff: assistRequests.staffActivitySeq, read: assistRequests.readSeq })
        .from(assistRequests).where(eq(assistRequests.ticketId, ticketId));
      return r!;
    }
    return { makeRequest, asTech, actor, seq, ctx: f.ctx, partnerId: f.partner.id };
  }

  it('advances activity for a public technician reply, an email and a core status change', async () => {
    const { makeRequest, asTech, actor, seq } = await setupWriters();
    const { ticketId } = await makeRequest();
    await asTech(() => addTicketComment(ticketId, { isPublic: false, content: 'Internal note' }, actor));
    expect(await seq(ticketId)).toEqual({ staff: 0n, read: 0n });
    await asTech(() => addTicketComment(ticketId, { isPublic: true, content: 'Checking now' }, actor));
    const comment = await seq(ticketId);
    expect(comment.staff).toBeGreaterThan(comment.read);
    await withSystemDbAccessContext(() => insertEmailAuthoredComment({ ticketId, authorRole: 'participant', authorName: 'Email sender', content: 'Update' }));
    const email = await seq(ticketId);
    expect(email.staff).toBeGreaterThan(comment.staff);
    await asTech(() => changeTicketStatus(ticketId, { status: 'open' }, {}, actor));
    expect((await seq(ticketId)).staff).toBeGreaterThan(email.staff);
  });

  async function twoWriters() {
    const f = await setupWriters();
    const other = await createUser({ partnerId: f.partnerId, withMembership: true });
    const otherActor = { kind: 'user' as const, userId: other.id, name: other.name };
    const first = await f.makeRequest();
    const second = await f.makeRequest();
    const onSecondConnection = <T>(work: () => Promise<T>) => runOutsideDbContext(() =>
      withDbAccessContext({ ...f.ctx, userId: other.id }, async () => {
        await db.execute(sql`SET LOCAL lock_timeout = '3s'`);
        return work();
      }));
    return { ...f, first, second, otherActor, onSecondConnection };
  }

  it('commits a two-ticket status change and a concurrent public comment on the second ticket', async () => {
    const { first, second, asTech, actor, otherActor, onSecondConnection } = await twoWriters();
    await asTech(async () => {
      const [bulk] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await changeTicketStatus(first.ticketId, { status: 'pending' }, {}, actor);

      let notifyCommentWritten!: () => void;
      const commentWritten = new Promise<void>((resolve) => { notifyCommentWritten = resolve; });
      const comment = onSecondConnection(async () => {
        await addTicketComment(second.ticketId, { isPublic: true, content: 'Public update' }, otherActor);
        notifyCommentWritten();
        // Commit once Postgres sees the bulk writer waiting for our second ticket.
        await vi.waitFor(async () => {
          const [lock] = await db.execute<{ waiting: boolean }>(sql`
            SELECT pg_backend_pid() = ANY(pg_blocking_pids(${bulk!.pid})) AS waiting`);
          expect(lock?.waiting).toBe(true);
        }, { timeout: 8000, interval: 25 });
      });
      try {
        await Promise.race([commentWritten, comment]);
        await changeTicketStatus(second.ticketId, { status: 'pending' }, {}, actor);
      } finally {
        await comment;
      }
    });
    const updated = await getTestDb().execute(sql`SELECT id, status FROM tickets
      WHERE id IN (${first.ticketId}, ${second.ticketId})`);
    expect(updated).toEqual(expect.arrayContaining([
      { id: first.ticketId, status: 'pending' }, { id: second.ticketId, status: 'pending' },
    ]));
    expect(await getTestDb().execute(sql`SELECT content FROM ticket_comments WHERE ticket_id = ${second.ticketId}
      AND is_public AND comment_type = 'comment'`)).toEqual([{ content: 'Public update' }]);
  }, 30_000);

  it('keeps both requests unread when the larger activity sequence commits first', async () => {
    const { first, second, asTech, actor, otherActor, onSecondConnection, seq } = await twoWriters();
    await asTech(async () => {
      await addTicketComment(first.ticketId, { isPublic: true, content: 'Allocated first' }, actor);
      await onSecondConnection(() =>
        addTicketComment(second.ticketId, { isPublic: true, content: 'Committed first' }, otherActor));
      // The observer reads committed state before the first connection may commit.
      expect(await seq(first.ticketId)).toEqual({ staff: 0n, read: 0n });
      const committed = await seq(second.ticketId);
      expect(committed.staff).toBeGreaterThan(committed.read);
    });
    const a = await seq(first.ticketId);
    const b = await seq(second.ticketId);
    expect(a.staff).toBeGreaterThan(a.read);
    expect(b.staff).toBeGreaterThan(b.read);
    expect(b.staff).toBeGreaterThan(a.staff);
  }, 30_000);

  it('preserves staff activity when a technician relabels the same core status', async () => {
    const { makeRequest, asTech, actor, partnerId, seq } = await setupWriters();
    const { ticketId } = await makeRequest();
    await asTech(() => changeTicketStatus(ticketId, { status: 'open' }, {}, actor));
    const before = await seq(ticketId);
    const [custom] = await getTestDb().execute<{ id: string }>(sql`INSERT INTO ticket_statuses
      (partner_id, name, core_status) VALUES (${partnerId}, 'Assigned to desktop', 'open') RETURNING id`);
    const updated = await asTech(() => changeTicketStatus(ticketId, { statusId: custom!.id }, {}, actor));
    expect(updated).toMatchObject({ status: 'open', statusId: custom!.id });
    expect(await seq(ticketId)).toEqual(before);
  });

  it.each([false, true])('advances merged activity only for public conversation messages (public %s)', async (isPublic) => {
    const { makeRequest, asTech, actor, seq } = await setupWriters();
    const src = await makeRequest();
    const dst = await makeRequest();
    await asTech(() => addTicketComment(src.ticketId, { isPublic, content: 'Source message' }, actor));
    await asTech(() => mergeTickets({ sourceTicketId: src.ticketId, intoTicketId: dst.ticketId }, actor));
    expect((await seq(dst.ticketId)).staff > 0n).toBe(isPublic);
  });

  it('preserves both comments when a merge would collide on reply nonces', async () => {
    const { makeRequest, asTech, actor } = await setupWriters();
    const src = await makeRequest();
    const dst = await makeRequest();
    const nonce = randomUUID();
    for (const { ticketId } of [src, dst]) {
      await getTestDb().execute(sql`INSERT INTO ticket_comments (ticket_id, author_type, content, is_public, client_nonce)
        VALUES (${ticketId}, 'assist', 'Reply', true, ${nonce})`);
    }
    await expect(asTech(() => mergeTickets({ sourceTicketId: src.ticketId, intoTicketId: dst.ticketId }, actor)))
      .rejects.toMatchObject({ status: 409, code: 'MERGE_ASSIST_REPLY_NONCE_CONFLICT' });
    expect(await getTestDb().execute(sql`SELECT ticket_id FROM ticket_comments WHERE client_nonce = ${nonce}`))
      .toEqual(expect.arrayContaining([{ ticket_id: src.ticketId }, { ticket_id: dst.ticketId }]));
  });
});

it('a ticket accepts each reply nonce once and any number of comments with no nonce', async () => {
  const { device, partner } = await requestFixture();
  const db = getTestDb();
  const [a, b] = await db.insert(tickets).values(['A', 'B'].map((name) => ({
    orgId: device.orgId, partnerId: partner.id, subject: 'Reply nonce',
    ticketNumber: name + randomUUID().slice(0, 8),
  }))).returning({ id: tickets.id });
  const insert = (ticketId: string, nonce: string | null) => db.execute(sql`
    INSERT INTO ticket_comments (ticket_id, content, client_nonce)
    VALUES (${ticketId}::uuid, 'A reply', ${nonce}::uuid)
    ON CONFLICT (ticket_id, client_nonce) WHERE client_nonce IS NOT NULL DO NOTHING
    RETURNING id
  `);
  const nonce = randomUUID();
  expect(await insert(a!.id, nonce)).toHaveLength(1);
  expect(await insert(a!.id, nonce)).toHaveLength(0);
  expect(await insert(b!.id, nonce)).toHaveLength(1);
  expect(await insert(a!.id, null)).toHaveLength(1);
  expect(await insert(a!.id, null)).toHaveLength(1);
});

async function activeRequest() {
  const f = await requestFixture();
  const created = await f.inHelper(() => createAssistRequest(f.device, f.principal, f.input));
  const id = created!.request.id;
  const [r] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, id));
  return { ...f, id, ticketId: r!.ticketId };
}

describe('Assist request summary replies', () => {
  it('counts a legacy email with no matched sender as a provider reply and shows it as staff', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const f = await activeRequest();
    const createdAt = new Date(Date.now() + 60_000);
    await getTestDb().insert(ticketComments).values({
      ticketId: f.ticketId, content: 'Unmatched email', authorType: 'email', createdAt,
    });
    const [summary] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(summary?.lastReplyAt).toBe(createdAt.toISOString());
    expect(await getAssistRequestThread(f.device, f.principal, f.id, undefined, f.inHelper)).toMatchObject({
      messages: [{ from: 'you', body: f.input.text }, { from: 'staff', body: 'Unmatched email' }],
    });
  });

  it('shows the latest provider reply and counts a later requester reply as activity', async () => {
    const f = await activeRequest();
    const providerAt = new Date(Date.now() + 60_000);
    const requesterAt = new Date(providerAt.getTime() + 60_000);
    await getTestDb().insert(ticketComments).values([
      { ticketId: f.ticketId, content: 'Investigating', authorType: 'user', authorName: 'Lee' },
      { ticketId: f.ticketId, content: 'Please retry', authorName: 'Pat', createdAt: providerAt },
      { ticketId: f.ticketId, content: 'Trying now', authorType: 'assist', authorName: 'Dana', createdAt: requesterAt },
    ]);
    const [summary] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(summary).toMatchObject({
      lastReplyBy: 'Pat', lastReplyAt: providerAt.toISOString(), lastActivityAt: requesterAt.toISOString(),
    });
  });

  it('returns null reply fields for a conversation with only requester messages', async () => {
    const f = await activeRequest();
    await getTestDb().insert(ticketComments).values({
      ticketId: f.ticketId, content: 'More details', authorType: 'assist', authorName: 'Dana',
    });
    const [summary] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(summary).toMatchObject({ lastReplyBy: null, lastReplyAt: null });
  });

  it('shows the visible provider comment in the request detail', async ({ onTestFinished }) => {
    const f = await activeRequest();
    const providerAt = new Date('2026-01-01T12:00:00.123Z');
    const later = new Date(providerAt.getTime() + 60_000);
    const comment = { ticketId: f.ticketId, authorType: 'user', authorName: 'Lee', createdAt: later };
    await getTestDb().insert(ticketComments).values([
      { ...comment, content: 'Please retry', authorName: 'Pat', createdAt: providerAt },
      { ...comment, content: 'Private note', isPublic: false },
      { ...comment, content: 'Removed reply', deletedAt: later },
      { ...comment, content: 'Pending', commentType: 'status_change' },
    ]);
    const { mintPrincipalToken } = await import('../../services/helperPrincipalTokens');
    await getTestDb().update(organizations).set({ settings: { helper: { enabled: true } } })
      .where(eq(organizations.id, f.device.orgId));
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { token } = await f.inHelper(() => mintPrincipalToken({
      ...f.device, ...f.principal, deviceId: f.device.id, winSessionId: null,
    }));
    const app = new Hono().route('/api/v1/helper', helperRoutes);
    const response = await app.request('/api/v1/helper/requests/' + f.id, { headers: { authorization: 'Bearer ' + token } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ request: { lastReplyBy: 'Pat', lastReplyAt: providerAt.toISOString() } });
  });
});

describe('Assist request thread and replies', () => {
  async function technicianRequest() {
    const f = await activeRequest();
    const user = await createUser({ partnerId: f.partner.id, name: 'Sam', withMembership: true });
    await getTestDb().update(assistRequests).set({ entryPoint: 'technician' }).where(eq(assistRequests.id, f.id));
    await getTestDb().update(tickets).set({ source: 'assist', description: f.input.text }).where(eq(tickets.id, f.ticketId));
    await getTestDb().insert(ticketComments).values({
      ticketId: f.ticketId, clientNonce: f.input.clientNonce, userId: user.id, authorName: user.name,
      content: f.input.text, channel: 'console', authorRole: 'technician', isPublic: true,
    });
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const view = (id = f.id) => getAssistRequestThread(f.device, f.principal, id, undefined, f.inHelper);
    return { ...f, user, view };
  }

  it('shows the technician opening once and keeps the starter outside the newest 500 comments', async () => {
    const f = await technicianRequest();
    const startedBy = { name: 'Sam' };
    expect(await f.view()).toMatchObject({ request: { startedBy }, truncated: false,
      messages: [{ from: 'staff', authorName: 'Sam', body: f.input.text }] });
    await getTestDb().execute(sql`INSERT INTO ticket_comments(ticket_id, content, created_at)
      SELECT ${f.ticketId}, 'Reply ' || i, now() + i * interval '1 second' FROM generate_series(1, 500) i`);
    const trimmed = await f.view();
    expect(trimmed).toMatchObject({ request: { startedBy }, truncated: true });
    expect(trimmed?.messages).toHaveLength(500);
    expect(trimmed?.messages[0]?.body).toBe('Reply 1');
    expect(trimmed?.messages.at(-1)?.body).toBe('Reply 500');
  });

  it('keeps the surviving technician starter across a merge and a closed-ticket continuation', async () => {
    const f = await technicianRequest();
    const src = await f.inHelper(() => createAssistRequest(f.device, f.principal, { ...f.input, clientNonce: randomUUID() }));
    const [row] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, src!.request.id));
    await withDbAccessContext({ ...f.ctx, userId: f.user.id }, () => mergeTickets({
      sourceTicketId: row!.ticketId, intoTicketId: f.ticketId,
    }, { kind: 'user', userId: f.user.id, name: f.user.name }));
    const startedBy = { name: 'Sam' };
    expect((await f.view(row!.id))?.request).toMatchObject({ id: f.id, startedBy });
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.ticketId));
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    expect(await replyToAssistRequest(f.device, f.principal, f.id,
      { body: 'Follow-up', clientNonce: randomUUID(), attachmentIds: [] }, f.inHelper)).toMatchObject({ status: 201 });
    const [head] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(head).toMatchObject({ startedBy });
    expect(await f.view(head!.id)).toMatchObject({ request: { startedBy },
      messages: [{ from: 'staff', body: f.input.text }, { from: 'you', body: 'Follow-up' }] });
  });

  it('derives requester email and participant replies after a form opening', async () => {
    const f = await activeRequest();
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const [owner, other] = await getTestDb().insert(contacts).values(['Dana', 'Lee'].map(name => ({
      orgId: f.device.orgId, name,
    }))).returning();
    await getTestDb().update(tickets).set({ requesterContactId: owner!.id }).where(eq(tickets.id, f.ticketId));
    await getTestDb().insert(ticketComments).values([
      { ticketId: f.ticketId, authorType: 'email', senderContactId: other!.id, authorName: 'Lee', content: 'Also affected' },
      { ticketId: f.ticketId, authorType: 'email', senderContactId: owner!.id, content: 'Trying now',
        createdAt: new Date(Date.now() + 60_000) },
    ]);
    expect(await getAssistRequestThread(f.device, f.principal, f.id, undefined, f.inHelper)).toMatchObject({
      request: { startedBy: null, lastReplyBy: 'Lee' },
      messages: [{ from: 'you', body: f.input.text }, { from: 'staff', authorName: 'Lee' },
        { from: 'you', body: 'Trying now' }],
    });
  });

  it('shows the opening description and public comments with their public attachment metadata', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const f = await activeRequest();
    const [c] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO ticket_comments (ticket_id, content, author_name) VALUES (${f.ticketId}, 'public', 'Pat') RETURNING id`);
    await getTestDb().execute(sql`INSERT INTO ticket_comments (ticket_id,content,comment_type,is_public,deleted_at) VALUES
      (${f.ticketId}, 'note', 'comment', false, NULL), (${f.ticketId}, 'removed', 'comment', true, now()),
      (${f.ticketId}, 'status', 'status_change', true, NULL)`);
    await getTestDb().execute(sql`INSERT INTO ticket_attachments
      (org_id,ticket_id,comment_id,storage_backend,data,content_type,byte_size,original_filename,sha256,attached_at)
      VALUES (${f.device.orgId},${f.ticketId},${c!.id},'db',decode('01','hex'),'image/png',1,'sample.png',repeat('1',64),now())`);
    const thread = await getAssistRequestThread(f.device, f.principal, f.id, undefined, f.inHelper);
    expect(thread?.messages).toEqual([
      expect.objectContaining({ from: 'you', body: f.input.text, attachments: [] }),
      expect.objectContaining({ from: 'staff', authorName:'Pat', body: 'public', attachments: [
        { id: expect.any(String), filename: 'sample.png', contentType: 'image/png', byteSize: 1 },
      ] }),
    ]);
    expect(thread?.live).toBeNull();
    const delta = await getAssistRequestThread(f.device, f.principal, f.id, thread!.cursor, f.inHelper);
    expect(delta?.messages).toEqual([]);
  });
  it('returns the missing result for a different owner on thread, reply and read', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const { replyToAssistRequest, readAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    const other = { ...f.principal, principalKey: 'win:other' };
    const reply = { body: 'text', attachmentIds: [], clientNonce: randomUUID() };
    for (const id of [f.id, randomUUID()]) {
      expect(await getAssistRequestThread(f.device, other, id, undefined, f.inHelper)).toBeNull();
      expect(await f.inHelper(() => replyToAssistRequest(f.device, other, id, reply))).toBeNull();
      expect(await f.inHelper(() => readAssistRequest(f.device, other, id, '3'))).toBeNull();
    }
  });
  it('#14083: a requester reply on an open ticket moves its updated time and nothing else', async () => {
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().execute(sql`UPDATE tickets SET updated_at = now() - interval '1 hour' WHERE id=${f.ticketId}`);
    const ticket = async () => ((await getTestDb().execute(sql`SELECT updated_at::text AS at, status, first_response_at
      FROM tickets WHERE id=${f.ticketId}`)) as unknown as Array<{ at: string; status: string; first_response_at: string | null }>)[0]!;
    const before = await ticket();
    const input = { body: 'Any update?', clientNonce: randomUUID(), attachmentIds: [] };
    expect(await f.inHelper(() => replyToAssistRequest(f.device, f.principal, f.id, input))).toMatchObject({ status: 201 });
    const after = await ticket();
    expect(after.at > before.at).toBe(true);
    expect({ status: after.status, first_response_at: after.first_response_at })
      .toEqual({ status: before.status, first_response_at: before.first_response_at });
  });
  it('commits one requester reply and its inbound signal, preserving first response and unread state on reopen', async () => {
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const events = await import('../../services/ticketEvents');
    const f = await activeRequest();
    await getTestDb().execute(sql`UPDATE tickets SET status = 'resolved', resolved_at=now() WHERE id=${f.ticketId}`);
    const sent: string[] = [];
    const spy = vi.spyOn(events, 'emitTicketEvent').mockImplementation(async event => {
      if (event.type !== 'ticket.commented') return;
      expect(event).toMatchObject({ orgId: f.device.orgId, ticketId: f.ticketId, actorUserId:null,
        payload:{isPublic:true,inbound:true} });
      const rows = await getTestDb().execute(sql`SELECT id FROM ticket_outbox WHERE ticket_id=${f.ticketId}
        AND event_type='ticket.commented' AND payload->>'commentId'=${event.payload.commentId}`);
      expect(rows).toHaveLength(1);
      sent.push(event.payload.commentId);
    });
    try {
      const input = { body: 'Still stuck', clientNonce: randomUUID(), attachmentIds: [] };
      const send = () => f.inHelper(() => replyToAssistRequest(f.device, f.principal, f.id, input));
      const [first, repeated] = await Promise.all([send(), send()]);
      expect(first?.body).toEqual(repeated?.body);
      const rows = await getTestDb().execute(sql`SELECT c.id,c.author_type,c.author_name,c.origin_principal_kind,t.first_response_at,t.status
        FROM ticket_comments c JOIN tickets t ON t.id=c.ticket_id WHERE c.ticket_id=${f.ticketId} AND c.client_nonce=${input.clientNonce}`);
      expect(rows).toEqual([{id:sent[0],author_type:'assist',author_name:'Dana',origin_principal_kind:'user',status:'open',first_response_at:null}]);
      expect(sent).toHaveLength(1);
      expect((await f.inHelper(() => listAssistRequests(f.device, f.principal)))[0]?.unread).toBe(false);
    } finally { spy.mockRestore(); }
  });
  it('folds a closed request and concurrent retries into one linked conversation', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().execute(sql`UPDATE tickets SET status='closed' WHERE id=${f.ticketId}`);
    const input = { body: 'It happened again', clientNonce: randomUUID(), attachmentIds: [] };
    const send = () => f.inHelper(() => replyToAssistRequest(f.device, f.principal, f.id, input));
    const [a,b] = await Promise.all([send(), send()]);
    expect(a?.body).toEqual(b?.body);
    const list = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(list).toHaveLength(1);
    expect(a?.body).toEqual({request:list[0]});
    const thread = await getAssistRequestThread(f.device, f.principal, list[0]!.id, undefined, f.inHelper);
    expect(thread?.messages.map(m => m.body)).toEqual([f.input.text, input.body]);
  });
  it('moves read only through displayed activity and preserves a newer cursor', async () => {
    const { readAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().update(assistRequests).set({staffActivitySeq: 12n}).where(eq(assistRequests.id,f.id));
    for (const [through, expected] of [['9','9'], ['5','9'], ['100','12']] as const) {
      await f.inHelper(() => readAssistRequest(f.device, f.principal, f.id, through));
      const [row] = await getTestDb().execute(sql`SELECT read_seq::text AS seq FROM assist_requests WHERE id=${f.id}`);
      expect(row?.seq).toBe(expected);
    }
  });
});

it('replays a moved requester comment only for its original request after a merge', async () => {
  const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
  const f = await activeRequest();
  const user = await createUser({ partnerId: f.partner.id, withMembership: true });
  const input = { body: 'Still stuck', attachmentIds: [], clientNonce: randomUUID() };
  const send = () => f.inHelper(() => replyToAssistRequest(f.device, f.principal, f.id, input));
  const original = await send();
  const dst = await f.inHelper(() => createAssistRequest(f.device, f.principal, { ...f.input, clientNonce: randomUUID() }));
  const [r] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, dst!.request.id));
  await withDbAccessContext({ ...f.ctx, userId: user.id }, () => mergeTickets({
    sourceTicketId: f.ticketId, intoTicketId: r!.ticketId,
  }, { kind: 'user', userId: user.id, name: user.name }));
  expect(await send()).toMatchObject({ status: 200, body: original!.body });
  expect(await f.inHelper(() => replyToAssistRequest(f.device, { ...f.principal, principalKey: 'win:other' },
    f.id, input))).toBeNull();
});

it('refuses an already-used continuation nonce before allocating a ticket or auditing a create', async () => {
  const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
  const f = await activeRequest();
  await getTestDb().execute(sql`UPDATE tickets SET status='closed' WHERE id=${f.ticketId}`);
  const reply = await replyToAssistRequest(f.device, f.principal, f.id, {
    body: 'Follow-up', attachmentIds: [], clientNonce: f.input.clientNonce,
  }, f.inHelper);
  expect(reply).toMatchObject({ status: 409, body: { code: 'nonce_conflict' } });
  const logs = await getTestDb().select({ id: auditLogs.id }).from(auditLogs)
    .where(and(eq(auditLogs.orgId, f.device.orgId), eq(auditLogs.action, 'ticket.create')));
  expect(logs).toHaveLength(1);
});

describe('Assist request redirects and write bindings', () => {
  async function anotherRequest(f: Awaited<ReturnType<typeof activeRequest>>) {
    const created = await createAssistRequest(f.device, f.principal, { ...f.input, clientNonce: randomUUID() }, f.inHelper);
    const [row] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, created!.request.id));
    return row!;
  }

  it('redirects the second of two distinct concurrent closed-ticket replies to the owned head', async () => {
    const { readAssistRequest, replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.ticketId));
    const drafts = ['First window', 'Second window'].map(body => ({ body, attachmentIds: [], clientNonce: randomUUID() }));
    const send = (id: string, draft: typeof drafts[number]) => replyToAssistRequest(f.device, f.principal, id, draft, f.inHelper);
    const responses = await Promise.all(drafts.map(draft => send(f.id, draft)));
    const [head] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    expect(responses).toEqual(expect.arrayContaining([
      { status: 201, body: { request: head } }, { status: 409, body: { code: 'request_moved', request: head } },
    ]));
    expect(await getTestDb().select({ id: tickets.id }).from(tickets).where(eq(tickets.orgId, f.device.orgId))).toHaveLength(2);
    const pending = drafts[responses.findIndex(r => r?.status === 409)]!;
    expect(await send(f.id, pending)).toEqual({ status: 409, body: { code: 'request_moved', request: head } });
    await getTestDb().update(assistRequests).set({ staffActivitySeq: 17n }).where(eq(assistRequests.id, head!.id));
    expect(await readAssistRequest(f.device, f.principal, f.id, '17', f.inHelper))
      .toMatchObject({ code: 'request_moved', request: { id: head!.id, unread: true } });
    expect(await getTestDb().select({ read: assistRequests.readSeq }).from(assistRequests).where(eq(assistRequests.id, head!.id)))
      .toEqual([{ read: 0n }]);
    const delivered = await send(head!.id, pending);
    expect(delivered?.status).toBe(201);
    expect(await send(head!.id, pending)).toEqual({ status: 200, body: delivered!.body });
    expect(await getTestDb().execute(sql`SELECT content FROM ticket_comments WHERE client_nonce=${pending.clientNonce}`))
      .toEqual([{ content: pending.body }]);
  });

  it('redirects a fresh reply on a merged source to the current head across a later continuation', async () => {
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    const dst = await anotherRequest(f);
    const user = await createUser({ partnerId: f.partner.id, withMembership: true });
    await withDbAccessContext({ ...f.ctx, userId: user.id }, () => mergeTickets({
      sourceTicketId: f.ticketId, intoTicketId: dst.ticketId,
    }, { kind: 'user', userId: user.id, name: user.name }));
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, dst.ticketId));
    const send = (id: string, nonce: string = randomUUID()) => replyToAssistRequest(f.device, f.principal, id,
      { body: 'Follow-up', clientNonce: nonce, attachmentIds: [] }, f.inHelper);
    expect(await send(dst.id)).toMatchObject({ status: 201 });
    const [head] = await f.inHelper(() => listAssistRequests(f.device, f.principal));
    for (const nonce of [randomUUID(), dst.clientNonce]) {
      expect(await send(f.id, nonce)).toEqual({ status: 409, body: { code: 'request_moved', request: head } });
    }
  });

  it.each(['device', 'agent', 'epoch', 'org', 'owner'] as const)(
    'requires the stored %s for thread, reply and read', async changed => {
      const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
      const { readAssistRequest, replyToAssistRequest } = await import('../../services/assistRequests/reply');
      const f = await activeRequest();
      const other = await requestFixture();
      await getTestDb().transaction(async tx => {
        // Keep the ticket and device unchanged to isolate the request's own org check.
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(assistRequests).set({
          ...(changed === 'device' && { originDeviceId: other.device.id }),
          ...(changed === 'agent' && { originAgentId: other.device.agentId }),
          ...(changed === 'epoch' && { originOwnershipEpoch: f.device.ownershipEpoch + 1 }),
          ...(changed === 'org' && { orgId: other.device.orgId }),
          ...(changed === 'owner' && { ownerKey: 'win:S-1-5-21-109' }),
        }).where(eq(assistRequests.id, f.id));
      });
      // System visibility isolates the service's ownership predicate from the database RLS policy.
      expect.soft(await getAssistRequestThread(f.device, f.principal, f.id, undefined, withSystemDbAccessContext)).toBeNull();
      expect.soft(await replyToAssistRequest(f.device, f.principal, f.id, {
        body: 'Follow-up', clientNonce: randomUUID(), attachmentIds: [],
      }, withSystemDbAccessContext)).toBeNull();
      expect.soft(await readAssistRequest(f.device, f.principal, f.id, '3', withSystemDbAccessContext)).toBeNull();
    },
  );

  it('requires an owned path through every intermediate fold', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const { readAssistRequest, replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    const middle = await anotherRequest(f);
    const head = await anotherRequest(f);
    await getTestDb().update(assistRequests).set({ foldedIntoRequestId: middle.id }).where(eq(assistRequests.id, f.id));
    await getTestDb().update(assistRequests).set({ ownerKey: 'win:S-1-5-21-109', foldedIntoRequestId: head.id })
      .where(eq(assistRequests.id, middle.id));
    expect(await getAssistRequestThread(f.device, f.principal, f.id, undefined, f.inHelper)).toBeNull();
    expect(await readAssistRequest(f.device, f.principal, f.id, '1', f.inHelper)).toBeNull();
    expect(await replyToAssistRequest(f.device, f.principal, f.id, {
      body: 'Follow-up', clientNonce: randomUUID(), attachmentIds: [],
    }, f.inHelper)).toBeNull();
    const visible = await getAssistRequestThread(f.device, f.principal, head.id, undefined, f.inHelper);
    expect(visible?.messages.map(m => m.id)).toEqual([head.id]);
  });

  it.each(['reply', 'read'] as const)('rechecks the current install before the %s write', async method => {
    const { readAssistRequest, replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().update(assistRequests).set({ staffActivitySeq: 9n }).where(eq(assistRequests.id, f.id));
    const afterPreflight = async <T>(read: () => Promise<T>) => {
      const result = await f.inHelper(read);
      // Isolate the epoch check from agent-id and org changes.
      await getTestDb().transaction(async tx => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(devices).set({ ownershipEpoch: f.device.ownershipEpoch + 1 }).where(eq(devices.id, f.device.id));
      });
      return result;
    };
    const result = method === 'reply'
      ? await replyToAssistRequest(f.device, f.principal, f.id, { body: 'Stale', clientNonce: randomUUID(), attachmentIds: [] }, afterPreflight)
      : await readAssistRequest(f.device, f.principal, f.id, '9', afterPreflight);
    expect(result).toBeNull();
    expect(await getTestDb().execute(sql`SELECT read_seq::text AS read FROM assist_requests WHERE id=${f.id}`)).toEqual([{ read: '0' }]);
    expect(await getTestDb().execute(sql`SELECT id FROM ticket_comments WHERE ticket_id=${f.ticketId} AND author_type='assist'`)).toEqual([]);
  });

  it.each(['ticket', 'device'])('advances the read cursor while a technician holds the %s row lock', async resource => {
    const { readAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().update(assistRequests).set({ staffActivitySeq: 11n }).where(eq(assistRequests.id, f.id));
    let result: Awaited<ReturnType<typeof readAssistRequest>> | undefined;
    let operation: Promise<void> | undefined;
    const outcome = await getTestDb().transaction(async tx => {
      const [holder] = await tx.execute<{ pid: number }>(resource === 'ticket'
        ? sql`SELECT pg_backend_pid() AS pid FROM tickets WHERE id=${f.ticketId} FOR UPDATE`
        : sql`SELECT pg_backend_pid() AS pid FROM devices WHERE id=${f.device.id} FOR UPDATE`);
      operation = readAssistRequest(f.device, f.principal, f.id, '11', f.inHelper).then(value => { result = value; });
      let state = 'waiting';
      await vi.waitFor(async () => {
        const blocked = await getTestDb().execute(sql`SELECT 1 FROM pg_stat_activity
          WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`);
        state = blocked.length ? 'blocked on holder' : result !== undefined ? 'finished' : 'waiting';
        expect(state).not.toBe('waiting');
      }, { timeout: 8000, interval: 30 });
      return state;
    });
    await operation;
    expect(outcome).toBe('finished');
    expect(result).toEqual({ readSeq: '11' });
  });
});

describe('Assist conversation history', () => {
  it('keeps the description and newest messages within a 500-message thread', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const f = await activeRequest();
    const view = (since?: string) => getAssistRequestThread(f.device, f.principal, f.id, since, f.inHelper);
    await getTestDb().execute(sql`INSERT INTO ticket_comments(ticket_id, content, created_at)
      SELECT ${f.ticketId}, 'Reply ' || i, now() + i * interval '1 second' FROM generate_series(1, 499) i`);
    const full = await view();
    expect(full?.messages).toHaveLength(500);
    expect(full?.truncated).toBe(false);
    await getTestDb().execute(sql`INSERT INTO ticket_comments(ticket_id, content, created_at)
      VALUES (${f.ticketId}, 'Newest', now() + interval '1 day')`);
    const trimmed = await view(full!.cursor);
    expect(trimmed?.truncated).toBe(true);
    expect(trimmed?.messages).toHaveLength(500);
    expect(trimmed?.messages[0]?.body).toBe(f.input.text);
    expect(trimmed?.messages[1]?.body).toBe('Reply 2');
    expect(trimmed?.messages.at(-1)?.body).toBe('Newest');
    expect(await view(trimmed!.cursor)).toMatchObject({ truncated: true, messages: [] });
  });

  it('opens the owned family at its head from the original request', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    await getTestDb().execute(sql`UPDATE tickets SET status='closed' WHERE id=${f.ticketId}`);
    const next = await replyToAssistRequest(f.device, f.principal, f.id, {
      body: 'Second opening', clientNonce: randomUUID(), attachmentIds: [],
    }, f.inHelper);
    const foreign = await createAssistRequest(f.device, { ...f.principal, principalKey: 'win:another' },
      { ...f.input, text: 'Another conversation', clientNonce: randomUUID() }, f.inHelper);
    await getTestDb().update(assistRequests).set({ foldedIntoRequestId: f.id }).where(eq(assistRequests.id, foreign!.request.id));
    const head = next && 'request' in next.body ? next.body.request.id : undefined;
    const view = await getAssistRequestThread(f.device, f.principal, f.id, undefined, f.inHelper);
    expect(view?.request.id).toBe(head);
    expect(view?.messages.map(message => message.body)).toEqual([f.input.text, 'Second opening']);
  });

  it('checks service management before numbering or publishing a closed-ticket continuation', async () => {
    const f = await activeRequest();
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.ticketId));
    const afterPreflight = async <T>(read: () => Promise<T>) => {
      const value = await f.inHelper(read);
      await getTestDb().update(partners).set({ serviceManagementMode: 'off' }).where(eq(partners.id, f.partner.id));
      return value;
    };
    const snapshot = () => getTestDb().execute(sql`SELECT
      (SELECT counter FROM partner_ticket_sequences WHERE partner_id=${f.partner.id}) AS counter,
      (SELECT count(*)::int FROM tickets WHERE org_id=${f.device.orgId}) AS tickets,
      (SELECT count(*)::int FROM ticket_outbox WHERE org_id=${f.device.orgId}) AS events,
      (SELECT count(*)::int FROM audit_logs WHERE org_id=${f.device.orgId} AND action='ticket.create') AS audits`);
    const before = await snapshot();
    expect(await replyToAssistRequest(f.device, f.principal, f.id, {
      body: 'New details', clientNonce: randomUUID(), attachmentIds: [],
    }, afterPreflight)).toEqual({ status: 409, body: { code: 'service_management_off' } });
    expect(await snapshot()).toEqual(before);
  });

  it('publishes a continuation audit and creation event only for a committed ticket', async () => {
    const f = await activeRequest();
    await getTestDb().execute(sql`UPDATE tickets SET status='closed' WHERE id=${f.ticketId}`);
    const ticketService = await import('../../services/ticketService');
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const events = await import('../../services/ticketEvents');
    const create = ticketService.createTicket;
    const publish = vi.spyOn(events, 'emitTicketEvent');
    let attemptedId: string | undefined;
    const failAfterInsert = vi.spyOn(ticketService, 'createTicket').mockImplementationOnce(async (...args) => {
      const ticket = await create(...args);
      attemptedId = ticket.id;
      throw new Error('Continuation transaction cancelled');
    });
    try {
      await expect(replyToAssistRequest(f.device, f.principal, f.id, {
        body: 'Follow-up', clientNonce: randomUUID(), attachmentIds: [],
      }, f.inHelper)).rejects.toThrow('Continuation transaction cancelled');
      expect(attemptedId).toBeDefined();
      const snapshot = await getTestDb().execute(sql`SELECT
        (SELECT count(*)::int FROM tickets WHERE id=${attemptedId}) AS tickets,
        (SELECT count(*)::int FROM ticket_outbox WHERE ticket_id=${attemptedId}) AS events,
        (SELECT count(*)::int FROM audit_logs WHERE resource_id=${attemptedId} AND action='ticket.create') AS audits`);
      expect(snapshot).toEqual([{ tickets: 0, events: 0, audits: 0 }]);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      failAfterInsert.mockRestore();
      publish.mockRestore();
    }
  });
});

it('applies each request ownership column and the ticket org to folded thread messages', async () => {
  const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
  const f = await activeRequest();
  const other = await requestFixture();
  const positive: string[] = [f.id];
  for (const field of ['own', 'device', 'agent', 'epoch', 'org', 'owner', 'ticketOrg'] as const) {
    const created = await createAssistRequest(f.device, f.principal, { ...f.input, text: field, clientNonce: randomUUID() }, f.inHelper);
    const id = created!.request.id;
    if (field === 'own') positive.push(id);
    // Treat the request org and ticket org as independent test inputs. This isolates the
    // message query's ticket-org predicate from the production composite FK and its RLS floor.
    await getTestDb().transaction(async tx => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      const [child] = await tx.update(assistRequests).set({
        foldedIntoRequestId: f.id,
        ...(field === 'device' && { originDeviceId: other.device.id }),
        ...(field === 'agent' && { originAgentId: other.device.agentId }),
        ...(field === 'epoch' && { originOwnershipEpoch: f.device.ownershipEpoch + 1 }),
        ...(field === 'org' && { orgId: other.device.orgId }),
        ...(field === 'owner' && { ownerKey: 'win:S-1-5-21-109' }),
      }).where(eq(assistRequests.id, id)).returning({ ticketId: assistRequests.ticketId });
      if (field === 'ticketOrg') {
        await tx.update(tickets).set({ orgId: other.device.orgId }).where(eq(tickets.id, child!.ticketId));
      }
    });
  }
  const thread = await getAssistRequestThread(f.device, f.principal, f.id, undefined, withSystemDbAccessContext);
  expect(thread?.messages.map(m => m.id).sort()).toEqual(positive.sort());
});

it('only acknowledges activity on a visible ticket', async () => {
  const { readAssistRequest } = await import('../../services/assistRequests/reply');
  const f = await activeRequest();
  await getTestDb().update(assistRequests).set({ staffActivitySeq: 19n }).where(eq(assistRequests.id, f.id));
  await getTestDb().update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.id, f.ticketId));
  expect(await readAssistRequest(f.device, f.principal, f.id, '19', f.inHelper)).toBeNull();
  expect(await getTestDb().select({ read: assistRequests.readSeq }).from(assistRequests).where(eq(assistRequests.id, f.id)))
    .toEqual([{ read: 0n }]);
});

describe('staff activity on a continued ticket', () => {
  async function continuedRequest() {
    const f = await activeRequest();
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.ticketId));
    const { replyToAssistRequest } = await import('../../services/assistRequests/reply');
    const result = await replyToAssistRequest(f.device, f.principal, f.id, {
      body: 'Continuing the conversation', attachmentIds: [], clientNonce: randomUUID(),
    }, f.inHelper);
    if (result?.status !== 201 || !('request' in result.body)) throw new Error('Expected a continuation');
    const [continuation] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, result.body.request.id));
    const user = await createUser({ partnerId: f.partner.id, withMembership: true });
    const staff = { kind: 'user' as const, userId: user.id, name: user.name };
    return { ...f, continuation: continuation!, staff };
  }

  it('shows public history from the old ticket while preserving the folded sequence and head read state', async () => {
    const f = await continuedRequest();
    const foldedSeq = async () => {
      const [row] = await getTestDb().select({ seq: assistRequests.staffActivitySeq })
        .from(assistRequests).where(eq(assistRequests.id, f.id));
      return row!.seq;
    };
    const before = await foldedSeq();
    const content = 'Historical technician reply';
    await withDbAccessContext({ ...f.ctx, userId: f.staff.userId }, () =>
      addTicketComment(f.ticketId, { isPublic: true, content }, f.staff));
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const head = await getAssistRequestThread(f.device, f.principal, f.continuation.id, undefined, f.inHelper);
    expect(head?.messages).toContainEqual(expect.objectContaining({ from: 'staff', body: content }));
    expect(head?.request).toMatchObject({ id: f.continuation.id, unread: false });
    expect(await foldedSeq()).toBe(before);
  });

  it.each(['staff writes both first', 'staff first at repoint', 'merge first at repoint'] as const)('commits the staff comments and chain merge in one attempt (%s)', async order => {
    const f = await continuedRequest();
    const created = await createAssistRequest(f.device, f.principal, { ...f.input, clientNonce: randomUUID() }, f.inHelper);
    const [survivor] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, created!.request.id));
    const user = await createUser({ partnerId: f.partner.id, withMembership: true });
    const merger = { kind: 'user' as const, userId: user.id, name: user.name };
    const transact = <T>(userId: string, work: () => Promise<T>) => runOutsideDbContext(() =>
      withDbAccessContext({ ...f.ctx, userId }, async () => {
        await db.execute(sql`SET LOCAL lock_timeout = '5s'`);
        return work();
      }));
    const merge = () => mergeTickets({ sourceTicketId: f.continuation.ticketId, intoTicketId: survivor!.ticketId }, merger);
    const post = (id: string, content: string) => addTicketComment(id, { isPublic: true, content }, f.staff);
    const oldText = 'Update to the old ticket';
    const newText = 'Update to the continuation';
    // A committed merge gives the technician the live ticket ID for the second comment.
    async function postToContinuation() {
      try {
        await withDbTransaction(() => post(f.continuation.ticketId, newText));
      } catch (error) {
        if (!(error instanceof TicketMergedError)) throw error;
        expect(error.mergedIntoTicketId).toBe(survivor!.ticketId);
        await post(error.mergedIntoTicketId, newText);
      }
    }
    const warn = vi.spyOn(console, 'warn');
    let concurrent: Promise<unknown> | undefined;
    try {
      if (order === 'staff writes both first') {
        await transact(f.staff.userId, async () => {
          await post(f.ticketId, oldText);
          await post(f.continuation.ticketId, newText);
          concurrent = transact(merger.userId, merge);
          await Promise.race([waitForTicketWaiter(), concurrent]);
        });
      } else if (order === 'staff first at repoint') {
        await transact(f.staff.userId, async () => {
          await post(f.ticketId, oldText);
          await transact(merger.userId, merge);
          await postToContinuation();
        });
      } else {
        await transact(merger.userId, async () => {
          await merge();
          let oldPosted!: () => void;
          const posted = new Promise<void>(resolve => { oldPosted = resolve; });
          concurrent = transact(f.staff.userId, async () => {
            await post(f.ticketId, oldText);
            oldPosted();
            await postToContinuation();
          });
          // Finish the merge once the old comment is written and its writer reaches the continuation.
          await Promise.race([posted, concurrent]);
          await Promise.race([waitForTicketWaiter(), concurrent]);
        });
      }
      await concurrent;
      expect(warn.mock.calls.filter(([message]) => String(message).includes('[ticketMerge] retrying'))).toEqual([]);
      const rows = await getTestDb().execute(sql`SELECT ticket_id, content FROM ticket_comments
        WHERE ticket_id IN (${f.ticketId}, ${survivor!.ticketId}) AND content IN (${oldText}, ${newText}) AND is_public`);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        { ticket_id: f.ticketId, content: oldText }, { ticket_id: survivor!.ticketId, content: newText },
      ]));
      expect(await getTestDb().select({ head: assistRequests.foldedIntoRequestId }).from(assistRequests)
        .where(eq(assistRequests.id, f.id))).toEqual([{ head: survivor!.id }]);
    } finally {
      warn.mockRestore();
      await concurrent;
    }
  }, 30_000);

  async function waitForTicketWaiter() {
    const [holder] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    await vi.waitFor(async () => {
      const waiters = await getTestDb().execute(sql`SELECT 1 FROM pg_stat_activity
        WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`);
      expect(waiters.length).toBeGreaterThan(0);
    }, { timeout: 3500, interval: 25 });
  }
});
