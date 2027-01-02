import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// The card in a narrow rail. jsdom lays nothing out: that nothing is covered or
// leaves the card was measured in a browser at 360, 768 and 1024 px.
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: null };
  return {
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TicketTimeBilling from './TicketTimeBilling';

const entry = {
  id: 'e1', userId: 'u-me', userName: 'Me', startedAt: '2026-06-12T09:00:00Z', endedAt: '2026-06-12T11:07:00Z', durationMinutes: 127, billableMinutes: 150,
  description: 'Replaced the fuser', isBillable: true, hourlyRate: '1250.00', currencyCode: 'EUR', billingStatus: 'not_billed', source: 'support_session',
};
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.includes('/billing-summary')) return json({ data: { time: { totalMinutes: 127, billableMinutes: 150, missingRateCount: 1, billableAmounts: [{ currencyCode: 'EUR', amount: '3125.00' }] }, parts: { partsCount: 0, billableTotals: [] } } });
    if (url.includes('/time-entries')) return json({ data: [entry], total: 1 });
    return json({ workTypes: [], data: [] });
  });
});

it('the figures and buttons of a row go below its words where they do not fit beside them', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  const figures = (await screen.findByTestId('ticket-billing-entry-labor-e1')).parentElement!;
  const row = figures.closest('li')!;
  expect(row).toHaveClass('flex-wrap');
  expect(row.firstElementChild).toHaveClass('min-w-0', 'grow', 'basis-40');
  expect(figures).not.toHaveClass('shrink-0');
});

it('the button to delete stands beside the figures, never on a further line', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  const figures = (await screen.findByTestId('ticket-billing-entry-labor-e1')).parentElement!;
  const group = screen.getByTestId('ticket-billing-delete-e1').parentElement!;
  expect(group).toBe(figures.parentElement);
  expect(group).not.toHaveClass('flex-wrap');
  expect(figures).toHaveClass('min-w-0');
});

it('the source of an entry is in the colour of the text on its grey badge', async () => {
  render(<TicketTimeBilling ticketId="tk-1" />);
  expect(await screen.findByTestId('time-entry-source-e1')).toHaveClass('bg-muted', 'text-foreground');
});

it('no text is smaller than 12 px', async () => {
  const { container } = render(<TicketTimeBilling ticketId="tk-1" />);
  await screen.findByTestId('ticket-billing-labor-rule');
  expect(container.querySelectorAll('[class*="text-[11px]"]')).toHaveLength(0);
});
