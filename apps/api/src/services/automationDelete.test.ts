import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What a delete takes with it, with the database played by a script of answers.
 * The real cascade and the flow's admission before and after are in
 * automationDeleteFlows.integration.test.ts; here: the order, the all-or-nothing
 * rule and when the audits are written.
 */
const h = vi.hoisted(() => ({
  log: [] as string[],
  job: [{ id: 'job-1', orgId: 'org-1' }] as Array<{ id: string; orgId: string | null }>,
  liveFlows: [] as Array<{ id: string; name: string; conversionId: string }>,
  deletedRows: [{ id: 'job-1' }] as Array<{ id: string }>,
  afterCommit: [] as Array<() => void>,
}));

vi.mock('../db', () => {
  const chain = (name: string, rows: () => unknown[]) => {
    const node: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'where', 'orderBy', 'limit', 'returning']) node[m] = () => node;
    node.for = (mode: string) => { h.log.push(`lock ${name} ${mode}`); return node; };
    node.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(rows()).then(ok, bad);
    return node;
  };
  return {
    db: {
      select: (fields: Record<string, unknown>) => ('conversionId' in fields ? chain('flows', () => h.liveFlows) : chain('job', () => h.job)),
      delete: (table: { runTable?: boolean }) => {
        h.log.push(table.runTable ? 'delete runs' : 'delete job');
        return chain('delete', () => (table.runTable ? [] : h.deletedRows));
      },
    },
    withDbTransaction: async (fn: () => Promise<unknown>) => { h.log.push('begin'); const r = await fn(); h.log.push('end'); return r; },
    runAfterDbContextCommit: (_label: string, work: () => void) => { h.afterCommit.push(work); },
  };
});
vi.mock('../db/schema', () => ({
  automationRuns: { runTable: true }, automations: {}, flowAutomationConversions: {}, flows: {},
}));
const disableFlowMock = vi.hoisted(() => vi.fn());
vi.mock('./flows/disable', () => ({ disableFlow: disableFlowMock, LIVE_FLOW_STATUSES: ['enabled', 'paused'] }));
const writeAuditEventMock = vi.hoisted(() => vi.fn());
vi.mock('./auditEvents', () => ({ requestLikeFromSnapshot: () => ({}), writeAuditEvent: writeAuditEventMock }));

import { deleteAutomation } from './automationDelete';

const auth = { user: { id: 'u-1', email: 'u@example.test' }, scope: 'organization' } as never;

beforeEach(() => {
  h.log.length = 0;
  h.afterCommit.length = 0;
  h.job = [{ id: 'job-1', orgId: 'org-1' }];
  h.liveFlows = [];
  h.deletedRows = [{ id: 'job-1' }];
  writeAuditEventMock.mockReset();
  disableFlowMock.mockReset().mockImplementation(async (_auth: unknown, id: string, opts: { onAudit: (e: unknown) => void; auditDetails: unknown }) => {
    h.log.push(`disable ${id}`);
    opts.onAudit({ resourceId: id, details: opts.auditDetails });
    return { ok: true, cancelledRuns: 0 };
  });
});

describe('deleteAutomation', () => {
  it('locks the Job, then its flows, turns them off, and deletes last', async () => {
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }, { id: 'flow-b', name: 'B', conversionId: 'c-b' }];
    await expect(deleteAutomation(auth, 'job-1')).resolves.toEqual({
      deleted: true, disabledFlows: [{ id: 'flow-a', name: 'A' }, { id: 'flow-b', name: 'B' }],
    });
    expect(h.log).toEqual(['begin', 'lock job update', 'lock flows update', 'disable flow-a', 'disable flow-b', 'delete runs', 'delete job', 'end']);
    expect(disableFlowMock).toHaveBeenCalledWith(auth, 'flow-a', expect.objectContaining({
      letWorkingRunsFinish: true, auditDetails: { reason: 'job_deleted', automationId: 'job-1', conversionId: 'c-a' },
    }));
  });

  it('writes the flow audits only once the caller has committed', async () => {
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }];
    await deleteAutomation(auth, 'job-1');
    expect(writeAuditEventMock).not.toHaveBeenCalled();
    for (const work of h.afterCommit) work();
    expect(writeAuditEventMock).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ resourceId: 'flow-a' }));
  });

  it('a flow that cannot be turned off keeps the Job', async () => {
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }];
    disableFlowMock.mockResolvedValue({ ok: false, error: 'partner_wide_forbidden' });
    await expect(deleteAutomation(auth, 'job-1')).rejects.toThrow('partner_wide_forbidden');
    expect(h.log).not.toContain('delete job');
    expect(h.afterCommit).toEqual([]);
  });

  it('a caller limited to some sites keeps the Job when one of its flows is still on', async () => {
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }, { id: 'flow-b', name: 'B', conversionId: 'c-b' }];
    disableFlowMock.mockResolvedValue({ ok: false, error: 'delegation_scope_restricted' });
    await expect(deleteAutomation(auth, 'job-1')).resolves.toEqual({ deleted: false, refused: 'delegation_scope_restricted' });
    expect(disableFlowMock).toHaveBeenCalledTimes(1);
    expect(h.log.filter((l) => l.startsWith('delete'))).toEqual([]);
    expect(h.afterCommit).toEqual([]);
  });

  it('a Job that runs as a flow by now, or is gone, changes nothing', async () => {
    h.job = [];
    await expect(deleteAutomation(auth, 'job-1')).resolves.toEqual({ deleted: false });
    expect(h.log).toEqual(['begin', 'lock job update', 'end']);
  });

  it('a partner-wide Job is deleted only by somebody with access to all organizations', async () => {
    h.job = [{ id: 'job-1', orgId: null }];
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }];
    for (const refused of [auth, { ...(auth as object), scope: 'partner', partnerOrgAccess: 'selected' } as never]) {
      await expect(deleteAutomation(refused, 'job-1')).rejects.toThrow('full partner org access');
    }
    expect(disableFlowMock).not.toHaveBeenCalled();
    expect(h.log).not.toContain('delete job');
    await expect(deleteAutomation({ ...(auth as object), scope: 'partner', partnerOrgAccess: 'all' } as never, 'job-1')).resolves.toMatchObject({ deleted: true });
  });

  it('a delete that matches no row fails, so that the flow stays on with its Job', async () => {
    h.liveFlows = [{ id: 'flow-a', name: 'A', conversionId: 'c-a' }];
    h.deletedRows = [];
    await expect(deleteAutomation(auth, 'job-1')).rejects.toThrow('was not deleted');
    expect(h.afterCommit).toEqual([]);
  });
});

/** Every other delete of a Job row would leave its flow running. */
describe('the one place that deletes a Job', () => {
  const SRC = join(import.meta.dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') return [];
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });

  it('is services/automationDelete.ts', () => {
    const deleting = files(SRC)
      .filter((path) => /\.delete\(\s*automations\s*\)|DELETE FROM automations\b/i.test(readFileSync(path, 'utf8')))
      .map((path) => path.slice(SRC.length + 1));
    expect(deleting).toEqual(['services/automationDelete.ts']);
  });
});
