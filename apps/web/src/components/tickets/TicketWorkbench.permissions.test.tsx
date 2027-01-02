import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => <button data-testid="ask-ai" /> }));
vi.mock('../callerVerification/CallerVerificationEntry', () => ({ CallerVerificationEntry: () => <button data-testid="verify-caller" /> }));
vi.mock('../callerVerification/TicketVerificationBadge', () => ({ TicketVerificationBadge: () => null }));
vi.mock('../aiOperator/OffboardPersonLauncher', () => ({ default: () => null }));
vi.mock('../aiOperator/OnboardPersonLauncher', () => ({ default: () => null }));

// Gates its own actions, and has its own suite.
vi.mock('./TicketApprovalRail', () => ({ default: () => null }));

import TicketWorkbench from './TicketWorkbench';

const comment = (id: string, userId: string) => ({
  id, userId, portalUserId: null, authorName: 'Tech', authorType: 'internal', commentType: 'comment',
  content: `Words of ${id}`, isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-01T10:00:00.000Z',
});
const TICKET = {
  id: 'tk-1', internalNumber: 'T-2026-0001', subject: 'Printer is down', status: 'open', priority: 'high', source: 'portal',
  orgId: 'org-1', orgName: 'Org One', deviceId: null, deviceHostname: null, assignedTo: 'u-2', assigneeName: 'Tech Two',
  categoryId: 'cat-1', dueDate: '2026-07-04T00:00:00.000Z', tags: ['vip'], slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z', description: 'It does not print',
  submittedBy: null, submitterName: 'Pat', submitterEmail: 'pat@example.com', requesterContactId: 'contact-1',
  requesterContactTrust: { confirmed: false, createdVia: 'email' },
  pendingReason: null, resolutionNote: null, resolvedAt: null, alertLinks: [],
  comments: [comment('c-own', 'u-1'), comment('c-other', 'u-2')],
};
const PART = { id: 'p-1', description: 'Fuser', quantity: '1', unitPrice: '10', costBasis: null, isBillable: true, catalogItemId: null, currencyCode: 'USD' };
const STEP = { id: 's-1', label: 'Check the cable', done: false, sortOrder: 0, required: false };
const DRAFT = { id: 'd-1', kind: 'reply', content: 'Try again', status: 'active' };

type Grant = `${string}:${string}`;
const READ: Grant[] = ['tickets:read', 'time_entries:read'];

/** Everything the record offers, with the permissions its route asks for. */
const ACTIONS: Array<[testId: string, ...needs: Grant[]]> = [
  ['ticket-workbench-status', 'tickets:write'],
  ['ticket-workbench-priority', 'tickets:write'],
  ['ticket-workbench-assignee', 'tickets:write'],
  ['ticket-workbench-subject-edit-btn', 'tickets:write'],
  ['ticket-workbench-move-org', 'tickets:write', 'organizations:write'],
  ['ticket-merge-open', 'tickets:write'],
  ['ticket-delete-button', 'tickets:manage'],
  ['ticket-workbench-description-edit-btn', 'tickets:write'],
  ['ticket-comment-edit-c-own', 'tickets:write'],
  ['ticket-comment-delete-c-own', 'tickets:write'],
  ['ticket-comment-edit-c-other', 'tickets:write', 'tickets:manage'],
  ['ticket-comment-delete-c-other', 'tickets:write', 'tickets:manage'],
  ['ticket-composer', 'tickets:write'],
  ['ticket-composer-log-time', 'tickets:write', 'time_entries:write'],
  ['ticket-ai-draft-reply', 'tickets:write'],
  ['ticket-workbench-requester-edit', 'tickets:write'],
  ['ticket-requester-confirm', 'organizations:write'],
  ['verify-caller', 'organizations:write'],
  ['ticket-workbench-device-edit', 'tickets:write', 'devices:read'],
  ['ticket-workbench-type', 'tickets:write'],
  ['ticket-workbench-category', 'tickets:write'],
  ['ticket-workbench-tag-input', 'tickets:write'],
  ['ticket-workbench-tag-remove-vip', 'tickets:write'],
  ['ticket-workbench-due', 'tickets:write'],
  ['ticket-billing-start-timer', 'time_entries:write'],
  ['ticket-billing-quick-add-toggle', 'time_entries:write'],
  ['timer-work-type', 'time_entries:write'],
  ['ticket-workbench-create-invoice', 'invoices:write'],
  ['ticket-parts-add-toggle', 'tickets:write'],
  ['ticket-part-edit-p-1', 'tickets:write'],
  ['ticket-links-add', 'tickets:write'],
  ['ticket-checklist-edit-s-1', 'tickets:write'],
];
const offered = (grants: readonly Grant[] | undefined) =>
  ACTIONS.filter(([, ...needs]) => grants && needs.every((n) => grants.includes(n))).map(([id]) => id);

