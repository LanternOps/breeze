// The due date is saved once it is whole (#14905): on leaving the field and with Enter.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
for (const part of ['./TicketApprovalRail', './TicketTimeBilling', './TicketPartsCard', './TicketLinksCard', './TicketInvoiceAction']) {
  vi.doMock(part, () => ({ default: () => null }));
}
const { default: TicketDetailsSections } = await import('./TicketDetailsSections');
import type { TicketDetail } from './ticketConfig';
import { confirmLeave } from '../../lib/unsavedWork';

const onFieldSave = vi.fn();
const ui = (dueDate: string | null, id = 'tk-1') => (
  <TicketDetailsSections
    ticket={{ id, orgId: 'o-1', ticketType: 'incident', tags: [], dueDate, createdAt: '2026-06-01T00:00:00Z' } as unknown as TicketDetail}
    merged={false} canEdit canWrite categories={[]}
    onTypeChange={() => {}} onCategoryChange={() => {}} onFieldSave={onFieldSave}
  />
);
const field = () => screen.getByTestId<HTMLInputElement>('ticket-workbench-due');
const error = () => screen.getByTestId('ticket-workbench-due-error');
/** What Chromium reports while 06/15/2027 is typed over a date. */
const typeYear = (values = ['0002-06-15', '0020-06-15', '0202-06-15', '2027-06-15']) => {
  for (const value of values) fireEvent.change(field(), { target: { value } });
};

beforeEach(() => {
  onFieldSave.mockReset();
});

