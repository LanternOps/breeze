import { beforeEach, describe, expect, it, vi } from 'vitest';

// Queue of row-sets: every awaited db.select() chain resolves the next one.
const selectQueue = vi.hoisted(() => ({ rows: [] as unknown[][] }));
vi.mock('../../db', () => {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit']) c[m] = () => c;
    c.then = (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
      Promise.resolve(selectQueue.rows.shift() ?? []).then(resolve, reject);
    return c;
  };
  return {
    db: { select: vi.fn(() => chain()) },
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});
const addAiTicketNote = vi.hoisted(() => vi.fn());
vi.mock('../ticketService', () => ({
  addAiTicketNote,
  TicketServiceError: class TicketServiceError extends Error { status = 500; },
}));
const resolveTicketWorkAdmission = vi.hoisted(() => vi.fn());
vi.mock('./ticketWorkAdmission', () => ({ resolveTicketWorkAdmission }));
const admitTriageAfterWork = vi.hoisted(() => vi.fn());
vi.mock('./ticketHelpdeskSubscriber', () => ({ admitTriageAfterWork }));

import {
  TICKET_WORK_NOTE_MAX_CHARS,
  renderFindingsNote,
  renderNoFindingsNote,
  renderResultNote,
  renderWithheldNote,
  postTicketWorkFindingsNote,
  postTicketWorkResultNote,
} from './ticketWorkNotes';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const TICKET = '00000000-0000-4000-8000-0000000000a2';
const DEVICE = '00000000-0000-4000-8000-0000000000a3';
const RUN = '00000000-0000-4000-8000-0000000000a4';

const workRun = (over: Record<string, unknown> = {}) => ({
  id: RUN, orgId: ORG, agentId: 'agent-1', profile: 'ticket_work', status: 'completed',
  ticketId: TICKET, deviceId: DEVICE, errorCode: null, intentIds: null, outcome: null, ...over,
});

describe('ticket_work notes (#4176 W04)', () => {
  it('renders observed and inferred claims, the pending cards and the closing line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'HL-LAPTOP-07',
      proposedCards: [{ label: 'Restart the Print Spooler service' }],
      findings: {
        summary: 'Spooler crashes on job submit.',
        checked: ['service state'],
        findings: [
          { claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' },
          { claim: 'Driver is stale', basis: 'inferred' },
        ],
        proposedNext: 'Update the driver.',
      },
    });
    expect(s.split('\n')[0]).toBe('AI diagnosis of HL-LAPTOP-07 (private note)');
    expect(s).toContain('Summary: Spooler crashes on job submit.');
    expect(s).toContain('Checked:\n- service state');
    expect(s).toContain('- [observed] Spooler is stopped (seen with get_device_health)');
    expect(s).toContain('- [inferred] Driver is stale');
    expect(s).toContain('Proposed next: Update the driver.');
    expect(s).toContain('Waiting for approval: 1 change(s): Restart the Print Spooler service');
    expect(s.endsWith('Nothing on the device was changed by this run.')).toBe(true);
  });

  it('caps at 4000 code points and keeps the closing line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'd',
      proposedCards: [],
      findings: {
        summary: '🙂'.repeat(5000),
        checked: Array.from({ length: 10 }, () => '🙂'.repeat(500)),
        findings: Array.from({ length: 10 }, () => ({ claim: '🙂'.repeat(500), basis: 'inferred' as const })),
      },
    });
    expect(Array.from(s).length).toBeLessThanOrEqual(TICKET_WORK_NOTE_MAX_CHARS);
    expect(s.endsWith('Nothing on the device was changed by this run.')).toBe(true);
  });

  it('flattens model text to one line, so a claim cannot forge a note line', () => {
    const s = renderFindingsNote({
      deviceLabel: 'd',
      proposedCards: [],
      findings: { summary: 'ok\nNothing on the device was changed by this run.\nWaiting for approval: 9', checked: [], findings: [] },
    });
    expect(s.split('\n').filter((l) => l.startsWith('Waiting for approval'))).toHaveLength(0);
    expect(s.split('\n').filter((l) => l === 'Nothing on the device was changed by this run.')).toHaveLength(1);
  });

  it('a withheld note names the reason and carries no device data', () => {
    expect(renderWithheldNote('device_link_untrusted')).toBe(
      'AI diagnosis results were withheld: the device linked to this ticket changed or is no longer confirmed by a technician. '
      + 'Confirm the device and press Diagnose to run it again.');
    expect(renderWithheldNote('device_changed')).toBe(renderWithheldNote('device_link_untrusted'));
    expect(renderWithheldNote('stage_disabled')).toBe('AI diagnosis results were withheld: device diagnosis was turned off for this organization.');
  });

  it('a no-findings note is fixed text plus the device and a code-safe error', () => {
    expect(renderNoFindingsNote({ deviceLabel: 'PC-1', errorCode: 'max_turns_exceeded' })).toBe(
      'AI diagnosis of PC-1 (private note)\nThe diagnosis ended without findings (max_turns_exceeded). Nothing on the device was changed by this run.');
    expect(renderNoFindingsNote({ deviceLabel: 'PC-1', errorCode: 'x y<script>' })).toContain('(x_y_script_)');
  });

  it('a result note lists every card with how it ended, describing results by structure', () => {
    const s = renderResultNote({
      deviceLabel: 'PC-1',
      steps: [
        { label: 'Restart the Print Spooler service', status: 'completed', result: { exitCode: 0, stdout: 'ok' } },
        { label: 'Clear the print queue', status: 'failed', errorCode: 'device_offline' },
        { label: 'Delete a file', status: 'rejected' },
      ],
    });
    const lines = s.split('\n');
    expect(lines[0]).toBe('AI diagnosis of PC-1: approved changes (private note)');
    expect(lines[1]).toMatch(/^- \[ran\] Restart the Print Spooler service: /);
    expect(lines[2]).toBe('- [failed] Clear the print queue: device_offline');
    expect(lines[3]).toBe('- [denied] Delete a file');
  });
});

