import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { db, runOutsideDbContext, withDbAccessContext } from '../../db';
import { assistRequests, devices, tickets } from '../../db/schema';
import { readAssistRequest, replyToAssistRequest } from '../../services/assistRequests/reply';
import { mergeTickets } from '../../services/ticketMerge';
import { addTicketComment } from '../../services/ticketService';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const principal = { principalKind: 'windows_sid' as const, principalKey: 'win:S-1-5-21-101', displayUsername: 'Dana' };
const empty = { count: 0, open: 0, unread: [] };
const digest = (state: string) => createHash('md5').update(state).digest('hex');

async function fixture() {
  const { deviceAssistRevisions } = await import('../../services/assistRequests/revisions');
  const { getAssistRequestsUnread } = await import('../../services/assistRequests/unread');
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const enrolled = await createDevice({ orgId: org.id, siteId: site.id });
  const [device] = await getTestDb().select({
    id: devices.id, agentId: devices.agentId, ownershipEpoch: devices.ownershipEpoch, orgId: devices.orgId,
  }).from(devices).where(eq(devices.id, enrolled.id));
  if (!device) throw new Error('Missing enrolled device');
  const ctx = { scope: 'organization' as const, orgId: org.id, accessibleOrgIds: [org.id],
    accessiblePartnerIds: [], currentPartnerId: partner.id, userId: null };
  const inHelper = <T>(fn: () => Promise<T>) => withDbAccessContext(ctx, fn);
  const revisions = (scope = device) => inHelper(() => deviceAssistRevisions(scope));
  const unread = (owner = principal, scope = device) => inHelper(() => getAssistRequestsUnread(scope, owner));

  async function seed(owners: string[], activitySeq: (index: number) => bigint = () => 0n) {
    const ticketRows = owners.map(() => ({
      id: randomUUID(), orgId: org.id, partnerId: partner.id, deviceId: enrolled.id, source: 'assist' as const,
      deviceLinkSource: 'assist' as const, subject: 'Printer is offline', ticketNumber: randomUUID(),
    }));
    await getTestDb().insert(tickets).values(ticketRows);
    const rows = owners.map((ownerKey, index) => ({
      id: randomUUID(), ticketId: ticketRows[index]!.id, orgId: org.id, originDeviceId: enrolled.id,
      originAgentId: device!.agentId, originOwnershipEpoch: device!.ownershipEpoch, ownerKey,
      ownerKind: principal.principalKind, entryPoint: 'form' as const, clientNonce: randomUUID(), staffActivitySeq: activitySeq(index),
    }));
    await getTestDb().insert(assistRequests).values(rows);
    return rows;
  }

  async function technician() {
    const user = await createUser({ partnerId: partner.id, withMembership: true });
    return { actor: { kind: 'user' as const, userId: user.id, name: user.name },
      run: <T>(work: () => Promise<T>) => withDbAccessContext({ ...ctx, userId: user.id }, work) };
  }

  async function snapshot() {
    const rows = await revisions();
    expect(rows).toHaveLength(1);
    const summary = await unread();
    expect(summary.revision).toMatch(/^[a-f0-9]{32}$/);
    expect(rows).toEqual([{ ownerKey: principal.principalKey, revision: summary.revision }]);
    return summary;
  }

  return { device, partnerId: partner.id, inHelper, seed, revisions, unread, snapshot, technician };
}