describe('due date', () => {
  it('saves nothing while the year is typed, and the date once on leaving the field', async () => {
    const user = userEvent.setup();
    render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    typeYear();
    expect(onFieldSave).not.toHaveBeenCalled();
    await user.tab();
    expect(onFieldSave.mock.calls).toEqual([[{ dueDate: '2027-06-15T00:00:00.000Z' }]]);
  });

  it('saves with Enter, and not again on leaving', async () => {
    const user = userEvent.setup();
    const view = render(ui(null));
    field().focus();
    typeYear();
    await user.keyboard('{Enter}');
    expect(onFieldSave.mock.calls).toEqual([[{ dueDate: '2027-06-15T00:00:00.000Z' }]]);
    expect(field()).toHaveFocus();
    view.rerender(ui('2027-06-15T00:00:00.000Z'));
    expect(field()).toHaveValue('2027-06-15');
    await user.tab();
    expect(onFieldSave).toHaveBeenCalledTimes(1);
  });

  it('sends the former date when it is picked again while the first save is under way', async () => {
    const user = userEvent.setup();
    let taken!: () => void;
    onFieldSave.mockReturnValueOnce(new Promise<void>((resolve) => { taken = resolve; }));
    const view = render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    typeYear(['2027-06-15']);
    await user.keyboard('{Enter}');
    expect(field()).toHaveValue('2027-06-15');
    typeYear(['2026-01-02']);
    await user.tab();
    expect(onFieldSave.mock.calls).toEqual([[{ dueDate: '2027-06-15T00:00:00.000Z' }], [{ dueDate: '2026-01-02T00:00:00.000Z' }]]);
    view.rerender(ui('2027-06-15T00:00:00.000Z'));
    await act(async () => { taken(); });
    view.rerender(ui('2026-01-02T00:00:00.000Z'));
    expect(field()).toHaveValue('2026-01-02');
  });

  it('goes back to the stored date when the save is refused, and takes the same date again', async () => {
    const user = userEvent.setup();
    let answered!: () => void;
    onFieldSave.mockReturnValueOnce(new Promise<void>((resolve) => { answered = resolve; }));
    render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    typeYear(['2027-06-15']);
    await user.keyboard('{Enter}');
    await act(async () => { answered(); });
    expect(field()).toHaveValue('2026-01-02');
    typeYear(['2027-06-15']);
    await user.tab();
    expect(onFieldSave).toHaveBeenCalledTimes(2);
  });

  it('refuses a year before 2000 with a sentence and keeps it to be corrected', async () => {
    const user = userEvent.setup();
    render(ui('2026-01-02T00:00:00.000Z'));
    const region = error();
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
    field().focus();
    typeYear(['0002-06-15', '0020-06-15']);
    await user.tab();
    expect(onFieldSave).not.toHaveBeenCalled();
    expect(error()).toBe(region);
    expect(region).toHaveTextContent('Enter a full date with a year from 2000 to 9999.');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription('Enter a full date with a year from 2000 to 9999.');
    expect(field()).toHaveValue('0020-06-15');
    typeYear(['2027-06-15']);
    expect(region).toBeEmptyDOMElement();
  });

  it('a half-typed date is not read as "no due date"', async () => {
    const user = userEvent.setup();
    render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    fireEvent.change(field(), { target: { value: '' } });
    Object.defineProperty(field(), 'validity', { value: { badInput: true }, configurable: true });
    await user.tab();
    expect(onFieldSave).not.toHaveBeenCalled();
    expect(error()).not.toBeEmptyDOMElement();
  });

  it('a date that was cleared is taken away', async () => {
    const user = userEvent.setup();
    render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    fireEvent.change(field(), { target: { value: '' } });
    await user.tab();
    expect(onFieldSave.mock.calls).toEqual([[{ dueDate: null }]]);
  });

  it('Escape takes the old date back and stays in the field; a second one is the page\'s', async () => {
    const user = userEvent.setup();
    const seen: boolean[] = [];
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') seen.push(e.defaultPrevented); };
    window.addEventListener('keydown', onKey);
    render(ui('2026-01-02T00:00:00.000Z'));
    field().focus();
    typeYear(['0002-06-15']);
    await user.keyboard('{Escape}');
    expect(field()).toHaveValue('2026-01-02');
    expect(field()).toHaveFocus();
    await user.keyboard('{Escape}');
    window.removeEventListener('keydown', onKey);
    expect(seen).toEqual([true, false]);
    await user.tab();
    expect(onFieldSave).not.toHaveBeenCalled();
  });

  describe('leaving the page', () => {
    /** Reload and closing: whether the browser asks. */
    const asksOnReload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    it('asks while a picked date is not saved, and not before or after', async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const user = userEvent.setup();
      const view = render(ui('2026-01-02T00:00:00.000Z'));
      expect(asksOnReload()).toBe(false);
      field().focus();
      fireEvent.change(field(), { target: { value: '2027-06-15' } });
      expect(asksOnReload()).toBe(true);
      expect(confirmLeave()).toBe(false);
      expect(confirm).toHaveBeenCalledWith('You have unsaved changes. Leave this page and discard them?');
      expect(onFieldSave).not.toHaveBeenCalled();

      await user.keyboard('{Enter}');
      expect(onFieldSave).toHaveBeenCalledTimes(1);
      expect(asksOnReload()).toBe(false);
      view.rerender(ui('2027-06-15T00:00:00.000Z'));
      expect(asksOnReload()).toBe(false);
      confirm.mockRestore();
    });

    it('asks for a date that was refused, and not once Escape took it back', async () => {
      const user = userEvent.setup();
      render(ui('2026-01-02T00:00:00.000Z'));
      field().focus();
      typeYear(['0020-06-15']);
      await user.keyboard('{Enter}');
      expect(error()).not.toBeEmptyDOMElement();
      expect(asksOnReload()).toBe(true);
      await user.keyboard('{Escape}');
      expect(asksOnReload()).toBe(false);
    });
  });

  it('a date typed for one ticket is not shown on the next one', () => {
    const view = render(ui('2026-01-02T00:00:00.000Z'));
    typeYear(['0002-06-15']);
    view.rerender(ui('2026-03-04T00:00:00.000Z', 'tk-2'));
    expect(field()).toHaveValue('2026-03-04');
  });
});
