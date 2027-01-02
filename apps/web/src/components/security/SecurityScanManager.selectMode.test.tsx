import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import SecurityScanManager from './SecurityScanManager';

it('the group of buttons says whether one or several devices can be chosen', async () => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, statusText: 'OK', json: async () => ({ data: [] }) });
  const user = userEvent.setup();
  render(<SecurityScanManager />);
  const group = within(await screen.findByRole('group', { name: 'Number of devices' }));
  const single = group.getByRole('button', { name: 'Single select' });
  const multi = group.getByRole('button', { name: 'Multi select' });
  expect(multi).toHaveAttribute('aria-pressed', 'true');
  expect(single).toHaveAttribute('aria-pressed', 'false');

  multi.focus();
  await user.tab({ shift: true });
  expect(single).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(single).toHaveAttribute('aria-pressed', 'true');
  expect(multi).toHaveAttribute('aria-pressed', 'false');
  expect(single).toHaveFocus();
});
