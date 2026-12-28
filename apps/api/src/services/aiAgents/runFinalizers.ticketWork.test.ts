/**
 * AI-run helpdesk loop W04 (#4176) — `finalizeTicketWork`: a ticket_work run
 * must end with findings, and an `observed` claim needs a read this run ran.
 * Pure over the loop result; the DB is stubbed only so the module loads.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: {},
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));

import { finalizeTicketWork } from './runFinalizers';
import type { LoopResult, RunContext } from './runLoopTypes';

const ctx = (profile: string) => ({ run: { id: 'run-1', orgId: 'org-1', profile } }) as unknown as RunContext;
const result = (outcome: Record<string, unknown>) => ({ outcome }) as unknown as LoopResult;

describe('finalizeTicketWork (#4176 W04)', () => {
  it('is a no-op for every other profile', async () => {
    expect(await finalizeTicketWork(ctx('device_troubleshooting'), result({}))).toBeNull();
  });

  it('a ticket_work run with no findings is ticket_findings_missing', async () => {
    expect(await finalizeTicketWork(ctx('ticket_work'), result({}))).toBe('ticket_findings_missing');
  });

  it('downgrades, in place, an observed claim whose evidence tool the run never ran', async () => {
    const r = result({
      ticketWorkFindings: {
        summary: 's',
        checked: [],
        findings: [
          { claim: 'a', basis: 'observed', evidenceTool: 'get_device_health' },
          { claim: 'b', basis: 'observed', evidenceTool: 'search_logs' },
        ],
      },
      ticketWorkReadTools: ['get_device_health'],
    });
    expect(await finalizeTicketWork(ctx('ticket_work'), r)).toBeNull();
    expect((r.outcome.ticketWorkFindings!.findings).map((f) => f.basis)).toEqual(['observed', 'inferred']);
  });

  it('with no recorded reads, every observed claim becomes inferred', async () => {
    const r = result({ ticketWorkFindings: { summary: 's', checked: [], findings: [{ claim: 'a', basis: 'observed', evidenceTool: 'get_device_health' }] } });
    await finalizeTicketWork(ctx('ticket_work'), r);
    expect(r.outcome.ticketWorkFindings!.findings[0]!.basis).toBe('inferred');
  });
});
