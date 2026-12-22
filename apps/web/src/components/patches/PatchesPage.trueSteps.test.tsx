import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Deploy keeps the chosen patches, and a bulk decline says what it clears.

const showToast = vi.fn();
vi.mock('../../components/shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import PatchesPage from './PatchesPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: false, settled: true }),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }),
}));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme Corp' }] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

const row = (id: string, title: string, approvalStatus: string, over: Record<string, unknown> = {}) => ({
  id, title, approvalStatus, severity: 'critical', source: 'microsoft', os: 'windows',
  releaseDate: '2026-04-01T00:00:00.000Z', ...over,
});
const PATCHES = [
  row('p-a', 'Alpha Update', 'approved', { outstandingDeviceCount: 3 }),
  row('p-b', 'Beta Update', 'approved'),
  row('p-c', 'Gamma Update', 'pending'),
];
const RING = { id: 'ring-1', name: 'Pilot', ringOrder: 0, deferralDays: 0, enabled: true, deviceCount: 4 };

type Decline = (id: string) => Response;
function serve(decline: Decline = (id) => json({ id, status: 'declined' })) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/update-rings') return json({ data: [RING] });
    if (url.startsWith('/patches?') || url.startsWith('/update-rings/ring-1/patches')) return json({ data: PATCHES });
    if (url.startsWith('/patches/compliance')) return json({ data: { totalDevices: 0, compliantDevices: 0, devices: [] } });
    const declined = /^\/patches\/([^/]+)\/decline$/.exec(url);
    if (declined) return decline(declined[1]!);
    return json({}, 404);
  });
}
const declines = () =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/decline'))
    .map(([url, init]) => [String(url).split('/')[2], JSON.parse(String(init?.body))]);
const tick = (title: string) => fireEvent.click(desktop().getByRole('button', { name: `Select ${title}` }));

async function open() {
  render(<PatchesPage />);
  await screen.findAllByText('Alpha Update');
}

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState({}, '', '/patches#patches');
});

describe('Deploy on approved patches', () => {
  it('opens the Compliance tab with the chosen patch named, and does not claim success', async () => {
    serve();
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));

    const choice = await screen.findByTestId('patch-install-choice');
    expect(within(choice).getByRole('heading')).toHaveTextContent('Install Alpha Update on…');
    // The bulk install takes devices, not patches: the page says what it really installs.
    expect(choice).toHaveTextContent(/every approved patch/i);
    // How many devices need it, with their names on click.
    expect(within(choice).getByTestId('patch-row-p-a-devices')).toHaveTextContent('3');
    expect(screen.getByTestId('patch-tab-compliance')).toHaveAttribute('aria-current', 'page');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }));
  });

  it('makes one call for the ticked patches and keeps all of the approved ones', async () => {
    serve();
    await open();
    tick('Alpha Update');
    tick('Beta Update');
    tick('Gamma Update');
    fireEvent.click(screen.getByTestId('patch-bulk-deploy'));

    const choice = await screen.findByTestId('patch-install-choice');
    expect(within(choice).getByRole('heading')).toHaveTextContent('Install 2 patches on…');
    expect(choice).toHaveTextContent('Alpha Update');
    expect(choice).toHaveTextContent('Beta Update');
    expect(choice).not.toHaveTextContent('Gamma Update');
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('keeps the choice across tabs until it is dismissed', async () => {
    serve();
    await open();
    fireEvent.click(desktop().getByTestId('patch-row-p-a-deploy'));
    await screen.findByTestId('patch-install-choice');
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    expect(screen.queryByTestId('patch-install-choice')).toBeNull();
    fireEvent.click(screen.getByTestId('patch-tab-compliance'));
    fireEvent.click(within(await screen.findByTestId('patch-install-choice')).getByTestId('patch-install-choice-dismiss'));
    expect(screen.queryByTestId('patch-install-choice')).toBeNull();
  });
});
