import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TicketPushoverSettings from './TicketPushoverSettings';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: mocks.fetchWithAuth }));

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const KEY = 'u'.repeat(30);

beforeEach(() => {
  mocks.fetchWithAuth.mockReset();
});

describe('TicketPushoverSettings', () => {
  it('shows whether a key is set without ever receiving the key', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: true }));
    render(<TicketPushoverSettings />);
    await waitFor(() => expect(screen.getByTestId('ticket-pushover-status').textContent).not.toBe(''));
    expect(screen.getByTestId('ticket-pushover-remove')).toBeTruthy();
    expect(mocks.fetchWithAuth).toHaveBeenCalledWith('/users/me/ticket-pushover');
  });

  it('rejects a malformed key without calling the API, then saves a valid one with PUT', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: false }));
    render(<TicketPushoverSettings />);
    await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(1));

    await userEvent.type(screen.getByTestId('ticket-pushover-key'), 'short');
    await userEvent.click(screen.getByTestId('ticket-pushover-save'));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(1);

    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: true }));
    await userEvent.clear(screen.getByTestId('ticket-pushover-key'));
    await userEvent.type(screen.getByTestId('ticket-pushover-key'), KEY);
    await userEvent.click(screen.getByTestId('ticket-pushover-save'));
    await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2));
    const [path, init] = mocks.fetchWithAuth.mock.calls[1]!;
    expect(path).toBe('/users/me/ticket-pushover');
    expect(init).toMatchObject({ method: 'PUT', body: JSON.stringify({ userKey: KEY }) });
    expect((screen.getByTestId('ticket-pushover-key') as HTMLInputElement).value).toBe('');
  });

  it('removes the key with DELETE', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: true }));
    render(<TicketPushoverSettings />);
    await waitFor(() => expect(screen.getByTestId('ticket-pushover-remove')).toBeTruthy());
    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: false }));
    await userEvent.click(screen.getByTestId('ticket-pushover-remove'));
    await waitFor(() => expect(mocks.fetchWithAuth.mock.calls[1]![1]).toMatchObject({ method: 'DELETE' }));
  });
});

describe('TicketPushoverSettings: names', () => {
  it('names the key', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce(ok({ userKeySet: false }));
    render(<TicketPushoverSettings />);
    await waitFor(() => expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('ticket-pushover-key')).toHaveAccessibleName('30-character Pushover user key');
  });
});

describe('TicketPushoverSettings: a failed read', () => {
  it('can be tried again', async () => {
    mocks.fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) }).mockResolvedValue(ok({ userKeySet: true }));
    render(<TicketPushoverSettings />);
    await userEvent.click(await screen.findByTestId('ticket-pushover-load-retry'));
    expect(await screen.findByTestId('ticket-pushover-remove')).toBeTruthy();
    expect(screen.queryByTestId('ticket-pushover-load-error')).toBeNull();
    expect(screen.getByTestId('ticket-pushover-settings').contains(document.activeElement)).toBe(true);
  });

  it('a late answer does not undo what a save has said meanwhile', async () => {
    let late: (value: unknown) => void = () => {};
    mocks.fetchWithAuth
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
      .mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }))
      .mockResolvedValue(ok({ userKeySet: true }));
    render(<TicketPushoverSettings />);
    await userEvent.click(await screen.findByTestId('ticket-pushover-load-retry'));
    await userEvent.type(screen.getByTestId('ticket-pushover-key'), KEY);
    await userEvent.click(screen.getByTestId('ticket-pushover-save'));
    expect(await screen.findByTestId('ticket-pushover-remove')).toBeTruthy();
    late(ok({ userKeySet: false }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('ticket-pushover-remove')).toBeTruthy();
  });
});

it('says nothing when the session ended, also after Retry', async () => {
  mocks.fetchWithAuth.mockResolvedValueOnce(new Response('{}', { status: 500 })).mockResolvedValue(new Response('{}', { status: 401 }));
  render(<TicketPushoverSettings />);
  await userEvent.click(await screen.findByTestId('ticket-pushover-load-retry'));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2);
});
