/**
 * AI-run helpdesk loop W04 (#4176) — `finalizeTicketTriage` starts a
 * ticket_work run when the proposal says diagnosis is warranted, before the
 * note is written, and passes the note its fixed diagnosis line. A launch
 * that throws never fails the triage run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  persistTicketTriage: vi.fn(),
  launchTicketWorkRun: vi.fn(),
  captureException: vi.fn(),
  order: [] as string[],
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => {
      const builder: Record<string, unknown> = {
        from: vi.fn(() => builder),
        where: vi.fn(() => builder),
        limit: vi.fn(() => Promise.resolve([{ status: 'running' }])),
      };
      return builder;
    }),
  },
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./ticketTriageFindings', () => ({ persistTicketTriage: h.persistTicketTriage }));
vi.mock('./ticketWorkLauncher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ticketWorkLauncher')>()),
  launchTicketWorkRun: h.launchTicketWorkRun,
}));
vi.mock('../sentry', () => ({ captureException: h.captureException }));

import { finalizeTicketTriage, TRIAGE_LAUNCH_FAILED_LINE } from './runFinalizers';
import type { LoopResult, RunContext } from './runLoopTypes';

const ctx = {
  run: {
    id: 'triage-run-1', orgId: 'org-1', agentId: 'agent-1', profile: 'triage', triggerKind: 'ticket', ticketId: 'ticket-1',
    policySnapshot: { effective: { limits: { maxActionsPerRun: 3 } } },
  },
} as unknown as RunContext;

const resultWith = (deviceWork?: { warranted: boolean; goal?: string }) => ({
  outcome: { ticketProposal: { version: 2, summary: 'Printer offline.', ...(deviceWork ? { deviceWork } : {}) } },
  intentIds: [] as string[],
  agentAuth: {},
}) as unknown as LoopResult;

beforeEach(() => {
  vi.clearAllMocks();
  h.order = [];
  h.persistTicketTriage.mockImplementation(async () => {
    h.order.push('persist');
    return { intentIds: [], approvedIntentIds: [], autonomous: false, skipped: [] };
  });
  h.launchTicketWorkRun.mockImplementation(async () => {
    h.order.push('launch');
    return { launched: false, reason: 'device_link_untrusted' };
  });
});

describe('finalizeTicketTriage → ticket_work (#4176 W04)', () => {
  it('deviceWork.warranted launches before the note and appends the line', async () => {
    expect(await finalizeTicketTriage(ctx, resultWith({ warranted: true, goal: 'Spooler stops' }))).toBeNull();
    expect(h.order).toEqual(['launch', 'persist']);
    expect(h.launchTicketWorkRun).toHaveBeenCalledWith({
      orgId: 'org-1', ticketId: 'ticket-1', trigger: { kind: 'triage', triageRunId: 'triage-run-1', goal: 'Spooler stops' },
    });
    expect(h.persistTicketTriage).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(),
      { diagnosisLine: expect.stringMatching(/^No device diagnosis ran/) });
  });

  it('a launch that throws never fails the triage run; the note says diagnosis did not start', async () => {
    h.launchTicketWorkRun.mockRejectedValue(new Error('boom'));
    expect(await finalizeTicketTriage(ctx, resultWith({ warranted: true, goal: 'Spooler stops' }))).toBeNull();
    expect(h.persistTicketTriage).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(),
      { diagnosisLine: TRIAGE_LAUNCH_FAILED_LINE });
    expect(h.captureException).toHaveBeenCalled();
  });

  it.each([
    ['no deviceWork', undefined],
    ['warranted false', { warranted: false }],
    ['warranted with no goal', { warranted: true }],
  ])('%s launches nothing and adds no line', async (_n, deviceWork) => {
    await finalizeTicketTriage(ctx, resultWith(deviceWork));
    expect(h.launchTicketWorkRun).not.toHaveBeenCalled();
    expect(h.persistTicketTriage.mock.calls[0]![3]).toBeUndefined();
  });
});
