/**
 * `listFlowRuns` against real Postgres, as breeze_app: the order, the total and
 * paging by (created_at, id). The unit mocks cannot prove a row comparison, nor
 * that two runs of one millisecond keep their microseconds in the cursor.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { flowRuns } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { decodeFlowRunsCursor } from '../../services/flows/runsCursor';
import { listFlowRuns, type ListFlowRunsFilter } from '../../services/flows/runService';
import { createOrganization, createPartner, createUser } from './db-utils';
import { orgContext, partnerContext } from './helpers/flowRls';
import { seedEnabledFlow } from './helpers/flowSeed';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DOC = {
  version: 1, name: 'Greeter', trigger: { type: 'manual' }, inputs: [],
  steps: [{ id: 'greet', tool: 'set', input: { values: { greeting: 'hello' } } }],
};

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `delegator-${randomUUID()}@flowpages.test` });
  const flow = await seedEnabledFlow({ partnerId: partner.id, owner: 'partner', delegatorUserId: user.id, definition: DOC, pins: [] });
  /** One run at an exact time, microseconds included. */
  const run = async (createdAt: string, over: { orgId?: string; status?: 'completed' | 'failed'; flow?: { flowId: string; publicationId: string } } = {}): Promise<string> =>
    withSystemDbAccessContext(async () => {
      const [row] = await db.insert(flowRuns).values({
        orgId: over.orgId ?? orgA.id, flowId: (over.flow ?? flow).flowId, flowVersionId: (over.flow ?? flow).publicationId, definitionVersion: 1,
        triggerKind: 'schedule', triggeredVia: 'scheduler', triggerPayload: {}, inputs: {}, preApprovalsHonored: false,
        status: over.status ?? 'completed', startedAt: new Date(createdAt), finishedAt: new Date(createdAt),
        createdAt: sql`${createdAt}::timestamptz` as never, dedupeKey: `schedule:${randomUUID()}`,
      }).returning({ id: flowRuns.id });
      return row!.id;
    });
  const list = (f: Omit<ListFlowRunsFilter, 'flowId'>, orgId?: string, auth = {} as AuthContext) =>
    withDbAccessContext(orgId ? orgContext(orgId, partner.id) : partnerContext(partner.id, [orgA.id, orgB.id]), () =>
      // Without an orgCondition the row policies alone decide.
      listFlowRuns(auth, { flowId: flow.flowId, ...f }));
  return { orgA: orgA.id, orgB: orgB.id, partnerId: partner.id, userId: user.id, run, list };
}

const ids = (page: { runs: Array<{ id: string }> }) => page.runs.map((r) => r.id);
const at = (cursor: string | null) => decodeFlowRunsCursor(cursor)!;

