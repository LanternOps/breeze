// What the list of update rings asks for, shows and offers, and the links out of it and to it.
// Written against the page's own table, and unchanged by the move to the shared list.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});
vi.mock('../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import PatchesPage from './PatchesPage';
import UpdateRingList, { type UpdateRingItem } from './UpdateRingList';

const RING = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ring = (id: string, name: string, over: Partial<UpdateRingItem> = {}): UpdateRingItem => ({
  id, name, description: null, enabled: true, ringOrder: 1, deferralDays: 7, deadlineDays: null, gracePeriodHours: 4, deviceCount: 12, ...over,
});
const headers = () => screen.getAllByRole('columnheader').map((th) => {
  const shown = th.cloneNode(true) as HTMLElement;
  shown.querySelectorAll('.sr-only').forEach((hint) => hint.remove());
  return shown.textContent?.trim() ?? '';
});
const rowNames = () => screen.getAllByRole('row').slice(1).map((row) => /Broad|Pilot|Alpha/.exec(row.textContent ?? '')?.[0]);
const reads = () => fetchWithAuth.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET').map(([url]) => String(url));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/patches#rings');
  useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true, error: null } as never);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => new Response(JSON.stringify(
    url === '/update-rings' ? { data: [ring(OTHER, 'Pilot', { ringOrder: 1 }), ring(RING, 'Broad', { ringOrder: 2 })] }
      : url === `/update-rings/${RING}` ? { data: ring(RING, 'Broad', { ringOrder: 2 }) }
        : url === '/update-rings/held-indefinitely' ? { data: [{ ringId: RING, patchCount: 3, deviceCount: 2 }] }
          : url.endsWith('/linked-policies') ? { data: [] } : { data: [] })));
});

describe('the list of update rings', () => {
  it('shows these columns in this order, and the rings in their own', () => {
    render(<UpdateRingList rings={[ring('b', 'Pilot', { ringOrder: 1 }), ring('a', 'Broad', { ringOrder: 2 }), ring('c', 'Alpha', { ringOrder: 2 })]} />);
    expect(headers().slice(0, 8)).toEqual(['Order', 'Ring', 'Deferral', 'Deadline', 'Auto-approve', 'Held indefinitely', 'Devices', 'Updated']);
    expect(rowNames()).toEqual(['Pilot', 'Broad', 'Alpha']);
  });

  it('a click on the name chooses the ring, and nobody is offered what the page does not pass', () => {
    const onSelect = vi.fn();
    render(<UpdateRingList rings={[ring(RING, 'Broad')]} onSelect={onSelect} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Broad/ })[0]!);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: RING }));
    expect(screen.queryByRole('button', { name: /^(Edit|Delete) / })).toBeNull();
  });

  it('the command palette opens the rings with one read of them and one of what they hold', async () => {
    render(<PatchesPage />);
    await screen.findAllByText('Broad');
    await waitFor(() => expect(reads()).toContain('/update-rings/held-indefinitely'));
    expect(reads().filter((url) => url === '/update-rings')).toHaveLength(1);
  });

  it('the number of held patches opens exactly those patches', async () => {
    render(<PatchesPage />);
    const [link] = await screen.findAllByRole('link', { name: /^3 held indefinitely in Broad \(devices waiting: 2\)/ });
    expect(link).toHaveAttribute('href', `#patches&held=${RING}`);
    fireEvent.click(link!);
    expect(await screen.findByTestId('patches-held-notice')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#patches&held=${RING}`);
  });

  it('a click on the name opens the patches of the ring', async () => {
    render(<PatchesPage />);
    const row = (await screen.findAllByRole('row')).find((one) => one.textContent?.includes('Broad'))!;
    fireEvent.click(within(row).getByRole('button', { name: /^Broad/ }));
    await waitFor(() => expect(window.location.hash).toMatch(new RegExp(`^#patches&ring=${RING}`)));
    expect(window.location.hash).not.toContain('rings.');
  });
});
