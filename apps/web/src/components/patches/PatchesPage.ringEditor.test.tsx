import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// Chromium calls the listeners on window in the order they were added, capture or not; jsdom
// calls capture first. Without the flag jsdom keeps the order of the browser.
vi.hoisted(() => {
  for (const name of ['addEventListener', 'removeEventListener'] as const) {
    const original = window[name].bind(window) as (type: string, listener: unknown, options?: unknown) => void;
    window[name] = ((type: string, listener: unknown, options?: unknown) =>
      original(type, listener, type === 'hashchange' ? undefined : options)) as typeof window.addEventListener;
  }
});

// #12305, #14905: the ring editor is a long form with an address of its own. No way out of it
// throws the input away without asking.
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));

import PatchesPage from './PatchesPage';
import { withCatalog } from './patchCatalogTestKit';
import RingEditor from './RingEditor';
import { showToast } from '../shared/Toast';
import { fetchWithAuth } from '../../stores/auth';
import { applyOrgSwitch } from '../../lib/orgSwitch';
import { useUiStore } from '../../stores/uiStore';

vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: access.partnerWide } }) }));
const orgStore = vi.hoisted(() => ({ selectOrganization: vi.fn(), recordRecentOrg: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [], ...orgStore });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});
const access = vi.hoisted(() => ({ permissions: [] as unknown[] | undefined, mayWrite: true, partnerWide: true }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({
    permissions: access.permissions,
    can: (resource: string, action: string) => access.permissions !== undefined && (access.mayWrite || `${resource}.${action}` !== 'devices.write'),
  }),
  hasPermission: () => true,
}));

beforeEach(() => { Object.assign(access, { permissions: [], mayWrite: true, partnerWide: true }); });

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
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

  it('says that a viewer without the permission may not open the form of a ring', async () => {
    access.mayWrite = false;
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    render(<PatchesPage />);
    expect(await screen.findByTestId('ring-editor-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('ring-form-submit')).not.toBeInTheDocument();
  });

  it('gives the reason to a viewer without access to all organizations', async () => {
    access.partnerWide = false;
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    render(<PatchesPage />);
    expect(await screen.findByTestId('ring-editor-denied')).toHaveTextContent(/organizations/i);
    expect(screen.queryByTestId('ring-form-submit')).not.toBeInTheDocument();
  });

  it('waits while the permissions are not known, and then opens the ring', async () => {
    access.permissions = undefined;
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    const view = render(<PatchesPage />);
    expect(await screen.findByTestId('ring-editor-loading')).toBeInTheDocument();
    access.permissions = [];
    view.rerender(<PatchesPage />);
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
  });
});

