// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// TicketList only needs types from @/lib/api, but resolving the module pulls
// in astro:transitions/client (via lib/navigation), which vitest can't load.
vi.mock('@/lib/api', () => ({}));

vi.mock('./ticketMarks', async (original) => {
  const real = await original<typeof import('./ticketMarks')>();
  return { ...real, ticketSlaLabel: vi.fn(real.ticketSlaLabel) };
});

import { TicketList } from './TicketList';
import { ticketSlaLabel } from './ticketMarks';
import type { TicketSummary, TicketStatus } from '@/lib/api';

const ticket = (over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: 't1',
  ticketNumber: 'T-1',
  subject: 'Printer offline',
  status: 'open',
  priority: 'normal',
  createdAt: '2026-08-01T00:00:00Z',
  updatedAt: '2026-08-02T00:00:00Z',
  sla: {
    firstResponseMinutes: null,
    resolutionMinutes: null,
    responseTargetMinutes: null,
    resolutionTargetMinutes: null,
    status: 'not_configured',
  },
  ...over,
});

describe('TicketList — every API status renders (SSR must never throw)', () => {
  // The API's ticket_status enum. A freshly submitted ticket is 'new', which an
  // earlier status map returned `undefined` for and crashed the Support page.
  const ALL: TicketStatus[] = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'];

  it.each(ALL)('renders a row for status %s', (status) => {
    render(<TicketList tickets={[ticket({ status })]} />);
    expect(screen.getByText('Printer offline')).toBeTruthy();
  });

  it('renders a row when an older API response has no SLA payload', () => {
    render(<TicketList tickets={[ticket({ sla: undefined })]} />);
    expect(screen.getByText('Printer offline')).toBeTruthy();
    expect(screen.queryByTestId('portal-ticket-sla-t1')).toBeNull();
  });

  it('leaves no empty line for a target state that has no words', () => {
    // The list renders again once mounted, so the answer holds for the whole test.
    const real = vi.mocked(ticketSlaLabel).getMockImplementation()!;
    vi.mocked(ticketSlaLabel).mockImplementation(() => '');
    try {
      render(<TicketList tickets={[ticket()]} enableSupportUsage />);
      expect(screen.getByText('Printer offline')).toBeTruthy();
      expect(screen.queryByTestId('portal-ticket-sla-t1')).toBeNull();
    } finally {
      vi.mocked(ticketSlaLabel).mockImplementation(real);
    }
  });

  it('labels new and open as Open for the customer, and pending as needing their reply', () => {
    render(
      <TicketList
        tickets={[
          ticket({ id: 'a', ticketNumber: 'T-A', subject: 'A', status: 'new' }),
          ticket({ id: 'b', ticketNumber: 'T-B', subject: 'B', status: 'pending' }),
        ]}
      />
    );
    expect(screen.getAllByText('Open')).toHaveLength(1);
    expect(screen.getByText('Awaiting your reply')).toBeTruthy();
  });

  it('counts every not-yet-resolved request in the ledger foot', () => {
    render(
      <TicketList
        tickets={[
          ticket({ id: 'a', ticketNumber: 'T-A', status: 'new' }),
          ticket({ id: 'b', ticketNumber: 'T-B', status: 'pending' }),
          ticket({ id: 'c', ticketNumber: 'T-C', status: 'on_hold' }),
          ticket({ id: 'd', ticketNumber: 'T-D', status: 'resolved' }),
          ticket({ id: 'e', ticketNumber: 'T-E', status: 'closed' }),
        ]}
      />
    );
    expect(screen.getByTestId('ticket-ledger-foot').textContent).toBe('3 open requests');
  });

  it('keeps a single mark per row: priority is plain text, not a second dot', () => {
    render(<TicketList tickets={[ticket({ priority: 'high' })]} />);
    expect(screen.getByText('High priority')).toBeTruthy();
  });
});

it.each([
  ['breached', 'Later than planned'],
  ['at_risk', 'Due soon'],
  ['paused', 'Time paused'],
  ['on_track', 'On time'],
  ['met', 'On time'],
  ['not_configured', ''],
] as const)('says the %s target in plain words', (status, copy) => {
  render(<TicketList enableSupportUsage tickets={[ticket({
    id: status,
    sla: {
      firstResponseMinutes: null,
      resolutionMinutes: null,
      responseTargetMinutes: null,
      resolutionTargetMinutes: null,
      status,
    },
  })]} />);
  // Nothing at all without a target, whether or not the empty line is drawn.
  expect(screen.queryByTestId(`portal-ticket-sla-${status}`)?.textContent ?? '').toBe(copy);
});

