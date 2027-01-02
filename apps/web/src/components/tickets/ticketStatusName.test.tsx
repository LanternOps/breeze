// The six statuses that every partner starts with are stored under their English names.
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import { bulkValues } from './ticketBulkChange';
import { statusConfig, type TicketStatus, type TicketSummary } from './ticketConfig';
import { TicketStatusChip } from './ticketRowCells';
import { ticketStatusName, ticketStatusNameAlone } from './ticketStatusName';

const t = i18n.t;
const config = (names: Partial<Record<TicketStatus, string>>) => ({
  priorities: {},
  statuses: Object.entries(names).map(([coreStatus, name]) => ({ id: coreStatus, name, coreStatus, isSystem: true, isActive: true })),
}) as unknown as TicketConfig;
const GERMAN = { new: 'Neu', open: 'Offen', pending: 'Ausstehend', on_hold: 'In der Warteschleife', resolved: 'Gelöst', closed: 'Geschlossen' };
const all = Object.keys(statusConfig) as TicketStatus[];

beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
afterEach(async () => { await i18n.changeLanguage('en'); });

describe('the name of a ticket status in German', () => {
  it.each(all)('translates "%s" under the name that the product gave it, or without one', (status) => {
    expect(ticketStatusName(t, status, statusConfig[status].label)).toBe(GERMAN[status]);
    expect(ticketStatusName(t, status, null)).toBe(GERMAN[status]);
    expect(ticketStatusName(t, status, null, config({ [status]: statusConfig[status].label }))).toBe(GERMAN[status]);
    expect(ticketStatusNameAlone(t, statusConfig[status].label)).toBe(GERMAN[status]);
    expect(ticketStatusNameAlone(t, status)).toBe(GERMAN[status]);
  });

  it('leaves every name that the partner gave, of the ticket and of their own status', () => {
    expect(ticketStatusName(t, 'pending', 'Waiting for parts')).toBe('Waiting for parts');
    expect(ticketStatusName(t, 'pending', null, config({ pending: 'Waiting for parts' }))).toBe('Waiting for parts');
    // The word of another status: given on purpose.
    expect(ticketStatusName(t, 'pending', 'Open')).toBe('Open');
    expect(ticketStatusNameAlone(t, 'Waiting for parts')).toBe('Waiting for parts');
  });

  it('is what a row of a list and the bulk bar show', () => {
    render(<TicketStatusChip ticket={{ id: 't-1', status: 'new', statusName: 'New' } as TicketSummary} config={null} />);
    expect(screen.getByTestId('ticket-status-chip-t-1')).toHaveTextContent(/^Neu$/);
    const labels = bulkValues('status', { assignees: [], categories: [], config: config({ new: 'New', open: 'In work' }) }, t).map((v) => v.label);
    expect(labels).toEqual(['Neu', 'In work', 'Ausstehend', 'In der Warteschleife', 'Geschlossen']);
  });
});

it('the English catalogue has the words under which the product stores them', () => {
  for (const status of all) expect(i18n.t(`tickets:ticketsPage.status.${status}`, { lng: 'en' })).toBe(statusConfig[status].label);
});
