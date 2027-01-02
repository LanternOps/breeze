// On a phone a request is a card: what is decided about stands above Approve and Reject.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const may = vi.hoisted(() => ({ execute: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => may.execute }) }));

import CisRemediationsTab from './CisRemediationsTab';

const request = (id: string, over: object = {}) => ({
  id, orgId: 'org-1', checkId: `1.1.${id}`, deviceId: `d-${id}`, deviceHostname: `host-${id}`, baselineId: 'b1', baselineName: 'Servers L2', action: 'apply',
  status: 'pending_approval', approvalStatus: 'pending', requestedBy: 'u9', createdAt: '2026-10-01T00:00:00.000Z', executedAt: null, details: { reason: 'Audit 7' }, ...over,
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: 'X', json: async () => body }) as unknown as Response;
let rows: object[];
const answer = vi.fn();
beforeEach(() => {
  window.location.hash = '';
  may.execute = true;
  rows = [request('a'), request('q', { status: 'queued', approvalStatus: 'approved' })];
  answer.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => (url === '/cis/remediate/approve' ? answer() : json({ data: rows, pagination: { total: rows.length } })));
});
const open = async () => { render(<CisRemediationsTab refreshKey={0} />); return screen.findByTestId('cis-remediation-card-a'); };
const sent = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/cis/remediate/approve').map(([, init]) => JSON.parse(String((init as RequestInit).body)));
/** `first` stands before `then` in the page. */
const before = (first: HTMLElement, then: HTMLElement) => Boolean(first.compareDocumentPosition(then) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('a CIS request on a phone', () => {
  it('names check, device, baseline and status above the buttons, and takes the place of the table', async () => {
    const card = await open();
    const approve = within(card).getByRole('button', { name: 'Approve' });
    for (const text of ['1.1.a', 'host-a', 'Servers L2', /^Pending approval$/i]) expect(before(within(card).getByText(text), approve)).toBe(true);
    expect(within(card).getByRole('button', { name: 'Reject' })).toBeEnabled();
    expect(card.closest('.sm\\:hidden')).not.toBeNull();
    expect(screen.getByRole('table').closest('.hidden.sm\\:block')).not.toBeNull();
  });

  it('decides from the card, and says on it why that did not work', async () => {
    answer.mockResolvedValue(json({ approved: true, actionIds: [], skippedIds: [], failedActionIds: ['a'] }));
    const card = await open();
    fireEvent.click(within(card).getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('host-a');
    fireEvent.click(screen.getByTestId('cis-remediation-decision-confirm'));
    expect(await screen.findByTestId('cis-remediation-card-refused-a')).toHaveTextContent('Could not be queued.');
    expect(sent()).toEqual([{ actionIds: ['a'], approved: true }]);
    await waitFor(() => expect(within(screen.getByTestId('cis-remediation-card-a')).getByRole('button', { name: 'Approve' })).toHaveAccessibleDescription(/Could not be queued/));
  });

  it('ticks with the same box as the table, and the page with the one above the cards', async () => {
    await open();
    fireEvent.click(screen.getByTestId('cis-remediation-card-select-a'));
    expect(screen.getByTestId('cis-remediation-select-a')).toBeChecked();
    expect(screen.getByTestId('cis-remediation-card-select-q')).toBeDisabled();
    fireEvent.click(screen.getByTestId('cis-remediations-cards-select-page'));
    expect(screen.getByTestId('cis-remediation-card-select-a')).not.toBeChecked();
  });

  it('opens the evidence in the card', async () => {
    const card = await open();
    fireEvent.click(within(card).getByRole('button', { name: 'Toggle details' }));
    expect(screen.getByTestId('cis-remediation-card-detail-a')).toHaveTextContent('Audit 7');
  });

  it('offers no box and no decision to a person who may not decide, nor on a request that was decided', async () => {
    await open();
    expect(within(screen.getByTestId('cis-remediation-card-q')).queryByRole('button', { name: 'Approve' })).toBeNull();
    may.execute = false;
    fireEvent.change(screen.getByTestId('cis-remediations-search'), { target: { value: 'x' } });
    await waitFor(() => expect(within(screen.getByTestId('cis-remediation-card-a')).queryByRole('button', { name: 'Approve' })).toBeNull());
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

const openTable = async () => { render(<CisRemediationsTab refreshKey={0} />); await screen.findByTestId('cis-remediation-row-a'); };

describe('a CIS request in the table', () => {
  it('has the reason on a line of its own, as wide as what is in view', async () => {
    rows = [request('a', { details: { returnedForReapprovalReason: 'approval_expired' } })];
    await openTable();
    const reason = screen.getByTestId('cis-remediation-returned-a');
    expect(screen.getByTestId('cis-remediation-row-a')).not.toContainElement(reason);
    expect(reason.closest('td')).toHaveAttribute('colspan', '11');
    expect(reason.parentElement).toHaveClass('sticky');
    expect(screen.getByTestId('cis-remediation-approve-a')).toHaveAccessibleDescription(/The approval ran out/);
  });

  it('keeps the device in view, and the buttons only where both fit', async () => {
    await openTable();
    const row = within(screen.getByTestId('cis-remediation-row-a'));
    expect(row.getByText('host-a').closest('td')).toHaveClass('sticky', 'left-0');
    const cell = row.getByRole('button', { name: 'Approve' }).closest('td')!;
    expect(cell).toHaveClass('@3xl:sticky');
    expect(cell).not.toHaveClass('sticky');
  });
});
