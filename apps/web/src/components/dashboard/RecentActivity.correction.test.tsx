import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import '@/lib/i18n';
import RecentActivity from './RecentActivity';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AuditLogEntry } from './types';

function loaded(data: AuditLogEntry[]): DashboardQueryState<AuditLogEntry[]> {
  return { data, error: null, isLoading: false, isFetching: false, unavailable: false, staleScope: false };
}

const base = {
  timestamp: new Date().toISOString(),
  user: { id: 'u1', name: 'Dana Admin', email: 'dana@example.com', role: 'user' },
  resource: { type: 'device', id: 'dev-1', name: 'WS-01' },
};
const ordinary: AuditLogEntry = { ...base, id: 'plain', action: 'device.maintenance.disable', correction: null, corrects: null };
const older: AuditLogEntry = { ...base, id: 'plain', action: 'device.maintenance.disable' };
const corrected = (outcome: 'not_saved' | 'unknown', part: 'request' | 'savepoint'): AuditLogEntry => ({
  ...base, id: 'first', action: 'device.maintenance.enable', correction: { id: 'second', outcome, part }, corrects: null,
});
const correcting: AuditLogEntry = {
  ...base, id: 'second', action: 'audit.entry.corrected',
  correction: null, corrects: { id: 'first', action: 'device.maintenance.enable', outcome: 'not_saved' },
};

const show = (...entries: AuditLogEntry[]) =>
  render(<RecentActivity onRetry={() => {}} activity={loaded(entries)} />);
/** The action cell of the nth entry. */
const actionCell = (n = 0) => within(screen.getAllByRole('row')[n + 1]!).getAllByRole('cell')[1]!;

describe('RecentActivity: corrected and correcting audit entries', () => {
  it.each([
    ['not_saved', 'request', 'Request not saved', 'The request that recorded this did not save its database changes.'],
    ['not_saved', 'savepoint', 'Request not saved', 'The part of the request that recorded this did not save its database changes.'],
    ['unknown', 'request', 'Request outcome unknown', 'It is not known whether the request that recorded this saved its database changes.'],
  ] as const)('marks a corrected entry (%s, %s) and keeps its action', (outcome, part, label, sentence) => {
    show(ordinary, corrected(outcome, part));
    // One in the table, one in the cards of a phone.
    expect(screen.getAllByTestId('audit-correction-mark')).toHaveLength(2);
    const cell = actionCell(1);
    expect(within(cell).getByText('Turned on maintenance mode')).toBeInTheDocument();
    const mark = within(cell).getByTestId('audit-correction-mark');
    expect(mark).toHaveAttribute('data-outcome', outcome);
    expect(within(mark).getByText(label)).toBeInTheDocument();
    expect(within(mark).getByText(sentence)).toHaveClass('sr-only');
    // The label wraps in a narrow column, so that it does not widen the table.
    expect(mark).toHaveClass('max-w-full', 'whitespace-normal');
    expect(mark).not.toHaveClass('whitespace-nowrap');
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });

  it('says which entry a correcting entry corrects', () => {
    show(correcting);
    const cell = actionCell();
    expect(within(cell).getByText('Correction of an earlier entry')).toBeInTheDocument();
    expect(within(cell).getByTestId('audit-corrects-note')).toHaveTextContent('Corrects the entry: Turned on maintenance mode');
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
  });

  it.each([
    ['an ordinary entry', ordinary],
    ['an entry without the two fields (an older server)', older],
  ])('shows only the action for %s', (_name, entry) => {
    show(entry);
    expect(actionCell().innerHTML).toBe('Turned off maintenance mode');
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });
});

describe('RecentActivity: how an entry ended', () => {
  it.each([['failure', 'Failed'], ['denied', 'Denied'], ['dispatched', 'Sent']] as const)('says so for %s', (result, word) => {
    show({ ...ordinary, result });
    const cell = actionCell();
    expect(within(cell).getByText('Turned off maintenance mode')).toBeInTheDocument();
    expect(within(cell).getByTestId('audit-result')).toHaveTextContent(new RegExp(`^${word}$`));
  });

  it('draws nothing for a success, for an entry without a result, and for a correcting entry', () => {
    // The stored failure of a correcting entry is about the entry it corrects.
    show({ ...ordinary, result: 'success' }, ordinary, { ...correcting, result: 'failure' });
    expect(screen.queryByTestId('audit-result')).toBeNull();
    expect(actionCell().innerHTML).toBe('Turned off maintenance mode');
  });
});
