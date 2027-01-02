// The update rings as the shared list: order, sort, search, pages, the row's actions and the address.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth }));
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

const idOf = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const ring = (n: number, name: string, over: Partial<UpdateRingItem> = {}): UpdateRingItem => ({
  id: idOf(n), name, description: null, enabled: true, ringOrder: n, deferralDays: 7, deadlineDays: null, gracePeriodHours: 4, deviceCount: 10, ...over,
});
const RINGS = [ring(1, 'Pilot', { deviceCount: 30, description: 'IT first' }), ring(2, 'Broad', { deviceCount: 9 }), ring(3, 'Critical', { deviceCount: 100 })];
const names = () => screen.queryAllByTestId(/^update-rings-table-row-/).map((tr) => within(tr).getAllByRole('button')[0]!.textContent?.replace('IT first', ''));
const openMenu = (id: string) => fireEvent.click(within(screen.getByTestId(`update-rings-table-row-${id}`)).getByTestId(`update-rings-menu-${id}`));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/patches#rings');
  useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [], organizationsLoaded: true, error: null } as never);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => new Response(JSON.stringify(
    url === '/update-rings' ? { data: RINGS } : url.startsWith(`/update-rings/${idOf(1)}`) ? { data: RINGS[0] } : { data: [] })));
});

describe('the list of update rings', () => {
  it('starts in the rollout order, says so in the header, and sorts all rings by another one', () => {
    render(<UpdateRingList rings={RINGS} />);
    expect(names()).toEqual(['Pilot', 'Broad', 'Critical']);
    expect(screen.getByRole('columnheader', { name: /^Order/ })).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(screen.getByTestId('update-rings-table-sort-devices'));
    expect(names()).toEqual(['Broad', 'Pilot', 'Critical']);
    expect(window.location.hash).toContain('rings.sort=devices.asc');
  });

  it('the header "Held indefinitely" says what is counted, and so does the choice of columns', () => {
    render(<UpdateRingList rings={RINGS} />);
    const help = screen.getByRole('button', { name: 'About Held indefinitely' });
    act(() => help.focus());
    expect(help).toHaveAccessibleDescription(/^Pending patches with no release date/);
    fireEvent.click(screen.getByTestId('update-rings-columns-trigger'));
    expect(screen.getByTestId('update-rings-columns-option-heldIndefinitely')).toHaveTextContent(/Pending patches with no release date/);
  });

  it('finds a ring by its name or its description, and keeps the text in the address', async () => {
    render(<UpdateRingList rings={RINGS} />);
    fireEvent.change(screen.getByPlaceholderText('Search rings...'), { target: { value: 'it FIRST' } });
    await waitFor(() => expect(names()).toEqual(['Pilot']));
    expect(window.location.hash).toContain('rings.q=it%20FIRST');
  });

  it('says how many of how many rings are shown', () => {
    render(<UpdateRingList rings={Array.from({ length: 60 }, (_, n) => ring(n + 1, `Ring ${n + 1}`))} />);
    expect(screen.getByTestId('update-rings-pager-range')).toHaveTextContent('1–50 of 60');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(names()).toHaveLength(10);
  });

  it('has Edit beside the row and Delete in its menu', async () => {
    const [onEdit, onDelete] = [vi.fn(), vi.fn()];
    render(<UpdateRingList rings={RINGS} onEdit={onEdit} onDelete={onDelete} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit Broad' })[0]!);
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith(RINGS[1]));
    expect(screen.queryByText('Delete')).toBeNull();
    openMenu(idOf(2));
    fireEvent.click(await screen.findByTestId(`update-rings-action-delete-${idOf(2)}`));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(RINGS[1]));
  });

  it('shows both disabled, with the reason, to someone who may only read the rings', async () => {
    const [onEdit, onDelete] = [vi.fn(), vi.fn()];
    render(<UpdateRingList rings={RINGS} onEdit={onEdit} onDelete={onDelete} manageDisabledReason="Rings belong to the partner" />);
    const edit = screen.getByTestId(`update-rings-table-row-${idOf(2)}`).querySelector(`[data-testid="update-rings-inline-edit-${idOf(2)}"]`)!;
    expect(edit).toHaveAccessibleDescription('Rings belong to the partner');
    fireEvent.click(edit);
    openMenu(idOf(2));
    fireEvent.click(await screen.findByTestId(`update-rings-action-delete-${idOf(2)}`));
    expect(onEdit).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('keeps the search and the order when a ring was opened and closed again', async () => {
    window.history.replaceState(null, '', '/patches#rings&rings.q=i&rings.sort=devices.desc');
    render(<PatchesPage />);
    await waitFor(() => expect(names()).toEqual(['Critical', 'Pilot']));
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit Pilot' })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(names()).toEqual(['Critical', 'Pilot']));
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit Pilot' })[0]!);
    fireEvent.click(await screen.findByTestId('ring-editor-back'));
    await waitFor(() => expect(names()).toEqual(['Critical', 'Pilot']));
  });

  it('keeps the search and the order when a ring was saved', async () => {
    window.history.replaceState(null, '', '/patches#rings&rings.q=i&rings.sort=devices.desc');
    render(<PatchesPage />);
    await waitFor(() => expect(names()).toEqual(['Critical', 'Pilot']));
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit Pilot' })[0]!);
    fireEvent.click(await screen.findByTestId('ring-form-submit'));
    await waitFor(() => expect(names()).toEqual(['Critical', 'Pilot']));
  });
});
