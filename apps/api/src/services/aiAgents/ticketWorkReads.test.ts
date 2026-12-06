import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  where: [] as SQL[],
  limits: [] as number[],
  progress: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
  intents: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
}));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: (w: SQL) => { h.where.push(w); return chain; },
    orderBy: () => chain,
    limit: async (n: number) => { h.limits.push(n); return h.rows; },
  };
  return { db: { select: () => chain }, runOutsideDbContext: (fn: () => unknown) => fn(), withSystemDbAccessContext: (fn: () => unknown) => fn() };
});
vi.mock('./runProgress', () => ({ readRunProgress: h.progress }));
vi.mock('./runIntentsForCaller', () => ({ selectRunIntentsForCaller: h.intents }));

import { listTicketWorkRuns, loadTicketWorkRunForTicket } from './ticketWorkReads';

const ORG = '00000000-0000-4000-8000-0000000000e1';
const T = '00000000-0000-4000-8000-0000000000e2';
const RUN = '00000000-0000-4000-8000-0000000000e3';
const DEV = '00000000-0000-4000-8000-0000000000e4';
const Q = new Date('2026-12-01T10:00:00Z');

const lastWhere = () => new PgDialect().sqlToQuery(h.where[h.where.length - 1]!);
const UNRESTRICTED = { allowedSiteIds: undefined, allowedDeviceIds: undefined };
const SITE = '00000000-0000-4000-8000-0000000000e5';

beforeEach(() => {
  h.rows = [];
  h.where = [];
  h.limits = [];
  h.progress.mockReset().mockResolvedValue([]);
  h.intents.mockReset().mockResolvedValue([]);
});

describe('listTicketWorkRuns', () => {
  it('lists the ticket\'s ticket_work runs, org-pinned, at most 3, with only the listed fields', async () => {
    h.rows = [{
      id: RUN, status: 'awaiting_approval', deviceId: DEV, queuedAt: Q, finishedAt: null,
      triggerRef: { source: 'requester_reply', ground: 'technician_attestation', goal: 'g', commentId: 'c', continuation: { fromRunId: 'r0', chain: 1, seed: 'SECRET SEED' } },
    }];
    const list = await listTicketWorkRuns({ orgId: ORG, ticketId: T, caller: UNRESTRICTED });
    expect(list).toEqual([{
      id: RUN, status: 'awaiting_approval', source: 'requester_reply', ground: 'technician_attestation',
      deviceId: DEV, chain: 1, queuedAt: Q.toISOString(), finishedAt: null,
    }]);
    expect(JSON.stringify(list)).not.toContain('SECRET SEED');
    expect(h.limits).toEqual([3]);
    const { params } = lastWhere();
    expect(params).toEqual(expect.arrayContaining([ORG, T, 'ticket_work']));
  });

  it('unknown source or ground project as null, a missing chain as 0', async () => {
    h.rows = [{ id: RUN, status: 'completed', deviceId: null, queuedAt: Q, finishedAt: Q, triggerRef: { source: 'evil', ground: 7 } }];
    expect(await listTicketWorkRuns({ orgId: ORG, ticketId: T, caller: UNRESTRICTED })).toEqual([{
      id: RUN, status: 'completed', source: null, ground: null, deviceId: null, chain: 0, queuedAt: Q.toISOString(), finishedAt: Q.toISOString(),
    }]);
  });
});

