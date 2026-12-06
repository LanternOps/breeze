import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  admission: { admit: true, ground: 'alert', deviceId: 'dev-1' } as Record<string, unknown>,
  priorTicketWork: 0,
  filterContext: { category: 'Printers', categoryId: 'cat-1', priority: 'normal' } as Record<string, unknown> | null,
  resolveTicketWorkAdmission: vi.fn(),
  createAndEnqueueAgentRun: vi.fn(),
  loadTicketFilterContext: vi.fn(),
  priorActive: 0,
  prior: { ok: false, detail: 'none' } as Record<string, unknown>,
  pendingIntents: [] as string[],
  seed: '## Continuation\nseed',
  replyAt: new Date('2026-12-01T11:00:00Z') as Date | null,
  findTicketWorkPrior: vi.fn(),
  buildSeed: vi.fn(),
  pendingCardIdsOfRun: vi.fn(),
  replyCommentCreatedAt: vi.fn(),
  expireTicketWorkCards: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {},
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./ticketWorkAdmission', () => ({ resolveTicketWorkAdmission: h.resolveTicketWorkAdmission }));
vi.mock('./ticketWorkRunCounts', () => ({
  MAX_TICKET_WORK_RUNS_PER_TICKET: 3,
  ticketWorkRunCountQuery: vi.fn(async () => [{ total: h.priorTicketWork, active: h.priorActive }]),
}));
vi.mock('./ticketWorkContinuation', () => ({
  findTicketWorkPrior: h.findTicketWorkPrior,
  buildTicketWorkContinuationSeed: h.buildSeed,
  pendingCardIdsOfRun: h.pendingCardIdsOfRun,
  replyCommentCreatedAt: h.replyCommentCreatedAt,
}));
vi.mock('./ticketWorkCards', () => ({ expireTicketWorkCards: h.expireTicketWorkCards }));
vi.mock('../sentry', () => ({ captureException: h.captureException }));
vi.mock('./runService', () => ({ createAndEnqueueAgentRun: h.createAndEnqueueAgentRun }));
vi.mock('./ticketHelpdeskSubscriber', () => ({ loadTicketFilterContext: h.loadTicketFilterContext }));

import { diagnosisLineFor, launchTicketWorkRun } from './ticketWorkLauncher';
import { TICKET_WORK_DEFAULT_GOAL } from './ticketWorkProfile';

const ORG = 'org-1';
const T = 'ticket-1';
const DEV = 'dev-1';
const U = 'user-1';
const R = 'triage-run-1';

beforeEach(() => {
  vi.clearAllMocks();
  h.admission = { admit: true, ground: 'alert', deviceId: DEV };
  h.priorTicketWork = 0;
  h.filterContext = { category: 'Printers', categoryId: 'cat-1', priority: 'normal' };
  h.resolveTicketWorkAdmission.mockImplementation(async () => h.admission);
  h.loadTicketFilterContext.mockImplementation(async () => h.filterContext);
  h.createAndEnqueueAgentRun.mockResolvedValue({ created: true, run: { id: 'work-run-1' } });
  h.priorActive = 0;
  h.prior = { ok: false, detail: 'none' };
  h.pendingIntents = [];
  h.replyAt = new Date('2026-12-01T11:00:00Z');
  h.findTicketWorkPrior.mockImplementation(async () => h.prior);
  h.buildSeed.mockImplementation(async () => h.seed);
  h.pendingCardIdsOfRun.mockImplementation(async () => h.pendingIntents);
  h.replyCommentCreatedAt.mockImplementation(async () => h.replyAt);
  h.expireTicketWorkCards.mockResolvedValue([]);
});