const signIn = (grants: readonly Grant[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', name: 'Tech One', permissions: grants?.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});

const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
beforeEach(() => {
  window.history.replaceState(null, '', '/tickets/tk-1');
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const path = url.split('?')[0];
    if (path === '/tickets/tk-1') return answer({ data: TICKET });
    if (path === '/tickets/tk-1/parts') return answer({ data: [PART] });
    if (path === '/tickets/tk-1/checklist') return answer({ data: { items: [STEP], done: 0, total: 1 } });
    if (path === '/tickets/tk-1/ai-drafts') return answer({ data: [DRAFT] });
    if (path === '/tickets/tk-1/triage-suggestion' || path === '/tickets/tk-1/ai-proposal' || path === '/tickets/tk-1/billing-summary') return answer({ data: null });
    return answer({ data: [] });
  });
});

const open = async (props: Partial<Parameters<typeof TicketWorkbench>[0]> = {}) => {
  const element = (extra = {}) => (
    <TicketWorkbench ticketId="tk-1" assignees={[{ id: 'u-2', name: 'Tech Two' } as never]} categories={[{ id: 'cat-1', name: 'Hardware' }]} {...props} {...extra} />
  );
  const view = render(element());
  await screen.findByTestId('ticket-workbench-subject');
  await screen.findByText('Fuser');
  await screen.findByText('Check the cable');
  const more = screen.queryByTestId('ticket-workbench-more');
  if (more) fireEvent.click(more);
  return { again: (extra: object) => view.rerender(element(extra)) };
};
const present = () => ACTIONS.map(([id]) => id).filter((id) => screen.queryByTestId(id));

describe('the ticket record offers the actions a person may use', () => {
  it.each<[string, Grant[] | undefined]>([
    ['everything', [...READ, 'devices:read', 'tickets:write', 'tickets:manage', 'organizations:write', 'time_entries:write', 'invoices:write']],
    ['tickets:write', [...READ, 'tickets:write']],
    ['tickets:write and devices:read', [...READ, 'tickets:write', 'devices:read']],
    ['time_entries:write', [...READ, 'time_entries:write']],
    ['organizations:write', [...READ, 'organizations:write']],
    ['invoices:write', [...READ, 'invoices:write']],
    ['the read permissions alone', READ],
    ['permissions still loading', undefined],
  ])('%s', async (_name, grants) => {
    signIn(grants);
    await open();
    await waitFor(() => expect(present()).toEqual(offered(grants)));
  });

  it('a person who may only read still reads all of it, and may ask the assistant', async () => {
    signIn(READ);
    await open();
    expect(screen.getByTestId('ticket-workbench-status-value')).toHaveTextContent('Open');
    expect(screen.getByTestId('ticket-workbench-priority-value')).toHaveTextContent('High');
    expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Tech Two');
    expect(screen.getByTestId('ticket-workbench-category-value')).toHaveTextContent('Hardware');
    expect(screen.getByTestId('ticket-workbench-due-value')).toHaveTextContent(/\b0?4\b.*2026/);
    expect(screen.getByText('vip')).toBeInTheDocument();
    expect(screen.getByText('It does not print')).toBeInTheDocument();
    expect(screen.getByText('Words of c-own')).toBeInTheDocument();
    expect(screen.getByText('Words of c-other')).toBeInTheDocument();
    expect(screen.getByTestId('ask-ai')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-more')).toBeNull();
  });

  it('the shortcuts for Resolve and Reply open nothing for a person who may only read', async () => {
    signIn(READ);
    const { again } = await open({ resolveRequestToken: 0 });
    again({ resolveRequestToken: 1, composeRequest: { mode: 'internal', token: 1 } });
    await screen.findByText('Words of c-own');
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();
    expect(screen.queryByTestId('ticket-composer')).toBeNull();
  });
});