describe('listFlowRuns pages (real Postgres)', () => {
  runDb('walks every run once, newest first, when runs share a millisecond and a microsecond', async () => {
    const s = await seed();
    const same = ['2026-10-20T02:00:00.123456Z', '2026-10-20T02:00:00.123456Z', '2026-10-20T02:00:00.123456Z'];
    const twins: string[] = [];
    for (const t of same) twins.push(await s.run(t));
    const late = await s.run('2026-10-20T02:00:00.123999Z');
    const early = await s.run('2026-10-20T02:00:00.123001Z');
    const expected = [late, ...twins.sort().reverse(), early];

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const res = await s.list({ limit: 1, ...(cursor ? { cursor: at(cursor) } : {}) });
      expect(res.total).toBe(5);
      expect(res.newer).toBe(page);
      seen.push(...ids(res));
      cursor = res.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(cursor).toBeNull();
  });

  runDb('a run that starts while someone pages moves no page, and is counted as newer', async () => {
    const s = await seed();
    const runs: string[] = [];
    for (let m = 1; m <= 4; m += 1) runs.unshift(await s.run(`2026-10-20T02:0${m}:00.000000Z`));
    const first = await s.list({ limit: 2 });
    expect(ids(first)).toEqual(runs.slice(0, 2));
    const fresh = await s.run('2026-10-20T03:00:00.000000Z');

    const second = await s.list({ limit: 2, cursor: at(first.nextCursor) });
    expect(ids(second)).toEqual(runs.slice(2));
    expect(second).toMatchObject({ total: 5, newer: 3, nextCursor: null });

    // The first page read again from its own start: the same runs, and one above them.
    const again = await s.list({ limit: 2, cursor: at(first.startCursor) });
    expect(ids(again)).toEqual(runs.slice(0, 2));
    expect(again).toMatchObject({ total: 5, newer: 1, nextCursor: first.nextCursor });
    // From the top it is there.
    expect(ids(await s.list({ limit: 1 }))).toEqual([fresh]);
  });

  runDb('the total and the pages follow the status and the organization', async () => {
    const s = await seed();
    const failed = await s.run('2026-10-20T02:01:00.000000Z', { status: 'failed' });
    await s.run('2026-10-20T02:02:00.000000Z');
    const other = await s.run('2026-10-20T02:03:00.000000Z', { orgId: s.orgB, status: 'failed' });

    const all = await s.list({ status: 'failed', limit: 1 });
    expect(all).toMatchObject({ total: 2, newer: 0 });
    expect(ids(all)).toEqual([other]);
    expect(ids(await s.list({ status: 'failed', limit: 1, cursor: at(all.nextCursor) }))).toEqual([failed]);
    expect(await s.list({ orgId: s.orgA })).toMatchObject({ total: 2, nextCursor: null });
    // An organization's own caller, with a cursor from a partner's list, still reads its own runs only.
    const own = await s.list({ cursor: { ...at(all.startCursor) } }, s.orgA);
    expect(own.total).toBe(2);
    expect(ids(own)).not.toContain(other);
    // The caller's own reach holds for a page, its total and what is newer.
    const reach = { orgCondition: (column: never) => eq(column, s.orgA as never) } as unknown as AuthContext;
    const reached = await s.list({ cursor: { ...at(all.nextCursor) } }, undefined, reach);
    expect(reached).toMatchObject({ total: 2, newer: 0 });
    expect(ids(reached)).not.toContain(other);
  });

  runDb('with a cursor, the flow and the organization that were asked for still hold', async () => {
    const s = await seed();
    const second = await seedEnabledFlow({
      partnerId: s.partnerId, owner: 'partner', delegatorUserId: s.userId, definition: { ...DOC, name: 'Second' }, pins: [],
    });
    const old = await s.run('2026-10-20T02:01:00.000000Z');
    const elsewhere = await s.run('2026-10-20T02:02:00.000000Z', { orgId: s.orgB });
    const foreign = await s.run('2026-10-20T02:03:00.000000Z', { flow: second });
    const top = await s.run('2026-10-20T02:04:00.000000Z');

    const cursor = at((await s.list({ limit: 1 })).nextCursor);
    const rest = await s.list({ cursor });
    expect(ids(rest)).toEqual([elsewhere, old]);
    expect(ids(rest)).not.toContain(foreign);
    expect(rest).toMatchObject({ total: 3, newer: 1 });

    const own = await s.list({ cursor, orgId: s.orgA });
    expect(ids(own)).toEqual([old]);
    expect(own).toMatchObject({ total: 2, newer: 1 });

    // Without a count: the same runs, and no number that could be taken for one.
    const uncounted = await s.list({ cursor, limit: 1, skipCount: true });
    expect(ids(uncounted)).toEqual([elsewhere]);
    expect(uncounted).toMatchObject({ total: null, newer: null });
    expect(at(uncounted.nextCursor).id).toBe(elsewhere);
    expect(ids(await s.list({ cursor: at(uncounted.startCursor) }))).toEqual([elsewhere, old]);
    expect(top).not.toBe(old);
  });

  runDb('limit and offset work as before', async () => {
    const s = await seed();
    const runs: string[] = [];
    for (let m = 1; m <= 3; m += 1) runs.unshift(await s.run(`2026-10-20T02:0${m}:00.000000Z`));
    const page = await s.list({ limit: 1, offset: 1 });
    expect(ids(page)).toEqual([runs[1]]);
    expect(page.total).toBe(3);
    expect(ids(await s.list({ limit: 5, cursor: at(page.nextCursor) }))).toEqual([runs[2]]);
    await withSystemDbAccessContext(() => db.delete(flowRuns).where(eq(flowRuns.id, runs[1]!)));
    // The cursor names a place, not a row: it still works when its run is gone.
    expect(ids(await s.list({ limit: 5, cursor: at(page.nextCursor) }))).toEqual([runs[2]]);
  });
});