describe('Assist request revisions', () => {
  it('commits the heartbeat device update when its revision lookup fails', async ({ onTestFinished }) => {
    const f = await fixture();
    const [agent] = await getTestDb().update(devices).set({
      assistIdentityEnforcedAt: new Date(), agentVersion: '2.0.0', lastSeenAt: null,
    }).where(eq(devices.id, f.device.id)).returning({
      deviceId: devices.id, agentId: devices.agentId, orgId: devices.orgId,
      siteId: devices.siteId, installIncarnation: devices.installIncarnation,
    });
    if (!agent) throw new Error('Missing enrolled device');
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
    const revisions = await import('../../services/assistRequests/revisions');
    const lookup = vi.spyOn(revisions, 'deviceAssistRevisions').mockImplementationOnce(async () => {
      await db.execute(sql`SELECT 1 / 0`);
      return [];
    });
    onTestFinished(() => {
      lookup.mockRestore();
      vi.unstubAllEnvs();
    });

    const { heartbeatRoutes } = await import('../../routes/agents/heartbeat');
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', { ...agent, role: 'agent', partnerId: f.partnerId });
      await next();
    });
    app.route('/agents', heartbeatRoutes);
    const version = '2.0.1';
    const response = await app.request(`/agents/${agent.agentId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ok', agentVersion: version, metricsAvailable: false,
        securityCapabilities: { assistPrincipalProtocolVersion: 1, assistRevisionsProtocolVersion: 1 } }),
    });

    expect(lookup).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('assistRevisions');
    const [committed] = await getTestDb().select({ agentVersion: devices.agentVersion, lastSeenAt: devices.lastSeenAt })
      .from(devices).where(eq(devices.id, f.device.id));
    expect(committed).toEqual({ agentVersion: version, lastSeenAt: expect.any(Date) });
  });

  it('unread returns the unread request IDs and sequences, and the count of requests that are still open', async () => {
    const f = await fixture();
    const other = { ...principal, principalKey: 'win:S-1-5-21-202' };
    expect(await f.unread()).toEqual(empty);
    const [waiting, resolved, open] = await f.seed(Array<string>(3).fill(principal.principalKey));
    const seq = 9007199254740993n;
    await getTestDb().update(assistRequests).set({ staffActivitySeq: seq }).where(eq(assistRequests.id, waiting!.id));
    await getTestDb().update(tickets).set({ status: 'pending' }).where(eq(tickets.id, waiting!.ticketId));
    await getTestDb().update(tickets).set({ status: 'resolved' }).where(eq(tickets.id, resolved!.ticketId));
    await getTestDb().update(assistRequests).set({ staffActivitySeq: seq + 1n }).where(eq(assistRequests.id, resolved!.id));
    await getTestDb().update(tickets).set({ status: 'on_hold' }).where(eq(tickets.id, open!.ticketId));

    const revision = digest(`0:0,${seq}:0,${seq + 1n}:0`);
    const summary = await f.snapshot();
    expect(summary).toEqual({ count: 2, open: 2, revision, unread: expect.arrayContaining([
      { id: waiting!.id, activitySeq: String(seq) }, { id: resolved!.id, activitySeq: String(seq + 1n) },
    ]) });
    expect(summary.unread).toHaveLength(2);
    expect(await f.unread(other)).toEqual(empty);
    await readAssistRequest(f.device, principal, waiting!.id, String(seq), f.inHelper);
    expect(await f.snapshot()).toEqual({ count: 1, open: 2, revision,
      unread: [{ id: resolved!.id, activitySeq: String(seq + 1n) }] });
    await getTestDb().update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.id, resolved!.ticketId));
    await getTestDb().update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.id, open!.ticketId));
    expect(await f.snapshot()).toEqual({ count: 0, open: 1, revision, unread: [] });
  });

  it('check-ins between and after reverse-order commits each observe a new revision', async () => {
    const f = await fixture();
    const [first, second] = await f.seed([principal.principalKey, principal.principalKey]);
    const a = await f.technician();
    const b = await f.technician();
    const initial = await f.snapshot();
    expect(initial.revision).toBe(digest('0:0,0:0'));
    const between = await a.run(async () => {
      await addTicketComment(first!.ticketId, { isPublic: true, content: 'Allocated first' }, a.actor);
      return runOutsideDbContext(async () => {
        await b.run(() => addTicketComment(second!.ticketId, { isPublic: true, content: 'Committed first' }, b.actor));
        const committed = await f.snapshot();
        expect(committed.unread).toEqual([{ id: second!.id, activitySeq: expect.any(String) }]);
        expect(committed.revision).toBe(digest(`0:0,${committed.unread[0]!.activitySeq}:0`));
        expect(committed.revision).not.toBe(initial.revision);
        return committed;
      });
    });
    const after = await f.snapshot();
    expect(after.count).toBe(2);
    const smaller = after.unread.find(row => row.id === first!.id)!.activitySeq;
    const larger = between.unread[0]!.activitySeq;
    expect(BigInt(smaller)).toBeLessThan(BigInt(larger));
    expect(after.revision).toBe(digest(`${smaller}:0,${larger}:0`));
    expect(after.revision).not.toBe(between.revision);
  });

  it.each([false, true])('folding a source changes the revision with or without a public comment moving (public %s)', async isPublic => {
    const f = await fixture();
    const [source, head] = await f.seed([principal.principalKey, principal.principalKey]);
    const tech = await f.technician();
    await tech.run(() => addTicketComment(source!.ticketId, { isPublic, content: 'Source update' }, tech.actor));
    const before = await f.snapshot();
    await tech.run(() => mergeTickets({ sourceTicketId: source!.ticketId, intoTicketId: head!.ticketId }, tech.actor));
    const after = await f.snapshot();
    expect(after.revision).not.toBe(before.revision);
    expect(after.open).toBe(1);
    expect(after.unread.map(row => row.id)).toEqual(isPublic ? [head!.id] : []);
    if (!isPublic) {
      const ordered = [head!, source!].sort((a, b) => a.id.localeCompare(b.id));
      expect(after.revision).toBe(digest(ordered.map(row => row.id === head!.id ? '0:0' : '0:1').join(',')));
    }
  });

  it('a closed continuation changes the revision and preserves requester read state', async () => {
    const f = await fixture();
    const [source] = await f.seed([principal.principalKey]);
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, source!.ticketId));
    await getTestDb().update(assistRequests).set({ staffActivitySeq: 11n, readSeq: 11n }).where(eq(assistRequests.id, source!.id));
    expect(await f.snapshot()).toEqual({ ...empty, revision: digest('11:0') });
    const reply = await replyToAssistRequest(f.device, principal, source!.id,
      { body: 'Another update', attachmentIds: [], clientNonce: randomUUID() }, f.inHelper);
    expect(reply?.status).toBe(201);
    expect(await f.snapshot()).toEqual({ count: 0, open: 1, unread: [], revision: digest('0:0,11:1') });
    const [original] = await getTestDb().select({ readSeq: assistRequests.readSeq }).from(assistRequests)
      .where(eq(assistRequests.id, source!.id));
    expect(original?.readSeq).toBe(11n);
  });

  it('the heartbeat includes only owners in this device, install, org and epoch', async () => {
    const f = await fixture();
    const otherOwner = 'win:S-1-5-21-202';
    const [first] = await f.seed([principal.principalKey, otherOwner]);
    expect(await f.revisions()).toEqual([principal.principalKey, otherOwner].map(ownerKey => ({ ownerKey, revision: digest('0:0') })));
    for (const scope of [
      { ...f.device, id: randomUUID() }, { ...f.device, agentId: randomUUID() },
      { ...f.device, orgId: randomUUID() }, { ...f.device, ownershipEpoch: f.device.ownershipEpoch + 1 },
    ]) {
      expect(await f.revisions(scope)).toEqual([]);
      expect(await f.unread(principal, scope)).toEqual(empty);
    }
    await getTestDb().delete(assistRequests).where(eq(assistRequests.id, first!.id));
    expect(await f.revisions()).toEqual([{ ownerKey: otherOwner, revision: digest('0:0') }]);
    expect(await f.unread()).toEqual(empty);
  });

  it('the 64 most recently active owners receive a heartbeat revision, and every owner can refresh unread', async () => {
    const f = await fixture();
    expect(await f.revisions()).toEqual([]);
    const owners = Array.from({ length: 65 }, (_, i) => `win:S-1-5-21-${100 + i}`);
    // The first owner has one read request. The middle owners tie, and the last owner was active most recently.
    await f.seed(owners, index => index === 0 ? 0n : index === 64 ? 2n : 1n);
    await f.seed([owners[64]!]);
    expect(await f.revisions()).toEqual([
      { ownerKey: owners[64], revision: digest('0:0,2:0') },
      ...owners.slice(1, 64).map(ownerKey => ({ ownerKey, revision: digest('1:0') })),
    ]);
    expect(await f.unread({ ...principal, principalKey: owners[0]! })).toEqual({ count: 0, open: 1, unread: [], revision: digest('0:0') });
  });

  it('counts every unread request and returns the 200 highest activity sequences', async () => {
    const f = await fixture();
    const rows = await f.seed(Array<string>(201).fill(principal.principalKey), index => BigInt(index + 1));
    const summary = await f.snapshot();
    expect(summary.count).toBe(201);
    expect(summary.open).toBe(201);
    expect(summary.unread).toEqual(rows.slice(1).reverse().map(({ id, staffActivitySeq }) => ({
      id, activitySeq: staffActivitySeq.toString(),
    })));
  });
});
