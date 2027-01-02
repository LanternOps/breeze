import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeliverableForm from './DeliverableForm';
import type { Deliverable } from '../../lib/api/serviceDeliverables';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const PEOPLE = [
  { id: 'u-1', name: 'Alex Tech', email: 'alex@example.com', status: 'active' },
  { id: 'u-2', name: '', email: 'sam@example.com', status: 'active' },
  { id: 'u-3', name: 'Kim Left', email: 'kim@example.com', status: 'disabled' },
  { id: 'u-4', name: 'Pat Invited', email: 'pat@example.com', status: 'invited' },
];
const CATEGORIES = [
  { id: 'c-1', name: 'Maintenance', isActive: true },
  { id: 'c-2', name: 'Old category', isActive: false },
  { id: 'c-3', name: 'Hardware', parentId: 'c-1', isActive: true },
];

const stored = (more: Partial<Deliverable> = {}): Deliverable => ({
  id: 'd-1', orgId: 'org-1', contractId: null, name: 'Monthly report', description: null, cadence: 'monthly',
  anchorDueDate: '2026-01-05', effectiveFrom: '2026-01-01', effectiveUntil: null, leadDays: 7, graceDays: 14,
  artifactRequired: true, completionMode: 'on_ticket_resolve', autoEvidenceReportId: null, ownerUserId: null,
  ticketCategoryId: null, instructions: null, checklistTemplateId: null, portalVisible: true, active: true,
  sortOrder: 0, createdBy: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  contractName: null, nextDue: null, lastDelivered: null, openCount: 0, status: 'on_track', ...more,
});

type Answers = { users?: () => Response | Promise<Response>; categories?: () => Response | Promise<Response> };
function open(initial?: Deliverable, { users, categories }: Answers = {}) {
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET') return answer({ data: stored() });
    if (path === '/users') return users ? users() : answer({ data: PEOPLE });
    if (path === '/ticket-categories') return categories ? categories() : answer({ data: CATEGORIES });
    return answer({ data: [] });
  });
  render(<DeliverableForm fetcher={fetcher} orgId="org-1" contractOptions={[]} initial={initial} onSaved={vi.fn()} onCancel={vi.fn()} />);
  const sent = async () => {
    fireEvent.click(screen.getByTestId('deliverable-form-save'));
    let body: Record<string, unknown> = {};
    await waitFor(() => {
      const call = fetcher.mock.calls.find(([, init]) => ['POST', 'PATCH'].includes(init?.method ?? 'GET'));
      expect(call).toBeDefined();
      body = JSON.parse(String(call![1]!.body)) as Record<string, unknown>;
    });
    return body;
  };
  return { fetcher, sent };
}
const owner = () => screen.getByLabelText('Owner');
const category = () => screen.getByLabelText('Ticket category');
const words = (select: HTMLElement) => within(select).getAllByRole('option').map((option) => option.textContent);

beforeEach(() => vi.clearAllMocks());

describe('who and what the ticket of an occurrence gets', () => {
  it('offers the people and the active categories, and sends what was chosen', async () => {
    const { sent } = open();
    await waitFor(() => expect(owner()).toBeEnabled());
    await waitFor(() => expect(category()).toBeEnabled());
    expect(words(owner())).toEqual(['No owner', 'Alex Tech', 'sam@example.com']);
    expect(words(category())).toEqual(['No category', 'Maintenance', 'Maintenance / Hardware']);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Monthly report' } });
    fireEvent.change(owner(), { target: { value: 'u-1' } });
    fireEvent.change(category(), { target: { value: 'c-1' } });
    expect(await sent()).toMatchObject({ ownerUserId: 'u-1', ticketCategoryId: 'c-1' });
  });

  it('keeps what is saved, also a person who left and a category that is off, and sends neither when unchanged', async () => {
    const { sent } = open(stored({ ownerUserId: 'u-3', ticketCategoryId: 'c-2' }));
    await waitFor(() => expect(owner()).toHaveDisplayValue('Kim Left (cannot sign in)'));
    await waitFor(() => expect(category()).toHaveDisplayValue('Old category (inactive)'));
    const body = await sent();
    expect(body).not.toHaveProperty('ownerUserId');
    expect(body).not.toHaveProperty('ticketCategoryId');
  });

  it('takes an owner and a category away again', async () => {
    const { sent } = open(stored({ ownerUserId: 'u-1', ticketCategoryId: 'c-1' }));
    await waitFor(() => expect(owner()).toHaveDisplayValue('Alex Tech'));
    await waitFor(() => expect(category()).toHaveDisplayValue('Maintenance'));
    fireEvent.change(owner(), { target: { value: '' } });
    fireEvent.change(category(), { target: { value: '' } });
    expect(await sent()).toMatchObject({ ownerUserId: null, ticketCategoryId: null });
  });

  it('does not claim "no owner" while the list is on its way, and saving then changes nothing', async () => {
    const { sent } = open(stored({ ownerUserId: 'u-1' }), { users: () => new Promise<Response>(() => {}) });
    expect(owner()).toBeDisabled();
    expect(owner()).toHaveDisplayValue('Loading…');
    expect(await sent()).not.toHaveProperty('ownerUserId');
  });

  it('says that a role may not see the lists, keeps what is saved and offers no retry', async () => {
    const { sent } = open(stored({ ownerUserId: 'u-1', ticketCategoryId: 'c-1' }), {
      users: () => answer({ error: 'Forbidden' }, 403), categories: () => answer({ error: 'Forbidden' }, 403),
    });
    expect(await screen.findByTestId('deliverable-form-owner-error')).toHaveTextContent(/The owner stays as it is.*permission/);
    expect(await screen.findByTestId('deliverable-form-ticket-category-error')).toHaveTextContent(/The category stays as it is.*permission/);
    expect(owner()).toBeDisabled();
    expect(owner()).toHaveDisplayValue('Current choice (name not known)');
    expect(screen.queryByTestId('deliverable-form-owner-error-retry')).toBeNull();
    const body = await sent();
    expect(body).not.toHaveProperty('ownerUserId');
    expect(body).not.toHaveProperty('ticketCategoryId');
  });

  it('reads a list again after a failure', async () => {
    let fail = true;
    open(undefined, { users: () => (fail ? answer({ error: 'x' }, 500) : answer({ data: PEOPLE })) });
    const retry = await screen.findByTestId('deliverable-form-owner-error-retry');
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(owner()).toBeEnabled());
    expect(screen.queryByTestId('deliverable-form-owner-error')).toBeNull();
  });
});