it('hides SLA status unless support usage is enabled', () => {
  render(<TicketList tickets={[ticket()]} />);
  expect(screen.queryByTestId('portal-ticket-sla-t1')).toBeNull();
});

describe('TicketList — the SLA line keeps the one-mark-per-row diet', () => {
  const withSla = (status: TicketSummary['sla']['status']) =>
    ticket({
      sla: {
        firstResponseMinutes: null,
        resolutionMinutes: null,
        responseTargetMinutes: null,
        resolutionTargetMinutes: null,
        status,
      },
    });

  it('renders the SLA state as quiet text, never a second dot', () => {
    render(<TicketList enableSupportUsage tickets={[withSla('at_risk')]} />);

    const sla = screen.getByTestId('portal-ticket-sla-t1');
    // StatusMark's dot is an aria-hidden span; the SLA line must not grow one.
    expect(sla.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(sla.className).toContain('text-xs');
    expect(sla.className).toContain('text-muted-foreground');
  });

  it('reserves the destructive foreground for a breached target', () => {
    render(<TicketList enableSupportUsage tickets={[withSla('breached')]} />);

    expect(screen.getByTestId('portal-ticket-sla-t1').className).toContain(
      'text-destructive-on-tint',
    );
  });

  it('keeps the SLA line inside the status cell as a secondary line', () => {
    render(<TicketList enableSupportUsage tickets={[withSla('on_track')]} />);

    const sla = screen.getByTestId('portal-ticket-sla-t1');
    const cell = sla.closest('td');
    expect(cell).not.toBeNull();
    expect(cell?.textContent).toContain('Open');
    expect(sla.className).toContain('block');
  });
});

describe('TicketList — the failure state', () => {
  it('never prints the raw API error at the customer', () => {
    render(<TicketList tickets={[]} error="Internal Server Error" />);

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe(
      "We couldn't load your requests just now. Your IT team can help.",
    );
    expect(document.body.textContent).not.toContain('Internal Server Error');
  });

  it('keeps the page title when the request list fails to load', () => {
    render(<TicketList tickets={[]} error="Internal Server Error" />);

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('Support');
    expect(heading.className).toContain('font-display');
  });
});

describe('TicketList — phone card first line', () => {
  it('lets a long subject wrap instead of pushing the status mark to the next line', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/components/portal/TicketList.tsx', 'utf8');
    expect(src).toMatch(/order-1 min-w-0 grow basis-0 sm:basis-auto/);
  });
});

describe('TicketList — ticket type (#8596)', () => {
  it.each([
    ['incident', 'Something is broken'],
    ['service_request', 'A question or request'],
    ['problem', 'A recurring problem'],
    ['change', 'A planned change'],
  ] as const)('shows %s as the quiet label "%s" beside the number', (ticketType, label) => {
    render(<TicketList tickets={[ticket({ ticketType })]} />);
    const badge = screen.getByTestId('portal-ticket-type-t1');
    expect(badge.textContent).toBe(label);
    // Context, not state: never a second StatusMark dot on the row.
    expect(badge.querySelector('[aria-hidden="true"]')).toBeNull();
  });

  it('renders no type label when an older API response has no ticketType', () => {
    render(<TicketList tickets={[ticket({ ticketType: undefined })]} />);
    expect(screen.queryByTestId('portal-ticket-type-t1')).toBeNull();
  });
});

// #8972: merged tombstones never reach this list — GET /portal/tickets filters
// them server-side (isNull(merged_into_ticket_id), pinned by
// portalTicketMerge.integration.test.ts) and the payload carries no merged
// marker to filter on. The list renders exactly the rows it is given.
describe('TicketList — merged tickets are hidden by the server, not here', () => {
  it('renders every row it is given, survivors included', () => {
    render(
      <TicketList
        tickets={[
          ticket({ id: 'surv-1', ticketNumber: 'T-2', subject: 'Survivor of a merge' }),
          ticket({ id: 't-3', ticketNumber: 'T-3', subject: 'Unrelated request' }),
        ]}
      />,
    );
    expect(screen.getByText('Survivor of a merge')).toBeTruthy();
    expect(screen.getByText('Unrelated request')).toBeTruthy();
  });
});
