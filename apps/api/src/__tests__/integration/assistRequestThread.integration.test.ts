import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { aiSessions, assistRequests, auditLogs, devices, partners, tickets } from '../../db/schema';
import { createAssistRequest } from '../../services/assistRequests/create';
import { listAssistRequests } from '../../services/assistRequests/list';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { addTicketComment, changeTicketStatus } from '../../services/ticketService';
import { insertEmailAuthoredComment } from '../../services/inboundEmail/emailComments';
import { mergeTickets } from '../../services/ticketMerge';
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
    await withSystemDbAccessContext(() => insertEmailAuthoredComment({ ticketId, authorName: 'Email sender', content: 'Update' }));
    const email = await seq(ticketId);
    expect(email.staff).toBeGreaterThan(comment.staff);
    await asTech(() => changeTicketStatus(ticketId, { status: 'open' }, {}, actor));
    expect((await seq(ticketId)).staff).toBeGreaterThan(email.staff);
  });

  it('orders concurrent technician replies for one owner by commit across two requests', async () => {
    const { makeRequest, asTech, actor, seq, ctx, partnerId } = await setupWriters();
    const other = await createUser({ partnerId, withMembership: true });
    const first = await makeRequest();
    const second = await makeRequest();
    let secondWriter: Promise<unknown> | undefined;
    try {
      await asTech(async () => {
        await addTicketComment(first.ticketId, { isPublic: true, content: 'First' }, actor);
        const [backend] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        secondWriter = runOutsideDbContext(() => withDbAccessContext({ ...ctx, userId: other.id }, () =>
          addTicketComment(second.ticketId, { isPublic: true, content: 'Second' },
            { kind: 'user', userId: other.id, name: other.name })));
        // The outer writer owns its transaction until Postgres reports a blocked advisory lock.
        await vi.waitFor(async () => {
          const waiting = await getTestDb().execute(sql`
            SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND ${backend!.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(waiting.length).toBeGreaterThan(0);
        }, { timeout: 8000, interval: 30 });
      });
    } finally {
      await secondWriter;
    }
    const a = await seq(first.ticketId);
    const b = await seq(second.ticketId);
    expect(a.staff).toBeGreaterThan(a.read);
    expect(b.staff).toBeGreaterThan(b.read);
    expect(b.staff).toBeGreaterThan(a.staff);
  }, 30_000);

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

describe('Assist request thread and replies', () => {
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
    const thread = await f.inHelper(() => getAssistRequestThread(f.device, f.principal, f.id));
    expect(thread?.messages).toEqual([
      expect.objectContaining({ from: 'you', body: f.input.text, attachments: [] }),
      expect.objectContaining({ from: 'staff', authorName:'Pat', body: 'public', attachments: [
        { id: expect.any(String), filename: 'sample.png', contentType: 'image/png', byteSize: 1 },
      ] }),
    ]);
    expect(thread?.live).toBeNull();
    const delta = await f.inHelper(() => getAssistRequestThread(f.device, f.principal, f.id, thread!.cursor));
    expect(delta?.messages).toEqual([]);
  });
  it('returns the missing result for a different owner on thread, reply and read', async () => {
    const { getAssistRequestThread } = await import('../../services/assistRequests/thread');
    const { replyToAssistRequest, readAssistRequest } = await import('../../services/assistRequests/reply');
    const f = await activeRequest();
    const other = { ...f.principal, principalKey: 'win:other' };
    const reply = { body: 'text', attachmentIds: [], clientNonce: randomUUID() };
    for (const id of [f.id, randomUUID()]) {
      expect(await f.inHelper(() => getAssistRequestThread(f.device, other, id))).toBeNull();
      expect(await f.inHelper(() => replyToAssistRequest(f.device, other, id, reply))).toBeNull();
      expect(await f.inHelper(() => readAssistRequest(f.device, other, id, '3'))).toBeNull();
    }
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
    const thread = await f.inHelper(() => getAssistRequestThread(f.device, f.principal, list[0]!.id));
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