describe('launchTicketWorkRun (#4176 W04)', () => {
  it('a refused admission launches nothing and says why', async () => {
    h.admission = { admit: false, reason: 'device_link_untrusted' };
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'triage', triageRunId: R, goal: 'Spooler stops' } }))
      .toEqual({ launched: false, reason: 'device_link_untrusted' });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it('attestedBy is passed for a technician only', async () => {
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } });
    expect(h.resolveTicketWorkAdmission).toHaveBeenLastCalledWith({ orgId: ORG, ticketId: T, attestedBy: U });
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'triage', triageRunId: R, goal: 'Spooler stops' } });
    expect(h.resolveTicketWorkAdmission).toHaveBeenLastCalledWith({ orgId: ORG, ticketId: T });
  });

  it('a triage trigger on a ticket with prior work launches nothing', async () => {
    h.priorTicketWork = 1;
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'triage', triageRunId: R, goal: 'Spooler stops' } }))
      .toEqual({ launched: false, reason: 'prior_work_exists', activeRun: false });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it('a technician press on a ticket with prior work still launches', async () => {
    h.priorTicketWork = 2;
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: true, runId: 'work-run-1' });
  });

  it('admits a technician press with the frozen ground, device, default goal and a per-press dedupe key, no ticket filters', async () => {
    h.admission = { admit: true, ground: 'technician_attestation', deviceId: DEV };
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } });
    const call = h.createAndEnqueueAgentRun.mock.calls[0]![0];
    expect(call).toMatchObject({
      orgId: ORG, kind: 'helpdesk', triggerKind: 'ticket', profile: 'ticket_work', ticketId: T, deviceId: DEV,
      dedupeKey: expect.stringMatching(/^ticket-work:tech:[0-9a-f-]{36}$/),
      triggerRef: { ticketId: T, deviceId: DEV, ground: 'technician_attestation', goal: TICKET_WORK_DEFAULT_GOAL, source: 'technician', requestedByUserId: U },
    });
    expect(call.ticketContext).toBeUndefined();
  });

  it('a triage trigger carries its goal, its run id, a deterministic dedupe key and the ticket filters', async () => {
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'triage', triageRunId: R, goal: '  Spooler stops  ' } });
    expect(h.createAndEnqueueAgentRun).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: `ticket-work:triage:${R}`,
      triggerRef: { ticketId: T, deviceId: DEV, ground: 'alert', goal: 'Spooler stops', source: 'triage', triageRunId: R },
      ticketContext: { category: 'Printers', categoryId: 'cat-1', priority: 'normal' },
    }));
  });

  it('a goal outside 5..500 falls back to the default goal', async () => {
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U, goal: 'abc' } });
    expect(h.createAndEnqueueAgentRun.mock.calls[0]![0].triggerRef.goal).toBe(TICKET_WORK_DEFAULT_GOAL);
  });

  it('a run-admission skip is the launch reason', async () => {
    h.createAndEnqueueAgentRun.mockResolvedValue({ created: false, skipped: 'ticket_work_run_active' });
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: false, reason: 'ticket_work_run_active' });
  });
});

const QUEUED = new Date('2026-12-01T10:00:00Z');
const R1 = 'prior-run-1';
const I1 = 'intent-1';
const CM = 'comment-1';
const priorOk = (o: Partial<{ chain: number; goal: string | null }> = {}) =>
  ({ ok: true, prior: { runId: R1, chain: o.chain ?? 0, queuedAt: QUEUED, goal: o.goal === undefined ? 'Find why the spooler stops' : o.goal } });

