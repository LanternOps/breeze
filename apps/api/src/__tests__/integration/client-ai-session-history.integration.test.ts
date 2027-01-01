/**
 * GET /client-ai/sessions/:id on a real Postgres, as breeze_app. What a mocked
 * database cannot show: the two rows a tool call writes really meet in the
 * database (toolStatus.ts joins them on the transaction's own start time), the
 * person's own scope may read the outcome and the turn's budget reservation,
 * and neither is read for a session of another organization.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

const who = vi.hoisted(() => ({ clientUserId: '', orgId: '' }));

vi.mock('../../middleware/clientAiAuth', async () => {
  const { withDbAccessContext } = await import('../../db');
  const { defaultClientAiPolicy } = await import('../../services/clientAiPolicy');
  const context = (orgId: string) => ({
    scope: 'organization' as const, orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
  });
  return {
    clientAiDbAccessContext: context,
    clientAiAuthMiddleware: (c: any, next: any) => {
      c.set('clientAiAuth', { ...who, email: 'person@example.com', name: null, token: 't' });
      // Same context the real middleware opens.
      return withDbAccessContext(context(who.orgId), () => next());
    },
    requireClientAiEnabledMiddleware: (c: any, next: any) => {
      c.set('clientAiPolicy', { ...defaultClientAiPolicy(who.orgId), enabled: true });
      return next();
    },
  };
});

import { withDbAccessContext } from '../../db';
import { aiBudgetReservations, aiMessages, aiSessions, portalUsers } from '../../db/schema';
import { clientAiSessionRoutes } from '../../routes/clientAi/sessions';
import { loadToolExecutions } from '../../routes/clientAi/toolStatus';
import { makeClientToolHandler } from '../../services/clientAiTools';
import { resolveClientToolResult } from '../../services/clientAiToolBridge';
import { SessionEventBus } from '../../services/sessionEventBus';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

type Row = { role: string; toolUseId: string | null; toolStatus: string | null };
type History = { running: boolean | null; messages: Row[] };

async function person() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [user] = await getTestDb().insert(portalUsers)
    .values({ orgId: org.id, email: `person-${crypto.randomUUID()}@example.com`, name: 'Person', browserAccess: 'granted' })
    .returning({ id: portalUsers.id });
  const [session] = await getTestDb().insert(aiSessions)
    .values({ orgId: org.id, clientUserId: user!.id, type: 'excel_client', model: 'test-model' })
    .returning({ id: aiSessions.id });
  return { orgId: org.id, clientUserId: user!.id, sessionId: session!.id };
}
type Person = Awaited<ReturnType<typeof person>>;

const app = new Hono().route('/client-ai/sessions', clientAiSessionRoutes);
async function history(p: Person, sessionId = p.sessionId): Promise<{ status: number; body: History }> {
  Object.assign(who, { clientUserId: p.clientUserId, orgId: p.orgId });
  const res = await app.request(`/client-ai/sessions/${sessionId}`, { headers: { Authorization: 'Bearer t' } });
  return { status: res.status, body: await res.json() as History };
}

/** One tool call through the real handler, answered as the add-in answers it. */
async function toolCall(p: Person, id: string, answer: 'success' | 'rejected' | 'error') {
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
    expect(resolveClientToolResult(p.sessionId, id, { status: answer, output: { error: 'sheet is protected' } })).toBe(true);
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
    const get = vi.spyOn(streamingSessionManager, 'get').mockReturnValue({ state: 'processing' } as ActiveSession);
    try {
      expect((await history(me)).body.running).toBe(true);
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
