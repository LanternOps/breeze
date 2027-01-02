import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDate } from '@/lib/dateTimeFormat';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { psaRow } from './psaListTestKit';
import PsaTicketList, { type PsaTicket } from './PsaTicketList';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

// The row exactly as GET /api/v1/psa/tickets returns it (mapTicketRow in
// apps/api/src/routes/psa.ts), including the `status: null` the ledger carries
// because no worker syncs a PSA status back yet.
const ledgerRow = {
  id: '6f1c2b1a-0000-4000-8000-000000000001',
  psaId: 'conn-1',
  title: 'Ticket 8841',
  status: null,
  syncedAt: '2026-11-02T10:00:00.000Z',
  connectionId: 'conn-1',
  alertId: 'alert-1',
  createState: 'created',
  closeState: 'none',
  noteState: 'none',
  lastError: null,
  lastErrorClass: null,
  externalTicketNumber: 'CW-8841',
  externalTicketUrl: 'https://psa.example/tickets/8841',
  source: 'auto',
  attempts: 1,
  nextAttemptAt: null,
  createAnywayUsed: false,
  raw: {
    externalTicketId: '8841',
    externalTicketUrl: 'https://psa.example/tickets/8841',
    alertId: 'alert-1',
    deviceId: 'device-1',
  },
};

const row = (overrides: Record<string, unknown>) => ({ ...ledgerRow, ...overrides }) as unknown as PsaTicket;
const connections = [{ id: 'conn-1', provider: 'connectwise' as const }];

/** Draws the list with these rows as the server's whole answer, and waits for its table. */
async function draw(tickets: PsaTicket[], known: Parameters<typeof PsaTicketList>[0]['connections'] = []) {
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(
    JSON.stringify({ data: tickets, pagination: { total: tickets.length } }), { status: 200, headers: { 'Content-Type': 'application/json' } },
  ));
  const view = render(<PsaTicketList connections={known} />);
  const table = within(await screen.findByTestId('psa-tickets-table'));
  return { ...view, table };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/integrations/psa');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('PsaTicketList with the ledger shape GET /psa/tickets returns', () => {
  it('shows the number, the title, the provider, the state and the day of a ticket', async () => {
    await draw([row({})], connections);
    const tableRow = await psaRow('CW-8841');
    for (const text of ['Created', 'Ticket 8841', 'ConnectWise', formatDate(ledgerRow.syncedAt)]) {
      expect(within(tableRow).getByText(text)).toBeInTheDocument();
    }
    expect(within(tableRow).queryByText('Unlinked')).toBeNull();
  });

  it('opens the ticket of the outside system in a new tab', async () => {
    const { table } = await draw([row({})]);
    const link = table.getByRole('link', { name: 'CW-8841' });
    expect(link).toHaveAttribute('href', 'https://psa.example/tickets/8841');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each(['http://psa.example/tickets/8841', 'javascript:alert(1)', 'not a url', null])(
    'shows the ticket number without a link for %s, like the alert page',
    async (externalTicketUrl) => {
      const { table } = await draw([row({ externalTicketUrl })]);
      expect(table.getByText('CW-8841')).toBeInTheDocument();
      expect(table.queryByRole('link', { name: 'CW-8841' })).toBeNull();
    }
  );

  it('falls back to the external ticket id when the provider gave no number', async () => {
    const { table } = await draw([row({ externalTicketNumber: null })]);
    expect(table.getByRole('link', { name: '8841' })).toBeInTheDocument();
  });

  it.each([
    ['failed', 'Not created'],
    ['rejected', 'Not created'],
    ['skipped_no_company', 'Not created'],
    ['skipped_ambiguous_company', 'Not created'],
    ['skipped_resolved_before_create', 'Not created'],
    ['never_attempted', 'Not created yet'],
    // The request may have reached the PSA already.
    ['create_in_flight', 'No ticket number'],
    ['create_outcome_unknown', 'No ticket number'],
    ['needs_attention', 'No ticket number'],
    ['handled', 'No ticket number'],
    ['some_future_state', 'No ticket number'],
  ])('says what is known for %s without an external ticket, never a number of its own', async (createState, label) => {
    const { table } = await draw([row({
      title: 'Ticket 6f1c2b1a', createState, lastError: 'psa_rejected', externalTicketNumber: null, externalTicketUrl: null,
      raw: { externalTicketId: null, externalTicketUrl: null, alertId: 'alert-1', deviceId: null },
    })]);
    expect(table.getByText(label)).toBeInTheDocument();
    // A code of the worker, not words for a reader.
    expect(screen.queryByText(/psa_rejected/)).toBeNull();
    expect(screen.queryByText(/6f1c2b1a/)).toBeNull();
  });

  it.each(['never_attempted', 'failed', 'rejected'])('does not claim "not created" for %s once a person chose to create it anyway', async (createState) => {
    const { table } = await draw([row({ externalTicketNumber: null, externalTicketUrl: null, raw: null, createState, createAnywayUsed: true })]);
    expect(table.getByText('No ticket number')).toBeInTheDocument();
    expect(table.queryByText(/^Not created/)).toBeNull();
  });

  it('links to the alert when there is one and says unlinked when there is not', async () => {
    const first = await draw([row({})]);
    expect(first.table.getByRole('link', { name: 'View alert' })).toHaveAttribute('href', '/alerts/alert-1');
    first.unmount();
    const { table } = await draw([row({ alertId: null })]);
    expect(table.queryByRole('link', { name: 'View alert' })).toBeNull();
    expect(table.getByText('Unlinked')).toBeInTheDocument();
  });

  it('keeps rendering on values it does not know', async () => {
    await draw([
      row({ id: 'a', createState: 'some_future_state', connectionId: 'conn-hidden', externalTicketNumber: 'A-1' }),
      row({ id: 'b', createState: null, connectionId: 'conn-2', externalTicketNumber: 'B-2', syncedAt: null }),
    ], [{ id: 'conn-2', provider: 'some_future_provider' as never }]);
    expect(within(await psaRow('A-1')).getByText('some_future_state')).toBeInTheDocument();
    const second = await psaRow('B-2');
    expect(within(second).getByText('some_future_provider')).toBeInTheDocument();
    expect(second).toHaveTextContent('Not reported');
    expect(second).not.toHaveTextContent(/1970|Invalid/);
  });

  it('finds a ticket by its number, by what stands in its place and by its provider', async () => {
    const { table } = await draw([
      row({ id: 'a', externalTicketNumber: 'CW-1', title: 'Ticket 1' }),
      row({ id: 'b', externalTicketNumber: null, title: 'Ticket 2', connectionId: null, raw: null, createState: 'failed' }),
    ], connections);
    const search = screen.getByTestId('psa-tickets-filter-search');
    const found = (value: string) => {
      fireEvent.change(search, { target: { value } });
      return [table.queryByText('CW-1') !== null, table.queryByText('Not created') !== null];
    };
    expect(found('cw-1')).toEqual([true, false]);
    expect(found('not created')).toEqual([false, true]);
    expect(found('connectwise')).toEqual([true, false]);
  });
});