// Strix r4813639379: visibility follows the RUN's own device, never the
// ticket's current link, on the same predicate `GET /ai/agents/runs` applies.
describe('caller scope on the run\'s own device', () => {
  const reads = [
    ['list', (caller: Parameters<typeof listTicketWorkRuns>[0]['caller']) => listTicketWorkRuns({ orgId: ORG, ticketId: T, caller })],
    ['polled run', (caller: Parameters<typeof listTicketWorkRuns>[0]['caller']) =>
      loadTicketWorkRunForTicket({ orgId: ORG, ticketId: T, runId: RUN, userId: 'u-1', orgCondition: undefined, caller })],
  ] as const;

  it.each(reads)('%s: a site-restricted caller sees a run only while its device is in an allowed site', async (_n, read) => {
    await read({ allowedSiteIds: [SITE], allowedDeviceIds: undefined });
    const { sql, params } = lastWhere();
    expect(sql).toContain('"run_scope_device"."site_id" IN');
    expect(sql).toContain('"run_scope_device"."id" = "ai_agent_runs"."device_id"');
    expect(params).toContain(SITE);
  });

  it.each(reads)('%s: a device-bound caller sees only runs on its devices', async (_n, read) => {
    await read({ allowedSiteIds: undefined, allowedDeviceIds: [DEV] });
    const { sql, params } = lastWhere();
    expect(sql).toContain('"ai_agent_runs"."device_id" in');
    expect(params).toContain(DEV);
  });

  it.each(reads)('%s: an empty allowlist on either axis reads nothing', async (_n, read) => {
    await read({ allowedSiteIds: [], allowedDeviceIds: undefined });
    expect(lastWhere().sql).toContain('false');
    await read({ allowedSiteIds: undefined, allowedDeviceIds: [] });
    expect(lastWhere().sql).toContain('false');
  });

  it.each(reads)('%s: an unrestricted caller adds no device predicate', async (_n, read) => {
    await read(UNRESTRICTED);
    const { sql } = lastWhere();
    expect(sql).not.toContain('run_scope_device');
    expect(sql).not.toContain('"ai_agent_runs"."device_id" in');
  });
});

describe('loadTicketWorkRunForTicket', () => {
  const caller = { userId: 'u-1', orgCondition: undefined, caller: UNRESTRICTED };

  it('filters by run id, ticket, org and profile; a miss is null', async () => {
    h.rows = [];
    expect(await loadTicketWorkRunForTicket({ orgId: ORG, ticketId: T, runId: RUN, ...caller })).toBeNull();
    const { params } = lastWhere();
    expect(params).toEqual(expect.arrayContaining([RUN, T, ORG, 'ticket_work']));
    expect(h.progress).not.toHaveBeenCalled();
    expect(h.intents).not.toHaveBeenCalled();
  });

  it('returns AiRunCard\'s polled subset with the caller\'s own approval row on each intent', async () => {
    h.rows = [{ id: RUN, orgId: ORG, status: 'awaiting_approval', summary: 'Spooler stopped', costCents: 12, computeCents: null }];
    h.progress.mockResolvedValue([{ kind: 'tool', at: 'x' }]);
    h.intents.mockResolvedValue([{ id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null, actionLabel: 'Restart', approvalRequestId: 'ar-1', riskSummary: 'Restarts the Spooler service' }]);
    const dto = await loadTicketWorkRunForTicket({ orgId: ORG, ticketId: T, runId: RUN, ...caller });
    expect(dto).toEqual({
      id: RUN, status: 'awaiting_approval', summary: 'Spooler stopped', costCents: 12, computeCents: 0,
      artifacts: [], progress: [{ kind: 'tool', at: 'x' }], profile: 'ticket_work',
      intents: [{ id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null, actionLabel: 'Restart', approvalRequestId: 'ar-1', riskSummary: 'Restarts the Spooler service' }],
    });
    expect(h.intents).toHaveBeenCalledWith({ runId: RUN, runOrgId: ORG, userId: 'u-1', orgCondition: undefined });
    expect(h.progress).toHaveBeenCalledWith(RUN);
  });

  it('carries nulls for an intent whose approval row the caller can no longer decide', async () => {
    h.rows = [{ id: RUN, orgId: ORG, status: 'awaiting_approval', summary: 'Spooler stopped', costCents: 12, computeCents: null }];
    // selectRunIntentsForCaller has already withheld the row (runIntentsForCaller.test.ts).
    h.intents.mockResolvedValue([{ id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null, actionLabel: null, approvalRequestId: null, riskSummary: null }]);
    const dto = await loadTicketWorkRunForTicket({ orgId: ORG, ticketId: T, runId: RUN, ...caller });
    expect(dto!.intents).toEqual([
      { id: 'i-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: null, decidedVia: null, actionLabel: null, approvalRequestId: null, riskSummary: null },
    ]);
  });
});