describe('continuation (#4176 W05)', () => {
  it('a requester reply with no prior run starts nothing', async () => {
    h.prior = { ok: false, detail: 'none' };
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'requester_reply', commentId: CM } }))
      .toEqual({ launched: false, reason: 'no_prior_work' });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it.each([
    ['other_device', 'no_prior_work'],
    ['not_settled', 'run_active'],
    ['chain_limit', 'ticket_run_ceiling'],
  ])('a requester reply whose prior check is %s is refused as %s', async (detail, reason) => {
    h.prior = { ok: false, detail };
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'requester_reply', commentId: CM } }))
      .toEqual({ launched: false, reason });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it('a requester reply written before the prior run was queued continues nothing', async () => {
    h.prior = priorOk();
    h.replyAt = new Date('2026-12-01T09:00:00Z');
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'requester_reply', commentId: CM } }))
      .toEqual({ launched: false, reason: 'reply_predates_run' });
    expect(h.replyCommentCreatedAt).toHaveBeenCalledWith({ orgId: ORG, ticketId: T, commentId: CM });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it('a requester reply whose comment is gone continues nothing', async () => {
    h.prior = priorOk();
    h.replyAt = null;
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'requester_reply', commentId: CM } }))
      .toEqual({ launched: false, reason: 'no_prior_work' });
  });

  it('a requester reply continues: seed, chain, the prior goal, the per-comment dedupe key, no attestation', async () => {
    h.prior = priorOk({ chain: 1 });
    h.pendingIntents = [I1];
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'requester_reply', commentId: CM } }))
      .toEqual({ launched: true, runId: 'work-run-1' });
    expect(h.resolveTicketWorkAdmission).toHaveBeenLastCalledWith({ orgId: ORG, ticketId: T });
    const call = h.createAndEnqueueAgentRun.mock.calls[0]![0];
    expect(call.dedupeKey).toBe(`ticket-work:reply:${CM}`);
    expect(call.triggerRef).toEqual({
      ticketId: T, deviceId: DEV, ground: 'alert', goal: 'Find why the spooler stops', source: 'requester_reply', commentId: CM,
      continuation: { fromRunId: R1, chain: 2, seed: h.seed },
    });
    expect(h.findTicketWorkPrior).toHaveBeenCalledWith({ orgId: ORG, ticketId: T, deviceId: DEV });
  });

  it('a technician continuation carries the seed and chain, then expires the prior run\'s pending cards', async () => {
    h.prior = priorOk();
    h.pendingIntents = [I1];
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } });
    expect(h.createAndEnqueueAgentRun.mock.calls[0]![0].triggerRef.continuation).toEqual({ fromRunId: R1, chain: 1, seed: h.seed });
    expect(h.pendingCardIdsOfRun).toHaveBeenCalledWith({ orgId: ORG, runId: R1 });
    expect(h.buildSeed).toHaveBeenCalledWith(priorOk().prior, { supersededIntentIds: [I1] });
    expect(h.expireTicketWorkCards).toHaveBeenCalledWith({ orgId: ORG, ticketId: T, cause: 'run_superseded', runIds: [R1] });
  });

  it('a technician\'s typed goal wins over the prior goal', async () => {
    h.prior = priorOk();
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U, goal: 'Check the driver version' } });
    expect(h.createAndEnqueueAgentRun.mock.calls[0]![0].triggerRef.goal).toBe('Check the driver version');
  });

  it('a prior goal that no longer validates falls back to the default goal', async () => {
    h.prior = priorOk({ goal: 'abc' });
    await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } });
    expect(h.createAndEnqueueAgentRun.mock.calls[0]![0].triggerRef.goal).toBe(TICKET_WORK_DEFAULT_GOAL);
  });

  it.each(['none', 'other_device'])('a technician press with prior check %s starts a fresh run with no seed', async (detail) => {
    h.prior = { ok: false, detail };
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: true, runId: 'work-run-1' });
    const ref = h.createAndEnqueueAgentRun.mock.calls[0]![0].triggerRef;
    expect(ref.continuation).toBeUndefined();
    expect(h.buildSeed).not.toHaveBeenCalled();
    expect(h.expireTicketWorkCards).not.toHaveBeenCalled();
  });

  it.each([
    ['not_settled', 'run_active'],
    ['chain_limit', 'ticket_run_ceiling'],
  ])('a technician press with prior check %s is refused as %s', async (detail, reason) => {
    h.prior = { ok: false, detail };
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: false, reason });
    expect(h.createAndEnqueueAgentRun).not.toHaveBeenCalled();
  });

  it('a refused continuation expires nothing', async () => {
    h.prior = priorOk();
    h.createAndEnqueueAgentRun.mockResolvedValue({ created: false, skipped: 'ticket_work_ceiling' });
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: false, reason: 'ticket_work_ceiling' });
    expect(h.expireTicketWorkCards).not.toHaveBeenCalled();
  });

  it('a failed expiry is captured and never undoes the admission', async () => {
    h.prior = priorOk();
    const boom = new Error('expire boom');
    h.expireTicketWorkCards.mockRejectedValue(boom);
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'technician', userId: U } }))
      .toEqual({ launched: true, runId: 'work-run-1' });
    expect(h.captureException).toHaveBeenCalledWith(boom);
  });

  it('a triage trigger never continues: prior work refuses, and says whether a run is active', async () => {
    h.priorTicketWork = 2;
    h.priorActive = 1;
    expect(await launchTicketWorkRun({ orgId: ORG, ticketId: T, trigger: { kind: 'triage', triageRunId: R, goal: 'Spooler stops' } }))
      .toEqual({ launched: false, reason: 'prior_work_exists', activeRun: true });
    expect(h.findTicketWorkPrior).not.toHaveBeenCalled();
  });
});

