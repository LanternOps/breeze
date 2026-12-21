import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// #12305: the Create/Edit Ring dialog on /patches holds a long form. A stray
// click outside it, Escape, the X or Cancel used to throw the input away.
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));

import PatchesPage from './PatchesPage';
import { fetchWithAuth } from '../../stores/auth';
import { useUiStore } from '../../stores/uiStore';

// The current table: the shared device list is off (PatchComplianceView.list.test.tsx covers it on).
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: false, settled: true }),
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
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

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const backdrop = () => document.querySelector('.dialog-backdrop') as HTMLElement;
const nameInput = () => screen.getByPlaceholderText('e.g. Pilot, Broad') as HTMLInputElement;
const ringDialog = () => screen.getAllByRole('dialog')[0];
const discardDialog = () => screen.queryByTestId('discard-ring-changes-dialog');

async function openNewRing() {
  render(<PatchesPage />);
  fireEvent.click(await screen.findByTestId('patch-new-ring'));
  await waitFor(() => expect(nameInput()).toBeInTheDocument());
}

async function openAndType() {
  await openNewRing();
  fireEvent.change(nameInput(), { target: { value: 'Pilot' } });
  await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(1));
}

describe('PatchesPage ring editor unsaved changes guard (#12305)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    window.history.replaceState({}, '', '/#rings');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
  });

  it('closes an untouched form on a backdrop click, with no prompt', async () => {
    await openNewRing();

    fireEvent.click(backdrop());

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(discardDialog()).not.toBeInTheDocument();
  });

  it('ignores a backdrop click once the form has changes, and keeps what was typed', async () => {
    await openAndType();

    fireEvent.click(backdrop());

    expect(ringDialog()).toBeInTheDocument();
    expect(nameInput().value).toBe('Pilot');
    expect(discardDialog()).not.toBeInTheDocument();
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(ringDialog(), { key: 'Escape' })],
    ['the close button', () => fireEvent.click(within(ringDialog()).getByRole('button', { name: /^close$/i }))],
    ['Cancel', () => fireEvent.click(within(ringDialog()).getByRole('button', { name: /^cancel$/i }))],
  ])('asks before %s discards changes: keep editing keeps the form, discard closes it', async (_label, dismiss) => {
    await openAndType();

    dismiss();
    const confirm = (await screen.findByTestId('discard-ring-changes-dialog')).closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(confirm).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => expect(discardDialog()).not.toBeInTheDocument());
    expect(nameInput().value).toBe('Pilot');

    dismiss();
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('opens an existing ring for edit as unchanged, so a backdrop click still closes it', async () => {
    const ring = {
      id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 3,
      deadlineDays: 7, gracePeriodHours: 4, categoryRules: [{ category: 'security', autoApprove: true }],
    };
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [ring] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<PatchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit pilot$/i }));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    expect(useUiStore.getState().dirtyFormCount).toBe(0);

    fireEvent.click(backdrop());

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(discardDialog()).not.toBeInTheDocument();
  });

  it('blocks keyboard shortcuts only while the edited form is open', async () => {
    await openAndType();
    expect(useUiStore.getState().dirtyFormCount).toBe(1);

    fireEvent.click(within(ringDialog()).getByRole('button', { name: /^cancel$/i }));
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));

    await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(0));
  });
});

describe('PatchesPage ring editor outcome switches (#14134)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    window.history.replaceState({}, '', '/#rings');
  });

  it('loads a ring\'s switches, and saves both when one is flipped', async () => {
    const ring = {
      id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 0,
      deadlineDays: null, gracePeriodHours: 4, categoryRules: [],
      holdFailingVersions: false, restorePreviousOnMissing: true,
    };
    let patchBody: Record<string, unknown> | null = null;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/update-rings/ring-1' && init?.method === 'PATCH') {
        patchBody = JSON.parse(String(init.body));
        return json({ data: ring });
      }
      if (url === '/update-rings') return json({ data: [ring] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<PatchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit pilot$/i }));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    expect(screen.getByTestId('ring-hold-failing-versions')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('ring-restore-previous-on-missing')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByTestId('ring-restore-previous-on-missing'));
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(patchBody).not.toBeNull());
    expect(patchBody).toMatchObject({ holdFailingVersions: false, restorePreviousOnMissing: false });
  });

  it('opens a ring the API returned without the fields with both on', async () => {
    const ring = { id: 'ring-2', name: 'Old', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 4 };
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [ring] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<PatchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit old$/i }));
    await waitFor(() => expect(nameInput().value).toBe('Old'));
    expect(screen.getByTestId('ring-hold-failing-versions')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ring-restore-previous-on-missing')).toHaveAttribute('aria-checked', 'true');
  });
});
