import '@/lib/i18n';

import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PossibleReplacementBanner from './PossibleReplacementBanner';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { permissions: actions.length ? actions.map((action) => ({ resource: 'devices', action })) : undefined } as never });
const message = () => screen.getByTestId('possible-replacement-message');
const ASKS = 'This device may replace PC-OLD — review and remove the old row.';
const SAYS = 'This device may replace PC-OLD.';

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({ id: 'old', hostname: 'PC-OLD', displayName: null, status: 'offline' }));
});

describe('the sentence about a possible replacement by permission', () => {
  it('asks a person who may remove a device to do it', async () => {
    signIn('read', 'delete');
    render(<PossibleReplacementBanner possibleReplacementOfDeviceId="old" />);
    expect(await screen.findByTestId('possible-replacement-decommission')).toBeInTheDocument();
    expect(message()).toHaveTextContent(ASKS);
  });

  it('tells everyone else what it is, and asks nothing, also while the permissions are not known', async () => {
    signIn();
    render(<PossibleReplacementBanner possibleReplacementOfDeviceId="old" />);
    await screen.findByText(SAYS);
    act(() => signIn('read'));
    expect(message().textContent).toBe(SAYS);
    expect(screen.queryByTestId('possible-replacement-decommission')).toBeNull();
    expect(screen.getByTestId('possible-replacement-link')).toBeInTheDocument();
  });
});
