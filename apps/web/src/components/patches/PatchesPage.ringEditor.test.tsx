import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// #12305, #14905: the ring editor is a long form with an address of its own. No way out of it
// throws the input away without asking.
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));

import PatchesPage from './PatchesPage';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { useUiStore } from '../../stores/uiStore';

vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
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

const RING = {
  id: 'ring-1', name: 'Pilot', description: null, enabled: true, ringOrder: 1, deferralDays: 3,
  deadlineDays: 7, gracePeriodHours: 4, categoryRules: [{ category: 'security', autoApprove: true }],
};
const serve = (rings: () => Response) => fetchMock.mockImplementation(async (input) => {
  const url = String(input);
  if (url === '/update-rings') return rings();
  if (url.startsWith('/patches')) return json({ data: [] });
  return json({}, false, 404);
});

const nameInput = () => screen.getByPlaceholderText('e.g. Pilot, Broad') as HTMLInputElement;
const discardDialog = () => screen.queryByTestId('discard-ring-changes-dialog');
const editor = () => screen.queryByTestId('ring-editor');
const go = (hash: string) => act(async () => { window.location.hash = hash; await new Promise((done) => setTimeout(done, 20)); });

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

describe('PatchesPage ring editor in the address (#14905)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    window.history.replaceState({}, '', '/patches#rings');
    serve(() => json({ data: [RING] }));
  });

  it('opens a ring as a page of its own, whose address opens the same ring again', async () => {
    const first = render(<PatchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit pilot$/i }));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    expect(window.location.hash).toBe('#rings/ring-1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Edit update ring' })).toBeInTheDocument();
    expect(screen.queryByTestId('patch-tab-rings')).not.toBeInTheDocument();

    first.unmount();
    render(<PatchesPage />);
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
  });

  it('opens the form for a new ring from its address, with the next free order', async () => {
    window.history.replaceState({}, '', '/patches#rings/new');
    render(<PatchesPage />);
    await waitFor(() => expect(nameInput().value).toBe(''));
    expect(screen.getByRole('heading', { level: 1, name: 'Create update ring' })).toBeInTheDocument();
    expect((screen.getByLabelText('Rollout order') as HTMLInputElement).value).toBe('2');
  });

  it('says that a ring is not there, with the way to the list', async () => {
    window.history.replaceState({}, '', '/patches#rings/ring-gone');
    render(<PatchesPage />);
    fireEvent.click(await screen.findByTestId('ring-editor-not-found-home'));
    expect(await screen.findByTestId('ring-edit-ring-1')).toBeInTheDocument();
    expect(editor()).not.toBeInTheDocument();
  });

  it('says that the rings could not be read, and opens the ring after Retry', async () => {
    let answer = json({}, false, 500);
    serve(() => answer);
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    render(<PatchesPage />);
    const failed = await screen.findByTestId('ring-editor-failed');
    answer = json({ data: [RING] });
    fireEvent.click(within(failed).getByRole('button'));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
  });
});

describe('PatchesPage ring editor unsaved changes guard (#12305)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    window.history.replaceState({}, '', '/patches#rings');
    serve(() => json({ data: [] }));
  });

  it('leaves an untouched form with no question', async () => {
    await openNewRing();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(discardDialog()).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#rings');
  });

  it.each([
    ['Cancel', () => { fireEvent.click(screen.getByRole('button', { name: /^cancel$/i })); }],
    ['the link to the list', () => { fireEvent.click(screen.getByTestId('ring-editor-back')); }],
    ['Back', () => { window.history.back(); }],
  ])('asks before %s discards changes: keep editing keeps the form and its address, discard leaves', async (_label, leave) => {
    await openAndType();

    leave();
    const confirm = (await screen.findByTestId('discard-ring-changes-dialog')).closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(confirm).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => expect(discardDialog()).not.toBeInTheDocument());
    expect(nameInput().value).toBe('Pilot');
    expect(window.location.hash).toBe('#rings/new');

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(useUiStore.getState().dirtyFormCount).toBe(0);
  });

  it('asks before a link to another tab, and follows it after Discard', async () => {
    await openAndType();
    await go('#jobs');
    expect(nameInput().value).toBe('Pilot');
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
    await waitFor(() => expect(screen.getByTestId('patch-tab-jobs')).toHaveAttribute('aria-current', 'page'));
    expect(window.location.hash).toBe('#jobs');
  });

  it('asks once before a link to another page, and stays', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await openAndType();
    const link = document.createElement('a');
    link.href = '/devices';
    document.body.append(link);
    expect(fireEvent.click(link)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    link.remove();
    ask.mockRestore();
  });

  it('opens an existing ring as unchanged', async () => {
    serve(() => json({ data: [RING] }));
    render(<PatchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^edit pilot$/i }));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    expect(useUiStore.getState().dirtyFormCount).toBe(0);
    fireEvent.click(screen.getByTestId('ring-editor-back'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(discardDialog()).not.toBeInTheDocument();
  });

  it('keeps what was typed when the save fails, and goes to the list without a question when it worked', async () => {
    let saved = json({ error: 'no' }, false, 500);
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/update-rings' && init?.method === 'POST') return saved;
      if (url === '/update-rings') return json({ data: [] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    await openAndType();
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(screen.getByTestId('ring-form-submit')).toBeEnabled());
    expect(nameInput().value).toBe('Pilot');

    saved = json({ data: { ...RING } });
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(discardDialog()).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#rings');
  });
});

describe('PatchesPage ring editor outcome switches (#14134)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    window.history.replaceState({}, '', '/patches#rings');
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