describe('PatchesPage ring editor and Back (#14905)', () => {
  // Stands in for Astro's router: a step that reaches it reads the whole page again.
  // Like the router, it ignores an entry without a state.
  const reread = vi.fn();
  const router = (event: PopStateEvent) => { if (event.state) reread(); };
  const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  beforeEach(() => {
    vi.clearAllMocks();
    useUiStore.setState({ dirtyFormCount: 0 });
    delete (window as { __breezeSamePageHistory?: unknown }).__breezeSamePageHistory;
    // eslint-disable-next-line no-new-func -- the shipped script, which every layout loads before the router
    new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
    window.addEventListener('popstate', router, true);
    document.dispatchEvent(new Event('astro:after-swap'));
    window.history.pushState({ index: 1 }, '', '/patches');
    serve(() => json({ data: [RING] }));
  });
  afterEach(() => window.removeEventListener('popstate', router, true));

  it('steps back from a ring and from the tab without reading the page again', async () => {
    render(<PatchesPage />);
    await go('#rings');
    fireEvent.click(await screen.findByTestId('ring-edit-ring-1'));
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    window.history.back();
    await settle();
    expect(await screen.findByTestId('ring-edit-ring-1')).toBeInTheDocument();
    window.history.back();
    await settle();
    expect(window.location.hash).toBe('');
    expect(reread).not.toHaveBeenCalled();
  });

  it('asks once, in the page, when Back would lose what was typed', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<PatchesPage />);
    await go('#rings/new');
    fireEvent.change(nameInput(), { target: { value: 'Pilot' } });
    await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(1));
    window.history.back();
    await settle();
    expect(await screen.findByTestId('discard-ring-changes-confirm')).toBeInTheDocument();
    expect(nameInput().value).toBe('Pilot');
    expect(ask).not.toHaveBeenCalled();
    expect(reread).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  it('gives the entry of the list its state, so a later Back from another page works', async () => {
    render(<PatchesPage />);
    await go('#rings/ring-1');
    fireEvent.click(await screen.findByTestId('ring-editor-back'));
    await settle();
    expect(window.location.hash).toBe('#rings');
    expect(window.history.state).not.toBeNull();
  });

  it('does not open an empty form again on Back after a ring was created', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: init?.method === 'POST' ? RING : [RING] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    render(<PatchesPage />);
    await go('#rings');
    await go('#rings/new');
    fireEvent.change(nameInput(), { target: { value: 'Pilot' } });
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#rings');
    window.history.back();
    await settle();
    expect(editor()).not.toBeInTheDocument();
    expect(await screen.findByTestId('ring-edit-ring-1')).toBeInTheDocument();
  });

  it.each([
    ['Back', () => { window.history.back(); }],
    ['Cancel', () => { fireEvent.click(screen.getByRole('button', { name: /^cancel$/i })); }],
    ['the link to the list', () => { fireEvent.click(screen.getByTestId('ring-editor-back')); }],
  ])('does not open the discarded form again on the next Back: %s', async (_label, leave) => {
    render(<PatchesPage />);
    await go('#rings');
    await go('#rings/new');
    fireEvent.change(nameInput(), { target: { value: 'Pilot' } });
    await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(1));
    leave();
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
    await settle();
    expect(window.location.hash).toBe('#rings');
    expect(editor()).not.toBeInTheDocument();
    window.history.back();
    await settle();
    expect(editor()).not.toBeInTheDocument();
  });

  it('stays with the input when Back leads to another page and the person stays', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    window.history.replaceState({ index: 1 }, '', '/devices');
    window.history.pushState({ index: 2 }, '', '/patches#rings/new');
    render(<PatchesPage />);
    fireEvent.change(await screen.findByPlaceholderText('e.g. Pilot, Broad'), { target: { value: 'Pilot' } });
    await waitFor(() => expect(useUiStore.getState().dirtyFormCount).toBe(1));
    window.history.back();
    await settle();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(window.location.pathname + window.location.hash).toBe('/patches#rings/new');
    expect(nameInput().value).toBe('Pilot');
    expect(discardDialog()).not.toBeInTheDocument();
    expect(reread).not.toHaveBeenCalled();
    ask.mockRestore();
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
    expect(window.location.hash).toMatch(/^#jobs(&jobs\.size=50)?$/);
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

  it('keeps what was typed when the rings are read again without the ring', async () => {
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    const editorWith = (rings: typeof RING[], loading: boolean) => (
      <RingEditor target="ring-1" rings={rings} loading={loading} failure={null} onRetry={vi.fn()} mayEdit onSave={vi.fn()} onSaved={vi.fn()} previewHeld={vi.fn()} />
    );
    const view = render(editorWith([RING], false));
    fireEvent.change(nameInput(), { target: { value: 'Pilot two' } });
    view.rerender(editorWith([RING], true));
    view.rerender(editorWith([], false));
    expect(nameInput().value).toBe('Pilot two');
  });

  it('goes where the person was going when the save finishes while the question is open', async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/update-rings' && init?.method === 'POST') return new Promise<Response>((done) => { answer = done; });
      if (url === '/update-rings' || url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    await openAndType();
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(screen.getByTestId('ring-form-submit')).toBeDisabled());
    await go('#jobs');
    expect(await screen.findByTestId('discard-ring-changes-confirm')).toBeInTheDocument();
    await act(async () => { answer(json({ data: RING })); });
    await waitFor(() => expect(screen.getByTestId('patch-tab-jobs')).toHaveAttribute('aria-current', 'page'));
    expect(window.location.hash).toMatch(/^#jobs(&jobs\.size=50)?$/);
  });

  it('is saved as soon as the server says so, also while the rings are read again', async () => {
    let reads = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/update-rings' && init?.method === 'POST') return json({ data: RING });
      if (url === '/update-rings') return ++reads > 1 ? new Promise<Response>(() => {}) : json({ data: [] });
      if (url.startsWith('/patches')) return json({ data: [] });
      return json({}, false, 404);
    });
    await openAndType();
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(reads).toBe(2);
    expect(useUiStore.getState().dirtyFormCount).toBe(0);
    const reload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(reload);
    expect(reload.defaultPrevented).toBe(false);
  });

  it('keeps the search of the patches list when a ring is saved', async () => {
    window.history.replaceState({}, '', '/patches#rings&patches.q=edge');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      return url === '/update-rings' || url.startsWith('/patches') ? json({ data: [] }) : json({}, false, 404);
    });
    await openAndType();
    fireEvent.click(screen.getByTestId('ring-form-submit'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#rings&patches.q=edge');
  });

  it('keeps the search of the patches list when the input is discarded', async () => {
    window.history.replaceState({}, '', '/patches#rings&patches.q=edge');
    await openAndType();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    fireEvent.click(await screen.findByTestId('discard-ring-changes-confirm'));
    await waitFor(() => expect(editor()).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#rings&patches.q=edge');
  });

  it('asks before a reload with unsaved input, and opens the ring again after it', async () => {
    serve(() => json({ data: [RING] }));
    window.history.replaceState({}, '', '/patches#rings/ring-1');
    const first = render(<PatchesPage />);
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(reload()).toBe(false);
    fireEvent.change(nameInput(), { target: { value: 'Pilot two' } });
    await waitFor(() => expect(reload()).toBe(true));
    first.unmount();
    render(<PatchesPage />);
    await waitFor(() => expect(nameInput().value).toBe('Pilot'));
    expect(window.location.hash).toBe('#rings/ring-1');
  });

  it('asks before another organization is chosen, and stays with the input and the organization', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await openAndType();
    await act(async () => { await applyOrgSwitch('org-2', 'Switched'); });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(orgStore.selectOrganization).not.toHaveBeenCalled();
    expect(nameInput().value).toBe('Pilot');
    expect(window.location.hash).toBe('#rings/new');
    ask.mockRestore();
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
