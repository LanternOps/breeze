import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';
import type { TicketDetail } from './ticketConfig';

// A ticket in a window that is not very tall: the customer's text comes first,
// and the AI cards wait at the end of the conversation, not over it.

const WRITE = [{ resource: 'tickets', action: 'write' }];
const permissions = vi.hoisted(() => ({ list: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector({
    user: { id: 'user-1', name: 'Test Agent', permissions: permissions.list },
  }), { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) }),
}));
vi.mock('./TicketSituationColumn', () => ({ default: () => null }));
vi.mock('./TicketWorkPanel', () => ({ default: () => null }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

const TICKET = {
  id: 'tk-1', internalNumber: 'T-1001', subject: 'Printer is down', status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Acme Corp', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null,
  categoryId: null, dueDate: null, tags: [], slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z',
  description: 'The office printer shows error 49.', submittedBy: null, submitterName: 'Pat', submitterEmail: 'pat@example.com',
  pendingReason: null, resolutionNote: null, resolvedAt: null, alertLinks: [],
  comments: [{
    id: 'c-1', userId: null, portalUserId: 'pu-1', authorName: 'Pat', authorType: 'portal', authorRole: 'requester',
    commentType: 'comment', isPublic: true, content: 'Still broken', oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00Z',
  }],
} as unknown as TicketDetail;
const TRIAGE = { enabled: true, suggestion: { modelVersion: 'm', confidence: 0.8, priority: 'high', categoryId: null, categoryName: null, reasons: [] } };
const DRAFT = { id: 'dr-1', kind: 'reply', content: 'Hello Pat', createdAt: '2026-06-01T11:05:00Z', runId: null };

function mockApi(ticket: TicketDetail = TICKET) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/tickets/tk-1') return json({ data: ticket });
    if (url === '/tickets/tk-1/triage-suggestion') return json(TRIAGE);
    if (url === '/tickets/tk-1/ai-drafts') return json({ data: [DRAFT] });
    return json({ data: null });
  });
}

const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  fetchMock.mockReset();
  permissions.list = WRITE;
  window.matchMedia = ((query: string) => ({ matches: query.includes('min-width: 1024px'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as never;
});
afterEach(() => { window.matchMedia = originalMatchMedia; });

const follows = (a: HTMLElement, b: HTMLElement) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('the AI cards of a ticket', () => {
  it('stand at the end of the conversation, in the part that scrolls, and not in the fixed zone of the composer', async () => {
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    const triage = await screen.findByTestId('ticket-triage-apply');
    const draft = await screen.findByTestId('ticket-ai-draft-reply');
    const thread = screen.getByTestId('ticket-workbench-thread');
    expect(thread).toContainElement(triage);
    expect(thread).toContainElement(draft);
    const zone = screen.getByTestId('ticket-composer-zone');
    expect(within(zone).queryByTestId('ticket-triage-suggestion')).toBeNull();
    expect(within(zone).queryByTestId('ticket-ai-draft-reply')).toBeNull();

    // Read first, decide then, write last: the keyboard goes the same way.
    const order = [screen.getByTestId('ticket-description-message'), screen.getByTestId('ticket-comment-c-1'), triage,
      screen.getByTestId('ticket-ai-draft-reply-send'), screen.getByTestId('ticket-composer-input')];
    for (let i = 1; i < order.length; i++) expect(follows(order[i - 1]!, order[i]!), `step ${i}`).toBe(true);
  });

  it('are not offered without the right to write to the ticket', async () => {
    permissions.list = [{ resource: 'tickets', action: 'read' }];
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-comment-c-1');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/ai-drafts'));
    await act(async () => {});
    expect(screen.queryByTestId('ticket-triage-suggestion')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
  });
});

describe('the conversation keeps a height (jsdom has no layout: the classes that were measured in a browser)', () => {
  it('has a minimum height, and in a low window the whole page scrolls as on a phone', async () => {
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    const thread = await screen.findByTestId('ticket-workbench-thread');
    expect(thread).toHaveClass('min-h-60', 'overflow-y-auto', 'max-sm:overflow-visible', '[@media(max-height:719px)]:overflow-visible');
    // What is too much for the window scrolls, and the composer stays in view at its bottom.
    expect(screen.getByTestId('ticket-workbench')).toHaveClass('overflow-y-auto');
    expect(screen.getByTestId('ticket-composer-zone')).toHaveClass('sticky', 'bottom-0');
    // The details beside it never make the row taller than the window on their own.
    expect(screen.getByTestId('ticket-workbench-rail')).toHaveClass('contain-size', 'overflow-y-auto', '[@media(max-height:719px)]:contain-none');
    // Beside a thread that scrolls with the page they stay in view.
    expect(screen.getByTestId('ticket-workbench-rail').firstElementChild).toHaveClass('[@media(max-height:719px)]:sticky');
  });

  // At 1280x800 "Log time" scrolled the number, the subject and the buttons away. useTicketHead says when it stays.
  it('the head can stay in view over what scrolls behind it, and not on paper', async () => {
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench-thread');
    const head = screen.getByTestId('ticket-workbench-head');
    expect(head).toHaveAttribute('data-stays');
    expect(head).toHaveClass('not-print:data-[stays=true]:sticky', 'top-0', 'z-30', 'bg-background');
    expect(head).toContainElement(screen.getByTestId('ticket-workbench-status'));
  });

  const zone = () => screen.getByTestId('ticket-composer-zone');
  const scrollsItself = () => [zone(), ...zone().querySelectorAll('*')].filter((el) => /(^|\s)(max-h-|overflow-y-)/.test(el.getAttribute('class') ?? '') && el.contains(screen.getByTestId('ticket-composer-panels')));
  const expectPanelScrollsWithThePage = () => {
    expect(zone()).not.toHaveClass('sticky');
    expect(scrollsItself()).toEqual([]);
  };

  it('Log time open: the zone is not pinned over the conversation and has no scroll of its own; the first field has the focus', async () => {
    permissions.list = [...WRITE, { resource: 'time_entries', action: 'write' }];
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    expect(zone()).toHaveClass('sticky');
    fireEvent.click(screen.getByTestId('ticket-composer-log-time'));
    const panel = screen.getByTestId('ticket-log-time-panel');
    expectPanelScrollsWithThePage();
    expect(panel.querySelector('input, select, textarea')).toHaveFocus();
    fireEvent.click(screen.getByTestId('ticket-composer-log-time'));
    expect(zone()).toHaveClass('sticky', 'bottom-0');
  });

  it.each([['resolved', 'ticket-workbench-resolve-note'], ['pending', 'ticket-workbench-pending-reason']])('the same for the form of "%s"', async (status, field) => {
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-ai-draft-reply');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: status } });
    expect(screen.getByTestId(field)).toHaveFocus();
    expectPanelScrollsWithThePage();
  });

  // At 1280x800 with a notice on top, showing the form's buttons scrolled the title and
  // the status away: the thread gives way instead. Measured in a browser.
  it('gives way to an open form, so that the title and the status stay in view', async () => {
    mockApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    const thread = await screen.findByTestId('ticket-workbench-thread');
    expect(thread).toHaveClass('min-h-60', 'group-has-[[data-pinned=false]]/conversation:min-h-40');
    const open = () => thread.closest('.group\\/conversation')!.querySelector('[data-pinned=false]');
    expect(open()).toBeNull();
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(open()).toBe(zone());
  });
});
