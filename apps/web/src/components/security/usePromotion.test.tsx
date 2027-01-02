import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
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
});
