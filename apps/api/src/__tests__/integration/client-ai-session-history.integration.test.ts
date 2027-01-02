/**
 * /client-ai/sessions/:id on a real Postgres, as breeze_app, behind the real
 * sign-in middleware. What a mocked database cannot show: the two rows a tool
 * call writes really meet in the database (toolStatus.ts joins them on the
 * transaction's own start time), the person's own scope may read the outcome
 * and the turn's budget reservation, a session of another person or another
 * organization is not found, and a stop holds no transaction while it waits.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';

import { hasDbAccessContext, withDbAccessContext } from '../../db';
import {
  aiBudgetReservations, aiMessages, aiSessions, auditLogs, clientAiOrgPolicies, partners, portalUsers,
} from '../../db/schema';
import { CLIENT_AI_REDIS_KEYS } from '../../routes/clientAi/schemas';
import { clientAiSessionRoutes } from '../../routes/clientAi/sessions';
import { stoppedChangeNote, STOPPED_RESULT } from '../../routes/clientAi/stoppedChange';
import { loadToolExecutions } from '../../routes/clientAi/toolStatus';
import { makeClientToolHandler } from '../../services/clientAiTools';
import { failPendingForSession, resolveClientToolResult } from '../../services/clientAiToolBridge';
import { SessionEventBus } from '../../services/sessionEventBus';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

type Row = { role: string; toolUseId: string | null; toolStatus: string | null };
type History = { running: boolean | null; turnId?: string; messages: Row[] };

/** A new organization with AI for Office on. */
async function officeOrg(): Promise<string> {
  const partner = await createPartner();
  await getTestDb().update(partners).set({ aiForOfficeEnabled: true }).where(eq(partners.id, partner.id));
  const org = await createOrganization({ partnerId: partner.id });
  await getTestDb().insert(clientAiOrgPolicies).values({ orgId: org.id, enabled: true });
  return org.id;
}

/** A signed-in person of the organization (a new one when none is given), and their chat. */
async function person(inOrg?: string) {
  const orgId = inOrg ?? await officeOrg();
  const [user] = await getTestDb().insert(portalUsers)
    .values({ orgId, email: `person-${crypto.randomUUID()}@example.com`, name: 'Person', browserAccess: 'granted' })
    .returning({ id: portalUsers.id, authEpoch: portalUsers.authEpoch });
  const [session] = await getTestDb().insert(aiSessions)
    .values({ orgId, clientUserId: user!.id, type: 'excel_client', model: 'test-model' })
    .returning({ id: aiSessions.id });
  const token = crypto.randomUUID();
  await getTestRedis().set(CLIENT_AI_REDIS_KEYS.session(token), JSON.stringify({
    portalUserId: user!.id, orgId, authEpoch: user!.authEpoch, createdAt: new Date().toISOString(),
  }), 'EX', 300);
  return { orgId, clientUserId: user!.id, sessionId: session!.id, token };
}
type Person = Awaited<ReturnType<typeof person>>;

// The path as in production: the middleware looks it up to leave out the request transaction.
const PATH = '/api/v1/client-ai/sessions';
const app = new Hono().route(PATH, clientAiSessionRoutes);
async function history(p: Person, sessionId = p.sessionId): Promise<{ status: number; body: History }> {
  const res = await app.request(`${PATH}/${sessionId}`, { headers: { Authorization: `Bearer ${p.token}` } });
  return { status: res.status, body: await res.json() as History };
}
async function stop(p: Person, sessionId = p.sessionId): Promise<{ status: number; body: unknown }> {
  const res = await app.request(`${PATH}/${sessionId}/stop`, { method: 'POST', headers: { Authorization: `Bearer ${p.token}` } });
  return { status: res.status, body: await res.json() };
}

