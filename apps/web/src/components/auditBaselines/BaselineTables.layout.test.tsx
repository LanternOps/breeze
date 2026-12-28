import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import BaselineApplyTab from './BaselineApplyTab';
import BaselineList from './BaselineList';
import ComplianceDashboard from './ComplianceDashboard';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const baseline = (id: string, name: string) => ({
  id, orgId: 'o1', name, osType: 'windows', profile: 'cis_l1', settings: {}, isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
});
const approval = {
  id: 'a1', orgId: 'o1', baselineId: 'b1', baselineName: 'Windows CIS', baselineMatch: 'matches', requestedBy: 'u1', status: 'pending',
  createdAt: '2026-08-01T00:00:00.000Z', expiresAt: '2126-08-01T00:00:00.000Z', consumedAt: null,
  requestPayload: { deviceIds: ['d1', 'd2'] },
};
const cards = () => within(screen.getByTestId('responsive-table-cards'));

beforeEach(() => {
  window.location.hash = '';
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/audit-baselines/compliance')) {
      return json({
        totalDevices: 5, compliant: 3, nonCompliant: 2, averageScore: 80,
        baselines: [{ baselineId: 'b1', baselineName: 'Windows CIS', osType: 'windows', total: 5, compliant: 3, nonCompliant: 2, averageScore: 80 }],
      });
    }
    if (url.startsWith('/audit-baselines/apply-requests')) return json({ data: [approval] });
    if (url.startsWith('/audit-baselines')) return json({ data: [baseline('b1', 'Windows CIS'), baseline('b2', 'Another')] });
    return json({ data: [] });
  });
});

describe('the tables of the compliance baselines', () => {
  it('results by baseline: the table has a name, and a phone shows a card with the same numbers', async () => {
    render(<ComplianceDashboard />);
    const table = within(await screen.findByRole('table', { name: 'Compliance by Baseline' }));
    expect(table.getByRole('link', { name: 'Windows CIS' })).toHaveAttribute('href', '/audit-baselines/b1');
    expect(cards().getByRole('link', { name: 'Windows CIS' })).toHaveAttribute('href', '/audit-baselines/b1');
    expect(cards().getByText('80')).toBeInTheDocument();
    expect(cards().getByText('3/5 compliant')).toBeInTheDocument();
  });

  it('the list: a phone sorts it, and edits the baseline of a card', async () => {
    render(<BaselineList />);
    await screen.findByRole('table', { name: 'Baselines' });
    const names = () => cards().getAllByRole('link').map((a) => a.textContent).filter((name) => name === 'Windows CIS' || name === 'Another');
    expect(names()).toEqual(['Windows CIS', 'Another']);
    await userEvent.selectOptions(cards().getByRole('combobox'), 'name:asc');
    await waitFor(() => expect(names()).toEqual(['Another', 'Windows CIS']));
    await userEvent.click(within(screen.getByTestId('audit-baselines-cards-card-b1')).getByRole('button', { name: 'Edit: Windows CIS' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Windows CIS')).toBeInTheDocument();
  });

  it('the requests: a phone shows a card that opens the baseline', async () => {
    render(<BaselineApplyTab mode="approvals-only" />);
    await screen.findByRole('table', { name: 'Approvals' });
    const card = within(screen.getByTestId('baseline-approvals-cards-card-a1'));
    expect(card.getByRole('link', { name: 'Windows CIS' })).toHaveAttribute('href', '/audit-baselines/b1');
    expect(card.getByText('Pending')).toBeInTheDocument();
  });
});
