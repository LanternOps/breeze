import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TicketPriorityChip, TicketStatusChip } from './ticketRowCells';
import type { TicketSummary } from './ticketConfig';
import type { TicketConfig } from '../../lib/ticketConfigApi';

const LONG = 'Waiting for the delivery of the replacement part';
const ticket = { id: 't-1', status: 'pending', statusName: LONG, statusColor: '#2563eb', priority: 'high' } as TicketSummary;
const config = { priorities: { high: { label: LONG } }, statuses: [] } as unknown as TicketConfig;

describe.each([['priority', TicketPriorityChip], ['status', TicketStatusChip]] as const)('the %s chip with a long name', (kind, Chip) => {
  it('is never wider than its row, and its name can be read in full while it is cut', () => {
    render(<Chip ticket={ticket} config={config} />);
    const chip = screen.getByTestId(`ticket-${kind}-chip-t-1`);
    expect(chip).toHaveClass('max-w-full', 'whitespace-nowrap');
    const name = screen.getByText(LONG);
    Object.defineProperty(name, 'clientWidth', { configurable: true, value: 90 });
    Object.defineProperty(name, 'scrollWidth', { configurable: true, value: 300 });
    fireEvent.pointerEnter(name);
    expect(screen.getByTitle(LONG)).toBe(name);
  });
});
