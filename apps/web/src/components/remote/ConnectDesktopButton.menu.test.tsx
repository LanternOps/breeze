/**
 * Connect Desktop as an item of the host's menu (the device record at phone
 * width, #14902). The menu closes on the choice, so what follows shows beside it.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import ConnectDesktopButton from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';

const h = vi.hoisted(() => ({ allowed: true }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => h.allowed }) }));

const fetchMock = vi.mocked(fetchWithAuth);
const mount = (props: object = {}) => render(
  <ConnectDesktopButton
    deviceId="dev-1"
    {...props}
    renderMenu={({ label, hint, reason, start }) => (
      <button type="button" disabled={reason !== undefined} onClick={start}>{label}|{hint}|{reason}</button>
    )}
  />,
);
beforeEach(() => { h.allowed = true; fetchMock.mockReset(); });

it('draws only the host\'s menu, and says that it opens a new window', () => {
  mount();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button')).toHaveTextContent('Connect Desktop|(opens in a new window)|');
});

it('gives the host the reason it cannot start', () => {
  const { unmount } = mount({ disabled: true, disabledTitle: 'Device is offline' });
  expect(screen.getByRole('button')).toHaveTextContent(/\|Device is offline$/);
  unmount();
  h.allowed = false;
  mount();
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('button')).toHaveTextContent(/remote access/i);
});

it('says that a session is being made, starts one only, and shows a failure in the page', async () => {
  let fail: (reason: Error) => void = () => {};
  fetchMock.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  mount();
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByRole('status')).not.toBeEmptyDOMElement());
  expect(screen.getByRole('button')).toBeDisabled();
  const before = fetchMock.mock.calls.length;
  fireEvent.click(screen.getByRole('button'));
  expect(fetchMock.mock.calls.length).toBe(before);
  // Every request of the start fails, one after the other.
  for (let i = 0; i < 4 && !screen.queryByRole('alert'); i += 1) await act(async () => { fail(new Error('No route')); });
  expect(await screen.findByRole('alert')).toHaveTextContent(/^Connection failed: ./);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it('shows a refused session beside the menu', async () => {
  fetchMock.mockImplementation(async (url) => {
    if (url === '/remote/sessions') return Response.json({ id: 'sess-1' });
    if (url === '/remote/sessions/sess-1/desktop-connect-code') return Response.json({ code: 'code' });
    if (url === '/remote/sessions/sess-1') return Response.json({ status: 'denied' });
    return Response.json({ desktopAccess: null, hasRemoteAccessLauncher: false });
  });
  mount();
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByText('The user denied the remote connection.', {}, { timeout: 4000 })).toBeInTheDocument();
});