/** One tool call through the real handler, answered as the add-in answers it. */
async function toolCall(p: Person, id: string, answer: 'success' | 'rejected' | 'error' | 'stop') {
  const eventBus = new SessionEventBus();
  const session = {
    breezeSessionId: p.sessionId, orgId: p.orgId, eventBus, toolUseIdQueue: [], auditSnapshot: {},
    auth: { user: { id: p.clientUserId, email: 'person@example.com' } }, clientWriteMode: 'readwrite', clientDlpConfig: {},
  } as unknown as ActiveSession;
  // The request row, as the session manager writes it.
  await getTestDb().insert(aiMessages).values({
    sessionId: p.sessionId, role: 'tool_use', toolName: 'write_range', toolInput: {}, toolUseId: id,
  });
  const done = makeClientToolHandler('excel', 'write_range', () => session)(
    { address: 'A1', values: [['x']] }, { _meta: { 'claudecode/toolUseId': id } },
  );
  await vi.waitFor(() => {
    if (answer === 'stop') expect(failPendingForSession(p.sessionId, STOPPED_RESULT)).toBe(1);
    else expect(resolveClientToolResult(p.sessionId, id, { status: answer, output: answer === 'success' ? { written: true } : { error: 'sheet is protected' } })).toBe(true);
  });
  await done;
}

async function reserve(p: Person, over: Partial<typeof aiBudgetReservations.$inferInsert> = {}) {
  await getTestDb().insert(aiBudgetReservations).values({
    orgId: p.orgId, sessionId: p.sessionId, idempotencyKey: `client-ai:${crypto.randomUUID()}`, namespace: 'client',
    billingSource: 'platform', dailyPeriodKey: '2026-01-01', monthlyPeriodKey: '2026-01', reservedCostCents: '1', ...over,
  });
}

let me: Person;
beforeEach(async () => { me = await person(); });

describe('toolStatus', () => {
  it('each call keeps its own outcome on both rows, also with the same tool several times at once', async () => {
    await Promise.all([toolCall(me, 'tu-done', 'success'), toolCall(me, 'tu-no', 'rejected'), toolCall(me, 'tu-broken', 'error')]);
    const { body } = await history(me);
    const byId = (id: string) => body.messages.filter((r) => r.toolUseId === id).map((r) => [r.role, r.toolStatus]).sort();
    expect(byId('tu-done')).toEqual([['tool_result', 'completed'], ['tool_use', 'completed']]);
    expect(byId('tu-no')).toEqual([['tool_result', 'rejected'], ['tool_use', 'rejected']]);
    expect(byId('tu-broken')).toEqual([['tool_result', 'failed'], ['tool_use', 'failed']]);
  });

  it('a change that was open at Stop: no known outcome on either row, and a note for the next question only', async () => {
    const scope = { scope: 'organization' as const, orgId: me.orgId, accessibleOrgIds: [me.orgId] };
    const note = () => withDbAccessContext(scope, () => stoppedChangeNote(me.sessionId));
    await getTestDb().insert(aiMessages).values({ sessionId: me.sessionId, role: 'user', content: 'fill it' });
    expect(await note()).toBeNull();
    await toolCall(me, 'tu-stopped', 'stop');
    expect((await history(me)).body.messages.map((r) => r.toolStatus)).toEqual([null, null, null]);
    expect(await note()).toContain('write_range');
    await getTestDb().insert(aiMessages).values({ sessionId: me.sessionId, role: 'user', content: 'go on' });
    await getTestDb().insert(aiMessages).values({ sessionId: me.sessionId, role: 'assistant', content: 'Done.' });
    expect(await note()).toBeNull();
  });

  it('a change that was stored as done is noted until the assistant has spoken after it', async () => {
    const scope = { scope: 'organization' as const, orgId: me.orgId, accessibleOrgIds: [me.orgId] };
    const note = () => withDbAccessContext(scope, () => stoppedChangeNote(me.sessionId));
    await getTestDb().insert(aiMessages).values({ sessionId: me.sessionId, role: 'assistant', content: 'I will fill it.' });
    await toolCall(me, 'tu-done', 'success');
    expect(await note()).toContain('write_range');
    await getTestDb().insert(aiMessages).values({ sessionId: me.sessionId, role: 'assistant', content: 'Done.' });
    expect(await note()).toBeNull();
  });

  it('a request without a stored result, and a plain message, have none', async () => {
    await getTestDb().insert(aiMessages).values([
      { sessionId: me.sessionId, role: 'tool_use', toolName: 'write_range', toolUseId: 'tu-open' },
      { sessionId: me.sessionId, role: 'user', content: 'hello' },
    ]);
    expect((await history(me)).body.messages.map((r) => r.toolStatus)).toEqual([null, null]);
  });
});

