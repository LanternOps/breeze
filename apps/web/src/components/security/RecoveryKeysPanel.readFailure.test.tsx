import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, runActionMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), runActionMock: vi.fn() }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchMock,
  registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/runAction', () => ({
  runAction: runActionMock,
  handleActionError: vi.fn(),
  ActionError: class ActionError extends Error {},
}));

import RecoveryKeysPanel from './RecoveryKeysPanel';

const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const keys = (deviceId: string, volumeMount: string) => ({
  data: {
    device: { id: deviceId, hostname: 'PC', os: 'windows' },
    keys: [{ id: `key-${deviceId}`, keyType: 'bitlocker_recovery_password', volumeMount, protectorId: 'p', status: 'active', escrowedAt: '2026-07-01T00:00:00Z', supersededAt: null }],
    accessHistory: [],
  },
});

describe('RecoveryKeysPanel, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); runActionMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s with Retry, never "no keys", and Retry shows the keys', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    render(<RecoveryKeysPanel deviceId="d1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByTestId('recovery-keys-error')).toHaveTextContent('The recovery keys could not be loaded');
    expect(screen.queryByText(/no recovery keys escrowed/i)).toBeNull();

    fetchMock.mockResolvedValueOnce(respond(200, keys('d1', 'C:')));
    retry.focus();
    fireEvent.click(retry);
    expect(screen.queryByTestId('recovery-keys-error-retry')).toBeNull();
    expect(await screen.findByText('C:')).toBeInTheDocument();
    expect(screen.queryByTestId('recovery-keys-error')).toBeNull();
    await waitFor(() => expect(document.activeElement).toHaveTextContent('Recovery Keys'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('says a refusal without Retry', async () => {
    fetchMock.mockResolvedValue(respond(403));
    render(<RecoveryKeysPanel deviceId="d1" />);
    expect(await screen.findByTestId('recovery-keys-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps a revealed key under a notice when the read after it fails', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, keys('d1', 'C:')));
    runActionMock.mockResolvedValue('111111-222222');
    render(<RecoveryKeysPanel deviceId="d1" />);
    fetchMock.mockResolvedValueOnce(respond(500));
    fireEvent.click(await screen.findByTestId('recovery-key-reveal-key-d1'));
    const retry = await screen.findByTestId('recovery-keys-refresh-retry');
    expect(screen.getByText('111111-222222')).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(respond(200, keys('d1', 'C:')));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('recovery-keys-refresh-failed')).toBeNull());
    expect(screen.getByText('111111-222222')).toBeInTheDocument();
  });

  it('drops the keys of another device, also when their answer comes late', async () => {
    fetchMock.mockResolvedValueOnce(respond(200, keys('d1', 'C:')));
    const { rerender } = render(<RecoveryKeysPanel deviceId="d1" />);
    await screen.findByText('C:');
    let answer: (res: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    rerender(<RecoveryKeysPanel deviceId="d2" />);
    expect(screen.queryByText('C:')).toBeNull();
    fetchMock.mockResolvedValueOnce(respond(500));
    rerender(<RecoveryKeysPanel deviceId="d3" />);
    await screen.findByTestId('recovery-keys-error');
    await act(async () => { answer(respond(200, keys('d2', 'D:'))); });
    expect(screen.queryByText('D:')).toBeNull();
  });
});
