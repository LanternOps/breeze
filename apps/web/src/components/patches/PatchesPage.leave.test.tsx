import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// Back from /patches to another page: this page is still mounted, with its real
// lists, when the address is already the other page's (#14895).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { withCatalog } from './patchCatalogTestKit';

const RING = '11111111-1111-4111-8111-111111111111';
const PATCH = '22222222-2222-4222-8222-222222222222';
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-a', name: 'Alpha Org' }] } as never);
  serveDeviceList(withCatalog(vi.mocked(fetchWithAuth)), () => ({ rows: [summary(1, { orgId: 'org-a', orgName: 'Alpha Org' })], total: 1 }), (url) => {
    if (url === '/update-rings') return json({ data: [{ id: RING, name: 'Broad', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } }] });
    if (url.includes('/patches?view=catalog')) return json({ data: [{ id: PATCH, title: 'Edge 131', severity: 'low', source: 'microsoft', os: 'windows', approvalStatus: 'pending' }] });
    return json({ data: [] });
  });
});

const PATCHES = '#patches&patches.q=edge';
const OTHERS = ['/quick-support', '/quick-support#123456789', '/security/vulnerabilities#status=active&severity=critical', '/devices/1#patches'];
const VIEWS: Array<[string, () => unknown]> = [
  [PATCHES, () => screen.findAllByText('Edge 131')],
  [`#patches&ring=${RING}&patches.q=edge`, () => screen.findAllByText('Edge 131')],
  ['', () => screen.findByTestId('patch-compliance-list-table')],
  [`#ring=${RING}&patches.q=edge`, () => screen.findByTestId('patch-compliance-list-table')],
  [`#compliance&patch=${PATCH}&ring=${RING}`, () => screen.findByTestId('patch-compliance-list-table')],
  ['#compliance&status=failed', () => screen.findByTestId('patch-compliance-list-table')],
];

it.each(VIEWS.flatMap(([hash, ready]) => OTHERS.map((other) => [hash, other, ready] as const)))('Back from "%s" to %s writes nothing into its address', async (hash, other, ready) => {
  window.history.replaceState({}, '', other);
  window.history.pushState({}, '', `/patches${hash}`);
  render(<PatchesPage />);
  await ready();
  await act(() => wait(20));
  await act(async () => { window.history.back(); await wait(80); });
  await waitFor(() => expect(window.location.pathname).not.toBe('/patches'));
  expect(window.location.pathname + window.location.hash).toBe(other);
});