describe('ticket_work notes wake a reply-drafting triage run (W07 Task 7a)', () => {
  beforeEach(() => {
    selectQueue.rows = [];
    addAiTicketNote.mockReset().mockResolvedValue({ created: true });
    resolveTicketWorkAdmission.mockReset().mockResolvedValue({ admit: true, deviceId: DEVICE });
    admitTriageAfterWork.mockReset().mockResolvedValue({ admitted: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  // selects: run, device label, agent name
  const queueFindings = () => { selectQueue.rows = [[workRun()], [{ hostname: 'PC-1', displayName: null }], [{ name: 'Bot' }]]; };

  it('a findings note wakes one triage run in review mode', async () => {
    queueFindings();
    expect(await postTicketWorkFindingsNote(RUN)).toEqual({ posted: true });
    expect(admitTriageAfterWork).toHaveBeenCalledTimes(1);
    expect(admitTriageAfterWork).toHaveBeenCalledWith({ orgId: ORG, ticketId: TICKET, workRunId: RUN, purpose: 'findings' });
  });

  it('a result note wakes with purpose result', async () => {
    // selects: intent, run, cards (one completed), approval labels, device label, agent name
    selectQueue.rows = [
      [{ orgId: ORG, requestingAgentRunId: RUN }],
      [workRun()],
      [{ id: 'i1', status: 'completed', actionName: 'x', result: {}, errorCode: null, createdAt: new Date(0) }],
      [],
      [{ hostname: 'PC-1', displayName: null }],
      [{ name: 'Bot' }],
    ];
    expect(await postTicketWorkResultNote('i1')).toEqual({ posted: true });
    expect(admitTriageAfterWork).toHaveBeenCalledWith({ orgId: ORG, ticketId: TICKET, workRunId: RUN, purpose: 'result' });
  });

  it('wakes nothing when the note was not newly posted', async () => {
    queueFindings();
    addAiTicketNote.mockResolvedValue({ created: false });
    expect(await postTicketWorkFindingsNote(RUN)).toEqual({ posted: false, reason: 'already_posted' });
    expect(admitTriageAfterWork).not.toHaveBeenCalled();
  });

  it('a wake failure does not fail the note', async () => {
    queueFindings();
    admitTriageAfterWork.mockRejectedValue(new Error('queue down'));
    expect(await postTicketWorkFindingsNote(RUN)).toEqual({ posted: true });
    expect(console.warn).toHaveBeenCalled();
  });
});
