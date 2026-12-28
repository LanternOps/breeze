import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import DeploymentWizard from './DeploymentWizard';

/** Shared by the DeploymentWizard suites that walk from the first step to the last. */
export const DEVICE_A = '11111111-1111-4111-8111-111111111111';
export const DEVICE_B = '22222222-2222-4222-8222-222222222222';
export const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

export const reply = (body: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type FetchMock = { mockImplementation(fn: Fetch): unknown; mock: { calls: unknown[][] } };

/** One org-owned package "Alpha App" 1.0 and two devices; `own` answers first. */
export function serveWizard(fetchMock: FetchMock, own: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined = () => undefined) {
  fetchMock.mockImplementation(async (url, init) => {
    const mine = own(url, init);
    if (mine) return mine;
    if (url === '/software/deployments' && init?.method === 'POST') return reply({ data: { id: 'dep-1' } });
    if (url === '/software/catalog') return reply({ data: [{ id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }] });
    if (url === '/software/catalog/cat-a/versions') return reply({ data: [{ id: 'v-a', version: '1.0', isLatest: true }] });
    if (url.startsWith('/devices/options?')) {
      const device = (id: string, hostname: string) => ({ id, hostname, displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null });
      return reply({
        data: [device(DEVICE_A, 'pc-a'), device(DEVICE_B, 'pc-b')],
        page: { nextCursor: null, returned: 2, total: 41, hasMore: false, observedAt: '' },
      });
    }
    return reply({ data: [] });
  });
}

export const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

/** Mounts with both devices preselected and goes to the Configure step. */
export async function openConfigure() {
  const view = render(<DeploymentWizard initialCatalogId="cat-a" initialDeviceIds={[DEVICE_A, DEVICE_B]} />);
  await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
  next();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
  next();
  return view;
}

export function sentDeployment(fetchMock: FetchMock): Record<string, unknown> | null {
  const call = fetchMock.mock.calls.find(([url, init]) => url === '/software/deployments' && (init as RequestInit)?.method === 'POST');
  return call ? JSON.parse(String((call[1] as RequestInit).body)) : null;
}
