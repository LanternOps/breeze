import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

import TicketChoice, { type ChosenTicket } from './TicketChoice';

const A: ChosenTicket = { id: 'tk-a', internalNumber: 'T-2026-0001', subject: 'Printer' };
const B: ChosenTicket = { id: 'tk-b', internalNumber: 'T-2026-0002', subject: 'Scanner' };
let put: (ticket: ChosenTicket | null) => void;
function Host({ first = null, take = true }: { first?: ChosenTicket | null; take?: boolean }) {
  const [value, setValue] = useState(first);
  put = setValue;
  return (
    <>
      <span id="label">Ticket</span>
      <TicketChoice value={value} onChange={(next) => { if (take) setValue(next); }} testId="pick" labelId="label" />
      <button type="button">Elsewhere</button>
    </>
  );
}
const search = () => screen.getByTestId('pick-search');
const change = () => screen.getByTestId('pick-change');

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ data: [A, B], pagination: { total: 2 } }) });
});

describe('the focus when a ticket is chosen', () => {
  it('is on "Change" after a pick, and in the search after "Change"', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(search(), 'pr');
    (await screen.findByTestId('pick-result-tk-a')).focus();
    await user.keyboard('{Enter}');
    expect(change()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue('');
  });

  it('stays where it is when the value comes from outside', async () => {
    const user = userEvent.setup();
    render(<Host />);
    expect(document.body).toHaveFocus();
    act(() => put(A));
    expect(document.body).toHaveFocus();
    act(() => put(null));
    expect(document.body).toHaveFocus();
    await user.click(screen.getByText('Elsewhere'));
    act(() => put(B));
    expect(screen.getByText('Elsewhere')).toHaveFocus();
  });

  it('a press that the form did not take moves nothing later', async () => {
    const user = userEvent.setup();
    render(<Host first={A} take={false} />);
    await user.click(change());
    await user.click(screen.getByText('Elsewhere'));
    act(() => put(null));
    expect(screen.getByText('Elsewhere')).toHaveFocus();
  });
});