describe('diagnosisLineFor (#4176 W05)', () => {
  it('the triage note line says a continuation is running when one is', () => {
    expect(diagnosisLineFor({ launched: false, reason: 'prior_work_exists', activeRun: true }))
      .toBe('Device diagnosis is continuing in a separate run for this ticket.');
  });
  it('without an active run it keeps the Diagnose line', () => {
    expect(diagnosisLineFor({ launched: false, reason: 'prior_work_exists', activeRun: false }))
      .toMatch(/^No new device diagnosis ran automatically/);
  });
  it.each(['no_prior_work', 'reply_predates_run'])('%s has no line (a requester-reply refusal never reaches a triage note)', (reason) => {
    expect(diagnosisLineFor({ launched: false, reason: reason as never })).toBeNull();
  });
});

describe('diagnosisLineFor (#4176 W04)', () => {
  it.each([
    ['stage_disabled', null],
    ['agent_off', null],
    ['ticket_closed', null],
    ['device_link_untrusted', /^No device diagnosis ran: the linked device was chosen automatically and has not been confirmed by a technician\./],
    ['no_device', /^No device diagnosis ran: no device is linked to this ticket\./],
    ['ticket_work_ceiling', /limit of 3 diagnosis runs/],
    ['ticket_run_ceiling', /limit of 3 diagnosis runs/],
    ['run_active', /already in progress/],
    ['prior_work_exists', /^No new device diagnosis ran automatically/],
    ['maintenance_window', /^No device diagnosis ran this time \(maintenance_window\)\. Press Diagnose to try again\.$/],
    ['device_out_of_scope', /outside what the helpdesk agent may work on/],
    ['device_decommissioned', /outside what the helpdesk agent may work on/],
    ['no_ground', /^No device diagnosis ran: nothing ties the linked device to this ticket yet\./],
    ['ticket_work_run_active', /already in progress/],
    ['ticket_work_device_changed', /^No device diagnosis ran this time \(ticket_work_device_changed\)\./],
    ['bad<code>"x', /^No device diagnosis ran this time \(bad_code__x\)\. Press Diagnose to try again\.$/],
  ])('line for %s', (reason, expected) => {
    const line = diagnosisLineFor({ launched: false, reason: reason as never });
    if (expected === null) expect(line).toBeNull();
    else expect(line).toMatch(expected);
  });

  it('launched', () => {
    expect(diagnosisLineFor({ launched: true, runId: 'r' }))
      .toBe('Device diagnosis started on the linked device. Its findings will be added as a separate private note.');
  });
});
