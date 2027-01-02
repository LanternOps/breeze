import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The AI chat dock stays over page changes and can use `useHashState` before the Patches page is
// even loaded: the listener it shares with the page then runs before any the page can add.
// Chromium calls the listeners on window in the order they were added, capture or not; jsdom calls
// capture first, so the flag is dropped here.
vi.hoisted(() => {
  for (const name of ['addEventListener', 'removeEventListener'] as const) {
    const original = window[name].bind(window) as (type: string, listener: unknown, options?: unknown) => void;
    window[name] = ((type: string, listener: unknown, options?: unknown) =>
      original(type, listener, type === 'hashchange' ? undefined : options)) as typeof window.addEventListener;
  }
});

vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }),
}));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

import { useHashState } from '../../lib/useHashState';

it('asks before a ring\'s input is dropped when another part of the page read the hash first', async () => {
  window.history.replaceState({}, '', '/patches#rings');
  renderHook(() => useHashState('', (hash) => hash));
  const { default: PatchesPage } = await import('./PatchesPage');
  render(<PatchesPage />);
  fireEvent.click(await screen.findByTestId('patch-new-ring'));
  const name = async () => (await screen.findByPlaceholderText('e.g. Pilot, Broad')) as HTMLInputElement;
  fireEvent.change(await name(), { target: { value: 'Pilot' } });
  for (const leave of [() => window.history.back(), () => { window.location.hash = '#jobs'; }]) {
    await act(async () => { leave(); await new Promise((done) => setTimeout(done, 50)); });
    expect(await screen.findByTestId('discard-ring-changes-dialog')).toBeInTheDocument();
    expect((await name()).value).toBe('Pilot');
    expect(window.location.hash).toBe('#rings/new');
    const dialog = screen.getByTestId('discard-ring-changes-dialog').closest('[role="dialog"]')!;
    fireEvent.click([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!);
    await waitFor(() => expect(screen.queryByTestId('discard-ring-changes-dialog')).not.toBeInTheDocument());
  }
}, 30_000); // the page is first loaded in the test
