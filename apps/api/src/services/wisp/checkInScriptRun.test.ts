/**
 * A timed run check-in about a script (services/wisp/checkInScriptRun.ts). In
 * live use three of the six check-ins that could not read their result were
 * timed ones: the script had just been approved, so Wisp knew its proposal and
 * not yet its execution, and could not use the `script_finished` trigger. The
 * run then got no evidence, no subject and no tool for the script it was
 * asked about. The DB is a stub; the read runs against Postgres in
 * __tests__/integration/wispCheckInRuns.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ queue: [] as unknown[][], wheres: [] as unknown[], enqueue: vi.fn(), ceiling: vi.fn(), notify: vi.fn() }));
vi.mock('../../db', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'leftJoin', 'orderBy', 'set']) c[m] = () => c;
    c.where = (w: unknown) => { h.wheres.push(w); return c; };
    c.limit = async () => h.queue.shift() ?? [];
    c.returning = async () => [{ id: 'x' }];
    return c;
  };
  return {
    db: { select: chain, update: chain },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});
vi.mock('./assessment', () => ({ enqueueAssessment: h.enqueue }));
vi.mock('./grantAuthority', async (original) => ({ ...(await original<typeof import('./grantAuthority')>()), resolveGrantCeiling: h.ceiling }));
vi.mock('./notifyUser', async (original) => ({ ...(await original<typeof import('./notifyUser')>()), notifyUser: h.notify }));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { WispCheckInRow } from '../../db/schema/wispCheckIns';
import { fireRunCheckIn } from './checkInRuns';
import { idsNamedIn, scriptRunNamedBy } from './checkInScriptRun';
import { GrantInactiveError, type GrantCeiling } from './grantAuthority';

const ORG = '00000000-0000-4000-8000-000000000d01';
const PARTNER = '00000000-0000-4000-8000-000000000b01';
const DEVICE = '00000000-0000-4000-8000-000000000f02';
const PROPOSAL = '2d3e4f5a-9ea5-49ed-ad48-b67f7d89a2b4';
const OTHER_PROPOSAL = '5b0a7c1e-2222-4b8b-8a56-aaaaaaaaaaa2';
const EXEC = '11111111-1111-4111-8111-111111111111';
const EXEC_2 = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-04T02:59:00.000Z');

const ceiling = (over: Partial<GrantCeiling> = {}): GrantCeiling => ({
  assessmentAutonomy: { pinned: null, live: 'ask' },
  grantId: 'g', revisionId: 'rev', partnerId: PARTNER, grantorUserId: 'u', scopeOrgId: null, partnerWide: false,
  orgIds: new Set([ORG]), siteIds: null, permissionKeys: new Set(['devices:read', 'scripts:read']), toolAllowlist: null,
  deniedTools: new Set(), orgTerms: new Map(), status: 'active', ...over,
});
const row = (over: Partial<WispCheckInRow> = {}) => ({
  id: '00000000-0000-4000-8000-0000000000c1', partnerId: PARTNER, orgId: ORG, grantId: 'g', threadId: 't', userId: 'u',
  mode: 'run', triggerKind: 'time', triggerSubjectId: null, grantRevisionId: 'rev', status: 'scheduled',
  createdAt: new Date('2026-12-04T02:54:17.000Z'), dueAt: NOW, label: 'crash analysis results',
  instruction: `Read-only. Call get_script_proposal for proposal ${PROPOSAL} to get the executionId, then report what it printed.`,
  context: { subject: { kind: 'device', id: DEVICE } },
  ...over,
}) as WispCheckInRow;
const PRINTED = 'Folders: 35\nRESULT: 15 reports parsed';
const execution = (over: Record<string, unknown> = {}) => ({
  orgId: ORG, partnerId: PARTNER, siteId: null, status: 'completed', completedAt: new Date('2026-12-04T02:54:40.000Z'), exitCode: 0,
  stdoutHead: PRINTED, stdoutTail: '', stdoutChars: PRINTED.length, stderrHead: '', stderrTail: '', stderrChars: 0, recordedError: null, scriptName: null, displayName: null, hostname: 'WS-01', ...over,
});

beforeEach(() => {
  h.queue = [];
  h.wheres = [];
  h.enqueue.mockReset();
  h.ceiling.mockReset().mockResolvedValue(ceiling());
  h.notify.mockReset().mockResolvedValue({ inApp: true });
});

describe('idsNamedIn', () => {
  it('finds full ids and their 8-character short forms, first mention first, once each', () => {
    expect(idsNamedIn(`proposal 0a1b2c3d (capture), then ${PROPOSAL.toUpperCase()} and 0a1b2c3d again`)).toEqual(['0a1b2c3d', PROPOSAL]);
    expect(idsNamedIn('Check WS-01 rebooted at 02:54, KB5031, code 0xc0000374, deadbeefcafe')).toEqual([]);
    expect(idsNamedIn('aaaaaaa1 '.repeat(1) + Array.from({ length: 40 }, (_, i) => `aaaaaa${String(i + 10)}`).join(' ')).length).toBeLessThanOrEqual(8);
  });
});

describe('scriptRunNamedBy', () => {
  it('hands over the execution of the proposal the instruction names, with its result', async () => {
    h.queue = [[{ id: EXEC, proposalId: PROPOSAL }], [execution()]];
    expect(await scriptRunNamedBy(row(), NOW)).toEqual({
      subject: { kind: 'script_finished', id: EXEC },
      evidence: expect.objectContaining({ kind: 'script_finished', status: 'completed', exitCode: 0, outputHead: PRINTED }),
    });
    // Scoped to the check-in's org and device, by a bound prefix.
    const { sql, params } = new PgDialect().sqlToQuery(h.wheres[0] as SQL);
    expect(params).toEqual(expect.arrayContaining([ORG, DEVICE, `${PROPOSAL}%`]));
    expect(sql).not.toContain(PROPOSAL);
  });

  it('takes the script named first when the instruction names several', async () => {
    h.queue = [[{ id: EXEC, proposalId: OTHER_PROPOSAL }, { id: EXEC_2, proposalId: PROPOSAL }], [execution()]];
    const found = await scriptRunNamedBy(row({ instruction: `Did ${PROPOSAL.slice(0, 8)} print OK, and what did ${OTHER_PROPOSAL.slice(0, 8)} say?` }), NOW);
    expect(found!.subject.id).toBe(EXEC_2);
  });

  it('a script still running is the subject, with no evidence yet', async () => {
    h.queue = [[{ id: EXEC, proposalId: PROPOSAL }], [execution({ status: 'running', completedAt: null, exitCode: null })]];
    expect(await scriptRunNamedBy(row(), NOW)).toEqual({ subject: { kind: 'script_finished', id: EXEC }, evidence: null });
  });

  it('reads nothing when the instruction names no id, for a notify check-in, or for an event one', async () => {
    expect(await scriptRunNamedBy(row({ instruction: 'Check whether WS-01 rebooted.' }), NOW)).toBeNull();
    expect(await scriptRunNamedBy(row({ mode: 'notify' }), NOW)).toBeNull();
    expect(await scriptRunNamedBy(row({ triggerKind: 'run_settled', triggerSubjectId: EXEC }), NOW)).toBeNull();
    expect(h.wheres).toHaveLength(0);
    expect(h.ceiling).not.toHaveBeenCalled();
  });

  it('is null when nothing matches, outside the ceiling, for another org\'s script, and for a grant that is no longer usable', async () => {
    h.queue = [[]];
    expect(await scriptRunNamedBy(row(), NOW)).toBeNull();
    h.queue = [[{ id: EXEC, proposalId: PROPOSAL }], [execution()]];
    h.ceiling.mockResolvedValue(ceiling({ permissionKeys: new Set(['devices:read']) }));
    expect(await scriptRunNamedBy(row(), NOW)).toBeNull();
    h.ceiling.mockResolvedValue(ceiling({ orgIds: new Set([ORG, 'other-org']) }));
    h.queue = [[{ id: EXEC, proposalId: PROPOSAL }], [execution({ orgId: 'other-org' })]];
    expect(await scriptRunNamedBy(row(), NOW)).toBeNull();
    h.ceiling.mockRejectedValue(new GrantInactiveError('g', 'paused'));
    h.queue = [[{ id: EXEC, proposalId: PROPOSAL }]];
    expect(await scriptRunNamedBy(row(), NOW)).toBeNull();
  });
});

describe('fireRunCheckIn with a timed check-in about a script', () => {
  const fire = (r: WispCheckInRow) => fireRunCheckIn(r, {
    currentRevisionId: 'rev', fireReason: 'due', evidence: null, runInstruction: r.instruction, post: { title: 'T', notice: 'N.' }, now: NOW,
  });

  it('admits the run with the script as its subject and its result as evidence', async () => {
    h.enqueue.mockResolvedValue({ runId: 'run-1' });
    // No admitted run, no post, the device exists, the execution lookup, the execution.
    h.queue = [[], [], [{ id: DEVICE }], [{ id: EXEC, proposalId: PROPOSAL }], [execution()]];
    expect(await fire(row())).toBe('running');
    expect(h.enqueue.mock.calls[0]![0].reason).toMatchObject({
      kind: 'check_in', subject: { kind: 'script_finished', id: EXEC }, evidence: { exitCode: 0, outputHead: expect.stringContaining('RESULT: 15 reports parsed') },
    });
  });

  it('admits as before when it names none', async () => {
    h.enqueue.mockResolvedValue({ runId: 'run-1' });
    h.queue = [[], [], [{ id: DEVICE }]];
    expect(await fire(row({ instruction: 'Check whether WS-01 rebooted.' }))).toBe('running');
    const { reason } = h.enqueue.mock.calls[0]![0];
    expect(reason.evidence).toBeNull();
    expect(reason).not.toHaveProperty('subject');
  });
});
