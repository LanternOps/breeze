import { describe, expect, it } from 'vitest';
import { AI_AGENT_LIMIT_DEFAULTS } from '@breeze/shared';
import {
  TICKET_WORK_MODE_PROMPT,
  applyFindingsEvidence,
  isInTicketWorkFloor,
  isTicketWorkProfile,
  ticketWorkLimits,
  ticketWorkPromptContextFromTriggerRef,
  ticketWorkToolAllowlist,
} from './ticketWorkProfile';
import { TROUBLESHOOT_READ_TOOLS } from './troubleshootProfile';

describe('ticket_work profile (#4176 W04)', () => {
  it('floor: the nine reads, then proposable tools the agent allows (entries kept as written), then the outcome tool', () => {
    expect(ticketWorkToolAllowlist(['execute_command', 'run_script:run', 'manage_tickets'])).toEqual([
      ...TROUBLESHOOT_READ_TOOLS, 'execute_command', 'run_script:run', 'submit_ticket_findings']);
    expect(ticketWorkToolAllowlist([])).toEqual([...TROUBLESHOOT_READ_TOOLS, 'submit_ticket_findings']);
  });

  it('never admits a ticket-write, reply or draft tool, whatever the agent allows', () => {
    const floor = ticketWorkToolAllowlist(['manage_tickets', 'manage_tickets:comment', 'manage_tickets:draft', 'send_email']);
    expect(floor.some((t) => t.startsWith('manage_tickets'))).toBe(false);
    expect(floor).not.toContain('send_email');
    expect(isInTicketWorkFloor('manage_tickets', ['manage_tickets'])).toBe(false);
    expect(isInTicketWorkFloor('run_script', ['run_script:run'])).toBe(true);
    expect(isInTicketWorkFloor('get_device_health', [])).toBe(true);
  });

  it('limits pin 30 turns, 100 cents, 3 actions', () => {
    expect(ticketWorkLimits(AI_AGENT_LIMIT_DEFAULTS)).toMatchObject({ maxTurnsPerRun: 30, maxBudgetCentsPerRun: 100, maxActionsPerRun: 3 });
  });

  it('isTicketWorkProfile', () => {
    expect(isTicketWorkProfile({ profile: 'ticket_work' })).toBe(true);
    expect(isTicketWorkProfile({ profile: 'device_troubleshooting' })).toBe(false);
  });

  it('downgrades an observed claim whose tool the run never called', () => {
    const r = applyFindingsEvidence({ summary: 's', checked: [], findings: [
      { claim: 'a', basis: 'observed', evidenceTool: 'get_device_health' },
      { claim: 'b', basis: 'observed', evidenceTool: 'search_logs' },
      { claim: 'c', basis: 'observed' },
      { claim: 'd', basis: 'inferred' }] }, ['get_device_health']);
    expect(r.findings.findings.map((f) => f.basis)).toEqual(['observed', 'inferred', 'inferred', 'inferred']);
    expect(r.findings.findings[1]).toEqual({ claim: 'b', basis: 'inferred' });
    expect(r.downgraded).toBe(2);
  });

  it('trigger ref: a goal outside 5..500 or a malformed continuation is dropped', () => {
    expect(ticketWorkPromptContextFromTriggerRef({ goal: 'abc', source: 'triage' })).toBeNull();
    expect(ticketWorkPromptContextFromTriggerRef({ goal: 'x'.repeat(501), source: 'triage' })).toBeNull();
    expect(ticketWorkPromptContextFromTriggerRef({ goal: 'Printer stops', source: 'nobody' })).toBeNull();
    expect(ticketWorkPromptContextFromTriggerRef(null)).toBeNull();
    expect(ticketWorkPromptContextFromTriggerRef({ goal: 'Printer stops', source: 'technician', continuation: { fromRunId: '', chain: 1, seed: 'x' } }))
      .toEqual({ goal: 'Printer stops', source: 'technician', continuation: null });
    expect(ticketWorkPromptContextFromTriggerRef({ goal: 'Printer stops', source: 'requester_reply', continuation: { fromRunId: 'r', chain: 1, seed: 'x' } }))
      .toEqual({ goal: 'Printer stops', source: 'requester_reply', continuation: { fromRunId: 'r', chain: 1, seed: 'x' } });
  });

  it('the mode prompt is fixed text naming the outcome tool and the fence', () => {
    expect(TICKET_WORK_MODE_PROMPT).toMatch(/^## Mode: ticket diagnosis\n/);
    expect(TICKET_WORK_MODE_PROMPT).toContain('submit_ticket_findings exactly once');
    expect(TICKET_WORK_MODE_PROMPT).toContain('<untrusted_data>');
  });
});
