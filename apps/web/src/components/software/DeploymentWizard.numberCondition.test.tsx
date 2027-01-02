/** #13119: a deployment target built in the real target picker never holds a number nobody typed. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const ok = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
const sent = (path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith(path) && init?.method === 'POST').map(([, init]) => JSON.parse(String(init!.body)));

it('refuses the step until the number is typed, and sends the typed 0', async () => {
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/software/deployments' && init?.method === 'POST') return ok({ data: { id: 'dep-1' } });
    if (path === '/software/catalog') return ok({ data: [{ id: 'cat-m', name: 'VLC Media Player', vendor: 'VideoLAN', category: 'media' }] });
    if (path === '/software/catalog/cat-m/install-methods') {
      return ok({ data: [{ id: 'm-win', catalogId: 'cat-m', platform: 'windows', kind: 'winget', packageId: 'VideoLAN.VLC', enabled: true, createdAt: '2026-08-15T00:00:00.000Z' }] });
    }
    if (path.startsWith('/devices/options')) return ok({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } });
    if (path.startsWith('/filters/preview')) return ok({ data: { totalCount: 0, devices: [], evaluatedAt: '' } });
    return ok({ data: [] });
  });
  render(<DeploymentWizard initialCatalogId="cat-m" />);
  await screen.findByRole('radio', { name: /Latest \(recommended\)/ });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  // The first one is the choice of the target; the device list has an "Advanced" of its own.
  fireEvent.click(screen.getAllByRole('button', { name: 'Advanced' })[0]!);
  fireEvent.click(screen.getByRole('button', { name: 'Advanced Filter' }));
  fireEvent.click(screen.getByTestId('condition-field-button'));
  fireEvent.click(screen.getByTestId('condition-field-hardware.cpuCores'));

  expect(screen.getByTestId('value-number-input')).toHaveValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByTestId('deployment-target-filter-incomplete')).toHaveTextContent('"CPU Cores"');
  // Longer than the preview waits before it asks.
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(sent('/filters/preview')).toEqual([]);

  fireEvent.change(screen.getByTestId('value-number-input'), { target: { value: '0' } });
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Create Deployment' }));
  await waitFor(() => expect(sent('/software/deployments')).toHaveLength(1));
  expect(sent('/software/deployments')[0].targetFilter.conditions).toEqual([{ field: 'hardware.cpuCores', operator: 'equals', value: 0 }]);
});
