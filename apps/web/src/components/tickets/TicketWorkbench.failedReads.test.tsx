import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// What the ticket says when the lists and the AI help beside it could not be read.
const fetchWithAuth = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Response>>());
const PERMISSIONS = [['tickets', 'write'], ['devices', 'read'], ['users', 'read'], ['organizations', 'read']].map(([resource, action]) => ({ resource, action }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) =>
    selector({ user: { id: 'u-1', name: 'Test Agent', permissions: PERMISSIONS }, tokens: null }),
  { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) }),
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: vi.fn() }) }));
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()),
  fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import TicketWorkbench from './TicketWorkbench';

const TICKET = {
  id: 'tk-1', internalNumber: 'T-2026-0001', subject: 'Printer is down', status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Example Dental', deviceId: null, deviceHostname: null, assignedTo: 'u-2', assigneeName: 'Robin Example',
  categoryId: 'cat-1', dueDate: null, tags: [], slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:00:00.000Z', description: null, submittedBy: null, submitterName: 'Pat', submitterEmail: null,
  pendingReason: null, resolutionNote: null, resolvedAt: null, comments: [], alertLinks: [],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const TRIAGE = '/tickets/tk-1/triage-suggestion';
const DRAFTS = '/tickets/tk-1/ai-drafts';
const PROPOSAL = '/tickets/tk-1/ai-proposal';
const WORK = '/tickets/tk-1/ai-work';
const SUGGESTION = { id: 's-1', categoryId: null, categoryName: null, priority: 'high', confidence: 0.9, reasons: [] };
const GOOD: Record<string, () => Response> = {
  '/tickets/tk-1': () => json({ data: TICKET }),
  '/users': () => json({ data: [{ id: 'u-1', name: 'Test Agent', email: 'a@example.com' }, { id: 'u-2', name: 'Robin Example', email: 'r@example.com' }] }),
  [TRIAGE]: () => json({ enabled: true, suggestion: SUGGESTION }),
  [DRAFTS]: () => json({ data: [] }),
  [PROPOSAL]: () => json({ data: null }),
  [WORK]: () => json({ data: [] }),
};
let broken: Record<string, () => Response | Promise<Response>>;
const reads = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => url === path).length;
const FAULTS: Array<[string, () => Response | Promise<Response>]> = [
  ['500', () => json({ error: 'boom' }, 500)],
  ['no JSON', () => new Response('<!doctype html>', { status: 200 })],
  ['no answer', () => Promise.reject(new Error('network down'))],
];

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  broken = {};
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url) => (broken[url] ?? GOOD[url] ?? (() => json({ error: 'not found' }, 404)))());
});
afterEach(() => vi.restoreAllMocks());

const settle = () => waitFor(() => { for (const path of [TRIAGE, DRAFTS, PROPOSAL, WORK]) expect(reads(path)).toBe(1); });
const failures = () => screen.queryAllByTestId(/^ticket-(ai-read|work|workbench-assignees|workbench-categories)-failed$/);

