import '../../lib/i18n';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import NotificationChannelList, { type NotificationChannel } from './NotificationChannelList';

const channel = (id: string, name: string) => ({ id, name, type: 'email', enabled: true, config: { recipients: ['ops@example.com'] } }) as unknown as NotificationChannel;

it('each button of a channel says what it does and to which channel', async () => {
  let finish: () => void = () => {};
  const onTest = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  render(<NotificationChannelList channels={[channel('1', 'Night shift'), channel('2', 'Day shift')]} onTest={onTest} onEdit={vi.fn()} onDelete={vi.fn()} />);
  for (const name of ['Night shift', 'Day shift']) {
    for (const action of ['Test', 'Edit', 'Delete']) expect(screen.getByRole('button', { name: `${action}: ${name}` })).toBeInTheDocument();
  }
  await userEvent.click(screen.getByRole('button', { name: 'Test: Night shift' }));
  expect(screen.getByRole('button', { name: 'Testing: Night shift' })).toBeInTheDocument();
  await act(async () => finish());
  expect(screen.getByRole('button', { name: 'Test: Night shift' })).toBeInTheDocument();
});
