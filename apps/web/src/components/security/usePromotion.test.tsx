import '@/lib/i18n';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { held } from '@/testUtils/waitingButton';
import { useAuthStore } from '@/stores/auth';
import { Drawer } from '../shared/Drawer';
import { usePromotion } from './usePromotion';

const ROWS = [
  { id: 'a', threat: 'Emotet', device: 'Front desk' },
  { id: 'b', threat: 'Trickbot', device: null },
  { id: 'c', threat: 'Qakbot', device: 'Storage', incidentId: 'inc-c' },
];

function List() {
  const promotion = usePromotion('test');
  return (
    <>
      {ROWS.map(({ id, threat, device, incidentId }) => (
        <div key={id}>
          {promotion.renderAction({
            id,
            incidentId,
            request: () => ({ id, threat, device, input: { orgId: 'o1', title: threat, severity: 'p1', classification: 'x' } as never }),
          })}
        </div>
      ))}
      {promotion.dialog}
    </>
  );
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  fetchWithAuth.mockReset();
});

describe('usePromotion in a list', () => {
  it('each button and link names the threat and the device it is about', () => {
    render(<List />);
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Promote to incident: “Emotet” on Front desk',
      'Promote to incident: “Trickbot” on Unknown device',
    ]);
    expect(screen.getByRole('link', { name: 'Open incident: “Qakbot” on Storage' })).toHaveAttribute('href', '/incidents/inc-c');
  });

  it('asks about the row by keyboard, sends once, and keeps the name while it sends', async () => {
    fetchWithAuth.mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<List />);
    await user.tab();
    expect(screen.getByTestId('test-promote-a')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('promotion-dialog')).toHaveTextContent('“Emotet” on Front desk');
    screen.getByTestId('promotion-confirm').focus();
    await user.keyboard('{Enter}');
    const busy = screen.getByRole('button', { name: 'Promote to incident: “Emotet” on Front desk' });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    busy.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('promotion-dialog')).toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  const answer = (status: number, body: unknown) =>
    ({ ok: status < 300, status, statusText: String(status), json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  async function confirmFirst() {
    const user = userEvent.setup();
    render(<List />);
    await user.tab();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('promotion-confirm')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('test-promote-a')).toHaveFocus());
    return user;
  }

  it('the link to the new incident takes the focus of the button it replaces', async () => {
    const { promise, answer: arrive } = held<Response>();
    fetchWithAuth.mockReturnValue(promise);
    await confirmFirst();
    arrive(answer(201, { id: 'inc-a' }));
    const link = await screen.findByRole('link', { name: 'Open incident: “Emotet” on Front desk' });
    expect(link).toHaveFocus();
  });

  it('an incident that is there already leaves the focus in the row', async () => {
    const { promise, answer: arrive } = held<Response>();
    fetchWithAuth.mockReturnValue(promise);
    await confirmFirst();
    arrive(answer(409, { error: 'exists' }));
    expect(await screen.findByTestId('test-already-promoted-a')).toHaveFocus();
  });

  it('whoever has gone on to another row stays there', async () => {
    const { promise, answer: arrive } = held<Response>();
    fetchWithAuth.mockReturnValue(promise);
    const user = await confirmFirst();
    await user.tab();
    expect(screen.getByTestId('test-promote-b')).toHaveFocus();
    arrive(answer(201, { id: 'inc-a' }));
    await screen.findByTestId('test-promoted-a');
    expect(screen.getByTestId('test-promote-b')).toHaveFocus();
  });
});

/** A finding that is open in a drawer: its row, behind it, draws the same action with the same id. */
function ListWithDrawer() {
  const promotion = usePromotion('test');
  const [open, setOpen] = useState(false);
  const action = () => promotion.renderAction({
    id: 'a',
    request: () => ({ id: 'a', threat: 'Emotet', device: 'Front desk', input: { orgId: 'o1', title: 'Emotet' } as never }),
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Details</button>
      <div data-testid="row">{action()}</div>
      <Drawer open={open} onClose={() => setOpen(false)} title="Emotet" yieldEscapeToModalsAbove><div data-testid="in-drawer">{action()}</div></Drawer>
      {promotion.dialog}
    </>
  );
}

describe('usePromotion in the drawer of a finding', () => {
  it.each([
    ['a new incident', 201, { id: 'inc-a' }, 'test-promoted-a'],
    ['an incident that is there already', 409, { error: 'exists' }, 'test-already-promoted-a'],
  ])('%s: the focus stays in the drawer, not in the row behind it, and Escape closes it', async (_name, status, body, next) => {
    const { promise, answer: arrive } = held<Response>();
    fetchWithAuth.mockReturnValue(promise);
    const user = userEvent.setup();
    render(<ListWithDrawer />);
    await user.click(screen.getByRole('button', { name: 'Details' }));
    const inDrawer = () => within(screen.getByTestId('in-drawer'));
    // Drawer and question each place their first focus a frame after they open.
    await waitFor(() => expect(inDrawer().getByTestId('test-promote-a')).toHaveFocus());
    await user.keyboard('{Enter}');
    const confirm = await screen.findByTestId('promotion-confirm');
    await waitFor(() => expect(confirm.closest('[role="dialog"]')).toContainElement(document.activeElement as HTMLElement));
    confirm.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(inDrawer().getByTestId('test-promote-a')).toHaveFocus());

    arrive({ ok: status < 300, status, statusText: String(status), json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response);
    expect(await inDrawer().findByTestId(next)).toHaveFocus();
    expect(within(screen.getByTestId('row')).getByTestId(next)).not.toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('in-drawer')).toBeNull());
  });
});
