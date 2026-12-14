import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TicketQueueFilters from './TicketQueueFilters';

function renderFilters(over: Partial<Parameters<typeof TicketQueueFilters>[0]> = {}) {
  const props: Parameters<typeof TicketQueueFilters>[0] = {
    search: '', onSearch: vi.fn(),
    priority: '', onPriority: vi.fn(),
    category: '', onCategory: vi.fn(), categories: [],
    type: '', onType: vi.fn(),
    assignees: null, assignee: '', onAssignee: vi.fn(), assigneeLocked: false,
    sort: 'triage', onSort: vi.fn(),
    showMerged: false, onShowMerged: vi.fn(),
    importedOnly: false, onImportedOnly: vi.fn(),
    wantsPerson: false, onWantsPerson: vi.fn(),
    unreadReplies: false, onUnreadReplies: vi.fn(),
    waitingForTechnician: false, onWaitingForTechnician: vi.fn(),
    config: null,
    ...over,
  };
  render(<TicketQueueFilters {...props} />);
  return props;
}

describe('TicketQueueFilters Wants a person (#13240 W07)', () => {
  it('offers a Wants a person filter beside the other list filters', () => {
    renderFilters();
    const toggle = screen.getByTestId('ticket-list-wants-person');
    expect(toggle).not.toBeChecked();
    expect(screen.getByLabelText('Wants a person')).toBe(toggle);
    expect(screen.getByTestId('tickets-filter-bar')).toContainElement(toggle);
  });

  it('reports a change and reflects the current value', () => {
    const props = renderFilters();
    fireEvent.click(screen.getByTestId('ticket-list-wants-person'));
    expect(props.onWantsPerson).toHaveBeenCalledWith(true);
    document.body.innerHTML = '';
    const on = renderFilters({ wantsPerson: true });
    expect(screen.getByTestId('ticket-list-wants-person')).toBeChecked();
    fireEvent.click(screen.getByTestId('ticket-list-wants-person'));
    expect(on.onWantsPerson).toHaveBeenCalledWith(false);
  });
});

describe('reply filters', () => {
  it.each([
    ['Unread replies', 'ticket-filter-unread-replies', 'onUnreadReplies'],
    ['Waiting for technician', 'ticket-filter-waiting-for-technician', 'onWaitingForTechnician'],
  ] as const)('offers the %s checkbox in the filter bar', (label, id, callback) => {
    const props = renderFilters();
    const toggle = screen.getByTestId(id);
    expect(screen.getByRole('checkbox', { name: label })).toBe(toggle);
    expect(screen.getByTestId('tickets-filter-bar')).toContainElement(toggle);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(props[callback]).toHaveBeenCalledWith(true);
  });
});
