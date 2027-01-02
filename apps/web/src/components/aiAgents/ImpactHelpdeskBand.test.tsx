import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAgentApprovalMeasureRow, AiAgentDraftOutcomeRow, AiAgentImpactHelpdeskDto } from '@breeze/shared';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }] }),
}));

const { fetchWithAuth } = await import('../../stores/auth');
const { default: ImpactHelpdeskBand } = await import('./ImpactHelpdeskBand');

const fetchMock = vi.mocked(fetchWithAuth);

function draftRow(overrides: Partial<AiAgentDraftOutcomeRow> = {}): AiAgentDraftOutcomeRow {
  return {
    orgId: 'org-1', agentId: 'agent-1', agentName: 'Front desk', replyClass: 'info_request',
    sentUnedited: 6, sentEdited: 2, discarded: 2, superseded: 1, pending: 3,
    acceptanceRate: 0.6, medianEditSimilarity: 0.81,
    ...overrides,
  };
}

function approvalRow(overrides: Partial<AiAgentApprovalMeasureRow> = {}): AiAgentApprovalMeasureRow {
  return {
    orgId: 'org-1', agentId: 'agent-1', agentName: 'Front desk', profile: 'triage',
    ticketLinkedRuns: 4, ticketsWithRuns: 3, cards: 6, cardsPerRun: 1.5, cardsPerTicket: 2,
    decidedByPerson: 4, medianMinutesToDecision: 30, p90MinutesToDecision: 57,
    expiredUndecided: 1, pendingNow: 1,
    ...overrides,
  };
}

function dto(overrides: Partial<AiAgentImpactHelpdeskDto> = {}): AiAgentImpactHelpdeskDto {
  return {
    schemaVersion: 1, window: 30, from: '2026-11-02', through: '2026-12-01', omitted: null,
    draftOutcomes: [draftRow()], draftOutcomesTruncated: false,
    approvals: [approvalRow()], approvalsTruncated: false,
    ...overrides,
  };
}