describe('running', () => {
  it('false when no turn is unsettled; null while one may run elsewhere; false again once it is settled', async () => {
    expect((await history(me)).body.running).toBe(false);
    await reserve(me);
    expect((await history(me)).body.running).toBeNull();
    await getTestDb().update(aiBudgetReservations).set({ status: 'settled' }).where(eq(aiBudgetReservations.sessionId, me.sessionId));
    expect((await history(me)).body.running).toBe(false);
  });

  it('an unsettled turn of another session does not count', async () => {
    const other = await person();
    await reserve(other);
    expect((await history(me)).body.running).toBe(false);
  });

  it('true when this process holds the turn', async () => {
    const get = vi.spyOn(streamingSessionManager, 'get').mockReturnValue({ state: 'processing', budgetReservationId: 'res-1' } as ActiveSession);
    try {
      expect((await history(me)).body).toMatchObject({ running: true, turnId: 'res-1' });
    } finally {
      get.mockRestore();
    }
  });
});

describe('another organization', () => {
  it('cannot read the session, and its scope sees no outcome even when asked directly', async () => {
    await toolCall(me, 'tu-done', 'success');
    const other = await person();
    expect((await history(other, me.sessionId)).status).toBe(404);
    const scope = (orgId: string) => ({ scope: 'organization' as const, orgId, accessibleOrgIds: [orgId] });
    expect(await withDbAccessContext(scope(other.orgId), () => loadToolExecutions(me.sessionId))).toEqual([]);
    expect(await withDbAccessContext(scope(me.orgId), () => loadToolExecutions(me.sessionId))).toHaveLength(1);
  });
});

describe('stop', () => {
  afterEach(() => vi.restoreAllMocks());

  /** An answer of `p` that this process is making; only the assistant itself is a stand-in. */
  function answering(p: Person, interrupt: () => Promise<{ interrupted: boolean }>) {
    const live = {
      breezeSessionId: p.sessionId, orgId: p.orgId, state: 'processing', eventBus: new SessionEventBus(),
      budgetReservationId: 'res-1',
    } as unknown as ActiveSession;
    vi.spyOn(streamingSessionManager, 'get').mockImplementation((id) => (id === p.sessionId ? live : undefined));
    return vi.spyOn(streamingSessionManager, 'interrupt').mockImplementation(interrupt);
  }
  const openTransactions = async () => Number((await getTestDb().execute(sql`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND usename = 'breeze_app' AND state LIKE 'idle in transaction%'
  `) as unknown as Array<{ n: number }>)[0]!.n);

  it('stops the own answer, holds no transaction while it waits, and is audited', async () => {
    const whileWaiting: unknown[] = [];
    answering(me, async () => {
      whileWaiting.push(hasDbAccessContext(), await openTransactions());
      return { interrupted: true };
    });
    expect(await stop(me)).toEqual({ status: 200, body: { stopped: true } });
    expect(whileWaiting).toEqual([false, 0]);
    await vi.waitFor(async () => {
      const rows = await getTestDb().select({ actorId: auditLogs.actorId, orgId: auditLogs.orgId }).from(auditLogs)
        .where(and(eq(auditLogs.action, 'ai.client_session.stop'), eq(auditLogs.resourceId, me.sessionId)));
      expect(rows).toEqual([{ actorId: me.clientUserId, orgId: me.orgId }]);
    });
  });

  it('with nothing running it is not_running', async () => {
    expect(await stop(me)).toEqual({ status: 200, body: { stopped: false, reason: 'not_running' } });
  });

  it.each([
    ['another person of the same organization', () => person(me.orgId)],
    ['another organization', () => person()],
  ])('404 for %s, and the answer runs on', async (_who, make) => {
    const other = await make();
    const interrupt = answering(me, async () => ({ interrupted: true }));
    expect((await stop(other, me.sessionId)).status).toBe(404);
    expect(interrupt).not.toHaveBeenCalled();
    expect((await stop(me)).status).toBe(200);
  });
});
