import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import '@/lib/i18n';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { factsNamed, securityStatusFixture } from './securityTestFixtures';

// The list says whether a key is escrowed; the keys themselves stay in the
// drawer and behind their own permission (#15690). The panel is the real one.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import EncryptionPage from './EncryptionPage';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'encryption-list';
const KEYS_URL = `/security/encryption/devices/${uuid(1)}/recovery-keys`;

beforeEach(() => {
  fetchMock.mockReset();
  forgetDeviceFacts();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/security/encryption');
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'read' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [] } as never);
});

it('the drawer opens from the same action and recovery keys need their own permission, as before', async () => {
  const rows = [summary(1, { projections: { securityStatus: securityStatusFixture() } })];
  const server = serveDeviceList(fetchMock, () => ({ rows, total: 1 }), (url) =>
    factsNamed(url) ?? (url === KEYS_URL ? json({ error: 'Forbidden' }, 403) : json({ data: [] })));
  render(<EncryptionPage />);
  await screen.findByTestId(`${LIST}-table`);
  const keyReads = () => server.calls.filter((call) => call.url.includes('recovery-keys')).map((call) => call.url);
  expect(keyReads()).toEqual([]);

  fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(1)}`)[0]!);
  await screen.findByTestId('encryption-details');
  await waitFor(() => expect(keyReads()).toEqual([KEYS_URL]));
  // The refusal is the panel's own: the list and its Recovery key column stay.
  expect(await screen.findByTestId('recovery-keys-denied')).toBeInTheDocument();
  expect(screen.getAllByTestId(`encryption-escrow-${uuid(1)}`)[0]).toHaveTextContent('Escrowed');
});