function mockHelpdesk(body: AiAgentImpactHelpdeskDto) {
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ data: body }) } as unknown as Response);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ImpactHelpdeskBand', () => {
  it('fetches the helpdesk read for the chosen window', async () => {
    mockHelpdesk(dto());
    render(<ImpactHelpdeskBand window={30} />);
    await screen.findByTestId('ai-impact-helpdesk-band');
    expect(fetchMock).toHaveBeenCalledWith('/ai/agents/impact/helpdesk?window=30');
  });

  it('renders one draft row per class with the class label and acceptance percentage', async () => {
    mockHelpdesk(dto());
    render(<ImpactHelpdeskBand window={30} />);
    const rows = await screen.findAllByTestId('ai-impact-helpdesk-draft-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('60');
    expect(rows[0]!.textContent).toContain('Asks for information');
    expect(rows[0]!.textContent).toContain('Front desk');
  });

  it('renders the approval row with cards per ticket and minutes to a decision', async () => {
    mockHelpdesk(dto());
    render(<ImpactHelpdeskBand window={30} />);
    const row = await screen.findByTestId('ai-impact-helpdesk-approval-row');
    expect(row.textContent).toContain('2');
    expect(row.textContent).toContain('30');
  });

  it('names the kind of work of an approval row in words', async () => {
    mockHelpdesk(dto({ approvals: [approvalRow(), approvalRow({ profile: 'ticket_work' })] }));
    render(<ImpactHelpdeskBand window={30} />);
    const rows = await screen.findAllByTestId('ai-impact-helpdesk-approval-row');
    expect(rows[0]).toHaveTextContent('Ticket triage');
    expect(rows[1]).toHaveTextContent('Ticket work');
    expect(rows[1]).not.toHaveTextContent('ticket_work');
  });

  it('shows the site-restricted state, not an empty table', async () => {
    mockHelpdesk(dto({ omitted: 'site_restricted', draftOutcomes: [], approvals: [] }));
    render(<ImpactHelpdeskBand window={30} />);
    expect(await screen.findByTestId('ai-impact-helpdesk-omitted')).toHaveTextContent(/limited to some sites/);
    expect(screen.queryByTestId('ai-impact-helpdesk-empty')).toBeNull();
    expect(screen.queryByTestId('ai-impact-helpdesk-draft-row')).toBeNull();
  });

  it('shows the empty state when both lists are empty', async () => {
    mockHelpdesk(dto({ draftOutcomes: [], approvals: [] }));
    render(<ImpactHelpdeskBand window={30} />);
    expect(await screen.findByTestId('ai-impact-helpdesk-empty')).toBeInTheDocument();
  });

  it('shows the truncation note', async () => {
    mockHelpdesk(dto({ draftOutcomesTruncated: true }));
    render(<ImpactHelpdeskBand window={30} />);
    expect(await screen.findByTestId('ai-impact-helpdesk-truncated')).toBeInTheDocument();
  });

  it('falls back to the generic agent name when agentName is null', async () => {
    mockHelpdesk(dto({ draftOutcomes: [draftRow({ agentId: null, agentName: null })], approvals: [] }));
    render(<ImpactHelpdeskBand window={30} />);
    expect(await screen.findByTestId('ai-impact-helpdesk-draft-row')).toHaveTextContent('Helpdesk agent');
  });

  it('says a rate does not apply, not 0%, when no draft was decided', async () => {
    mockHelpdesk(dto({ draftOutcomes: [draftRow({ acceptanceRate: null, sentUnedited: 0, sentEdited: 0, discarded: 0 })] }));
    render(<ImpactHelpdeskBand window={30} />);
    const row = await screen.findByTestId('ai-impact-helpdesk-draft-row');
    expect(row.textContent).not.toContain('0%');
    expect(row.textContent).toContain('—Not applicable');
  });

  it('says cards per ticket and time to decide do not apply without a ticket or a decision, and keeps a zero', async () => {
    mockHelpdesk(dto({ approvals: [
      approvalRow({ cardsPerTicket: null, medianMinutesToDecision: null, expiredUndecided: 7 }),
      approvalRow({ agentId: 'agent-2', cardsPerTicket: 0, medianMinutesToDecision: 0, expiredUndecided: 7 }),
    ] }));
    render(<ImpactHelpdeskBand window={30} />);
    const cells = (await screen.findAllByTestId('ai-impact-helpdesk-approval-row'))
      .map((r) => [...r.querySelectorAll('td')].slice(2).map((cell) => cell.textContent));
    expect(cells).toEqual([['—Not applicable', '—Not applicable', '7'], ['0', '0', '7']]);
  });

  it('shows an error, not an empty band, when the read fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({}) } as unknown as Response);
    render(<ImpactHelpdeskBand window={30} />);
    expect(await screen.findByTestId('ai-impact-helpdesk-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-impact-helpdesk-empty')).toBeNull();
  });

  it('names and links the organization of each row, in both tables', async () => {
    mockHelpdesk(dto({
      draftOutcomes: [draftRow(), draftRow({ orgId: 'org-2' })],
      approvals: [approvalRow(), approvalRow({ orgId: 'org-2' })],
    }));
    render(<ImpactHelpdeskBand window={30} />);
    for (const id of ['ai-impact-helpdesk-draft-row', 'ai-impact-helpdesk-approval-row']) {
      const rows = await screen.findAllByTestId(id);
      expect(rows.map((row) => row.querySelector('a')?.textContent)).toEqual(['Northwind', 'Contoso']);
      expect(rows[1]!.querySelector('a')).toHaveAttribute('href', '/organizations/org-2');
    }
  });

  it('says so when the organization of a row is not in the list', async () => {
    mockHelpdesk(dto({ draftOutcomes: [draftRow({ orgId: 'org-9' })], approvals: [] }));
    render(<ImpactHelpdeskBand window={30} />);
    const row = await screen.findByTestId('ai-impact-helpdesk-draft-row');
    expect(row.querySelector('td')!.textContent).toBe('Unknown organization');
  });
});
