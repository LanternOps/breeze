import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import TicketQueueFilters from './TicketQueueFilters';
import { TICKET_TYPE_ORDER } from './ticketType';
import { SORT_OPTIONS } from './ticketsPageHash';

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

describe('shared filter components (#14031)', () => {
  it('names every select with the shared FilterSelect label and keeps its test id', () => {
    renderFilters({ assignees: [{ id: 'u1', name: 'Ana', email: 'ana@example.com' }] });
    for (const id of ['tickets-filter-priority', 'tickets-filter-category', 'tickets-filter-type', 'tickets-filter-assignee', 'ticket-sort']) {
      const select = screen.getByTestId(id) as HTMLSelectElement;
      expect(select.tagName).toBe('SELECT');
      expect(select.labels).toHaveLength(1);
      expect(select.labels[0]).toHaveClass('sr-only');
    }
  });

  it('reports each select change to its own callback', () => {
    const props = renderFilters({
      categories: [{ id: 'c1', name: 'Hardware' }],
      assignees: [{ id: 'u1', name: 'Ana', email: 'ana@example.com' }],
    });
    fireEvent.change(screen.getByTestId('tickets-filter-priority'), { target: { value: 'high' } });
    expect(props.onPriority).toHaveBeenCalledWith('high');
    fireEvent.change(screen.getByTestId('tickets-filter-category'), { target: { value: 'c1' } });
    expect(props.onCategory).toHaveBeenCalledWith('c1');
    fireEvent.change(screen.getByTestId('tickets-filter-assignee'), { target: { value: 'u1' } });
    expect(props.onAssignee).toHaveBeenCalledWith('u1');
    fireEvent.change(screen.getByTestId('tickets-filter-type'), { target: { value: TICKET_TYPE_ORDER[0] } });
    expect(props.onType).toHaveBeenCalledWith(TICKET_TYPE_ORDER[0]);
    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: SORT_OPTIONS[1].value } });
    expect(props.onSort).toHaveBeenCalledWith(SORT_OPTIONS[1].value);
  });

  it('draws every on/off filter as the shared FilterToggle and keeps its test id', () => {
    renderFilters({ showMerged: true });
    for (const id of [
      'ticket-list-show-merged', 'ticket-list-imported-only', 'ticket-list-wants-person',
      'ticket-filter-unread-replies', 'ticket-filter-waiting-for-technician',
    ]) {
      const chip = screen.getByTestId(id).closest('label');
      expect(chip).toHaveAttribute('data-filter-toggle');
    }
    expect(screen.getByTestId('ticket-list-show-merged').closest('label')).toHaveAttribute('data-applied', 'true');
    expect(screen.getByTestId('ticket-list-imported-only').closest('label')).toHaveAttribute('data-applied', 'false');
  });
});
