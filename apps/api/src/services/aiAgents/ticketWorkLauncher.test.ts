import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  admission: { admit: true, ground: 'alert', deviceId: 'dev-1' } as Record<string, unknown>,
  priorTicketWork: 0,
  filterContext: { category: 'Printers', categoryId: 'cat-1', priority: 'normal' } as Record<string, unknown> | null,
  resolveTicketWorkAdmission: vi.fn(),
  createAndEnqueueAgentRun: vi.fn(),
  loadTicketFilterContext: vi.fn(),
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
  ticketWorkRunCountQuery: vi.fn(async () => [{ total: h.priorTicketWork, active: 0 }]),
}));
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
      .toEqual({ launched: false, reason: 'prior_work_exists' });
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
