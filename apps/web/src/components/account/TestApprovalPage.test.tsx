import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (pick: (s: unknown) => unknown) => pick({ user: { name: 'Test User', email: 'user@example.com' } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TestApprovalPage from './TestApprovalPage';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 201): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: async () => payload }) as unknown as Response;
const sent = (pushSentToDeviceCount: number, registeredDeviceCount: number) =>
  answer({ approvalId: 'a', expiresAt: '2026-03-05T12:00:00.000Z', pushSentToDeviceCount, registeredDeviceCount, errors: 0 });

function send() {
  render(<TestApprovalPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Send test approval to my phone' }));
}

beforeEach(() => vi.clearAllMocks());

describe('TestApprovalPage', () => {
  it('says to how many phones it went', async () => {
    fetchMock.mockResolvedValue(sent(1, 2));
    send();
    expect(await screen.findByRole('status')).toHaveTextContent('Sent. Check your phone within a few seconds.Push delivered to 1 of 2 registered devices.');
  });

  it('does not say "Sent" when no push went out', async () => {
    fetchMock.mockResolvedValue(sent(0, 2));
    send();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('No push notification could be sent to your registered devices. Open the Breeze Mobile app within 60 seconds to see the test approval.');
    expect(status).not.toHaveTextContent('Sent.');
  });

  it('says when no phone is registered', async () => {
    fetchMock.mockResolvedValue(sent(0, 0));
    send();
    expect(await screen.findByRole('status')).toHaveTextContent('We don\'t see a registered Breeze Mobile device');
  });

  it('shows why the server refused, and no browser error when no answer came', async () => {
    fetchMock.mockResolvedValueOnce(answer({ error: 'Too many test approvals. Please wait a moment and try again.' }, 429));
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many test approvals.');
    fetchMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Send test approval to my phone' }));
    expect(await screen.findByText('We could not send a test approval. Please try again.')).toBeInTheDocument();
  });

  it('hands an ended session to the sign-in page', async () => {
    fetchMock.mockResolvedValue(answer({}, 401));
    send();
    await vi.waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
