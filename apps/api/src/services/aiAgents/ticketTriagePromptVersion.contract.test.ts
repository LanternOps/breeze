import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildAgentRunSystemPrompt,
  buildTriageTaskPrompt,
  type AgentRunPromptContext,
} from './runnerPrompt';
import { TICKET_TRIAGE_PROMPT_SHA256, TICKET_TRIAGE_PROMPT_VERSION } from './ticketTriagePromptVersion';

// Fixed, deterministic canonical context: no clocks, no random ids.
const CANONICAL_TRIAGE_CTX: AgentRunPromptContext = {
  agent: { name: 'Helpdesk Bot', kind: 'helpdesk' },
  run: { id: 'run-canonical', mode: 'shadow', triggerKind: 'ticket' },
  device: null,
  alert: null,
  ticket: {
    subject: 'Printer not working',
    description: 'The office printer shows an error light.',
    status: 'open',
    priority: 'high',
    category: 'hardware',
    tags: ['printer', 'hardware'],
    dueDate: '2026-09-01T00:00:00.000Z',
    comments: [
      { authorRole: 'requester', content: 'Still broken after reboot.', createdAt: '2026-08-27T12:00:00.000Z' },
      // triage-3 (#14028): a contact copied on the ticket is a participant.
      { authorRole: 'participant', content: 'Same on my PC.', createdAt: '2026-08-27T12:05:00.000Z' },
    ],
    linkedDevice: null,
    similarResolvedTickets: [],
    truncated: false,
  },
  anomaly: null,
  instructions: null,
  profile: 'triage',
  correlationGroup: null,
  sweep: null,
  narrative: null,
  design: null,
};

describe('triage prompt version contract', () => {
  it('pins the rendered triage prompt to TICKET_TRIAGE_PROMPT_SHA256', () => {
    const rendered =
      buildAgentRunSystemPrompt(CANONICAL_TRIAGE_CTX) + buildTriageTaskPrompt(CANONICAL_TRIAGE_CTX);
    const actual = createHash('sha256').update(rendered).digest('hex');
    expect(
      actual,
      `The triage prompt text changed. Bump TICKET_TRIAGE_PROMPT_VERSION (currently "${TICKET_TRIAGE_PROMPT_VERSION}") `
        + 'and set TICKET_TRIAGE_PROMPT_SHA256 to the new hash in ticketTriagePromptVersion.ts.',
    ).toBe(TICKET_TRIAGE_PROMPT_SHA256);
  });
});