describe('TicketWorkbench — reads beside the ticket that failed', () => {
  it.each(FAULTS)('AI help (%s): one line, and Retry reads what failed', async (_name, fault) => {
    broken = { [TRIAGE]: fault, [PROPOSAL]: fault };
    render(<TicketWorkbench ticketId="tk-1" />);
    const notice = await screen.findByTestId('ticket-ai-read-failed');
    expect(notice).toHaveTextContent('Whether the AI has a suggested triage or a draft for this ticket could not be read.');
    await settle();
    const retry = within(notice).getByRole('button', { name: 'Retry' });
    await userEvent.click(retry);
    await waitFor(() => expect(reads(TRIAGE)).toBe(2));
    await waitFor(() => expect(retry).not.toHaveAttribute('aria-disabled'));
    expect(retry).toHaveFocus();

    broken = {};
    await userEvent.click(retry);
    expect(await screen.findByTestId('ticket-triage-suggestion')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('ticket-ai-read-failed')).toBeNull());
    expect(document.body).not.toHaveFocus();
    expect(reads(DRAFTS)).toBe(1);
  });

  it.each(FAULTS)('AI diagnosis (%s): said, and Retry brings the button back', async (_name, fault) => {
    broken = { [WORK]: fault };
    render(<TicketWorkbench ticketId="tk-1" />);
    const notice = await screen.findByTestId('ticket-work-failed');
    expect(notice).toHaveTextContent('The AI diagnosis of this ticket could not be read.');
    broken = {};
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ticket-work-diagnose')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-work-failed')).toBeNull();
    expect(document.body).not.toHaveFocus();
  });

  it.each(FAULTS)('people (%s): the assignee stays, with why it cannot be changed, and Retry brings the menu', async (_name, fault) => {
    broken = { '/users': fault };
    render(<TicketWorkbench ticketId="tk-1" />);
    const notice = await screen.findByTestId('ticket-workbench-assignees-failed');
    expect(notice).toHaveTextContent('The list of people could not be read, so nobody else can be chosen now.');
    expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Robin Example');
    broken = {};
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ticket-workbench-assignee')).toHaveValue('u-2');
    expect(screen.queryByTestId('ticket-workbench-assignees-failed')).toBeNull();
    expect(document.body).not.toHaveFocus();
  });

  it('lists of the host: each says so, and its Retry asks the host', async () => {
    const again = { assignees: vi.fn(async () => undefined), categories: vi.fn(async () => undefined) };
    const view = render(<TicketWorkbench ticketId="tk-1" assignees={null} categories={[]} readListAgain={again} />);
    expect(await screen.findByTestId('ticket-workbench-assignees-failed')).toBeInTheDocument();
    const notice = screen.getByTestId('ticket-workbench-categories-failed');
    expect(notice).toHaveTextContent('The categories could not be read, so the category cannot be changed now.');
    expect(screen.getByTestId('ticket-workbench-category-value')).toBeInTheDocument();
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(again.categories).toHaveBeenCalledTimes(1);
    expect(again.assignees).not.toHaveBeenCalled();
    expect(reads('/users')).toBe(0);
    view.rerender(<TicketWorkbench ticketId="tk-1" assignees={null} categories={[{ id: 'cat-1', name: 'Hardware' }]} readListAgain={{ assignees: again.assignees }} />);
    expect(screen.getByTestId('ticket-workbench-category')).toHaveValue('cat-1');
    expect(screen.queryByTestId('ticket-workbench-categories-failed')).toBeNull();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('a late failure of an earlier read does not speak over the newer one', async () => {
    let failLate!: () => void;
    let asked = 0;
    broken = { [DRAFTS]: () => (++asked === 1
      ? new Promise<Response>((_resolve, reject) => { failLate = () => reject(new Error('timeout')); })
      : json({ data: [] })) };
    const view = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);
    await settle();
    broken['/tickets/tk-1'] = () => json({ data: { ...TICKET, subject: 'Printer is still down' } });
    view.rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);
    await waitFor(() => expect(reads(DRAFTS)).toBe(2));
    failLate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(failures()).toEqual([]);
  });

  it('a Retry that finds no category leaves the row and the focus in it', async () => {
    const again = vi.fn(async () => undefined);
    const view = render(<TicketWorkbench ticketId="tk-1" assignees={[]} categories={[]} readListAgain={{ categories: again }} />);
    const notice = await screen.findByTestId('ticket-workbench-categories-failed');
    await userEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    view.rerender(<TicketWorkbench ticketId="tk-1" assignees={[]} categories={[]} readListAgain={{}} />);
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-categories-failed')).toBeNull());
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it.each([403, 404])('a refusal (%s) says nothing: that is not for this person', async (status) => {
    const no = () => json({ error: 'no' }, status);
    broken = { '/users': no, [TRIAGE]: no, [DRAFTS]: no, [PROPOSAL]: no, [WORK]: no };
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench-assignee-name');
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(failures()).toEqual([]);
  });
});
