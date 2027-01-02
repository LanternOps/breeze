import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const api = vi.hoisted(() => ({ list: vi.fn(), activate: vi.fn(), withdraw: vi.fn(), publish: vi.fn() }));
vi.mock('@/lib/api/patchAdvisories', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/patchAdvisories')>()),
  listPatchAdvisories: api.list,
  activatePatchAdvisory: api.activate,
  withdrawPatchAdvisory: api.withdraw,
  setPatchAdvisoryPublishApproval: api.publish,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));

import { useAuthStore } from '../../stores/auth';
import { AdvisoryListRefused } from '@/lib/api/patchAdvisories';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import PatchAdvisoriesAdmin from './PatchAdvisoriesAdmin';
import { leavingAsks } from '@/__tests__/leavingAsks';

const adv = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  origin: 'instance',
  provider: 'winget',
  packageId: 'Zoom.Zoom',
  version: '6.4.1.1234',
  severity: 'removes_app',
  failureClass: null,
  state: 'candidate',
  firstFlaggedAt: '2026-12-18T10:00:00.000Z',
  activatedAt: null,
  expiresAt: '2027-01-10T10:00:00.000Z',
  withdrawnAt: null,
  withdrawalReason: null,
  publishState: 'none',
  reviewedBy: null,
  counts: { windowDays: 14, partners: 4, devices: 37, attempts: 41 },
  ...over,
});
const ok = () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }) as unknown as Response;
const refuse = (status: number, body: unknown) => ({ ok: false, status, json: async () => body }) as unknown as Response;

const page = (rows: unknown[], total = rows.length) => ({ rows, total });
const rowId = (id: string) => `patch-advisories-table-row-${id}`;
/** The row of the table: the phone cards hold the same cells. */
const rowOf = (id: string) => screen.findByTestId(rowId(id));
const cell = (id: string, part: string) => within(screen.getByTestId(rowId(id))).queryByTestId(`patch-advisory-${part}-${id}`);

/** Presses an action of a row: its button, or the entry of its menu. */
async function press(id: string, action: string) {
  const row = await rowOf(id);
  const inline = within(row).queryByTestId(`patch-advisories-inline-${action}-${id}`);
  if (inline) return fireEvent.click(inline);
  fireEvent.click(within(row).getByTestId(`patch-advisories-menu-${id}`));
  return fireEvent.click(await screen.findByTestId(`patch-advisories-action-${action}-${id}`));
}
/** The actions a row offers. */
async function offered(id: string): Promise<string[]> {
  const row = await rowOf(id);
  const ids = within(row).queryAllByTestId(/^patch-advisories-inline-/).map((el) => el.dataset.testid!);
  const menu = within(row).queryByTestId(`patch-advisories-menu-${id}`);
  if (menu) {
    fireEvent.click(menu);
    ids.push(...(await screen.findAllByRole('menuitem')).map((el) => el.dataset.testid!));
    fireEvent.click(menu);
  }
  return ids.map((testId) => testId.split('-')[3]!);
}
const lastQuery = () => api.list.mock.calls.at(-1)![0];

describe('PatchAdvisoriesAdmin', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/admin/patch-advisories');
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    api.list.mockResolvedValue(page([adv(), adv({ id: 'a2', packageId: 'Foo.Bar', version: '2.0', severity: 'fails_to_install', state: 'active' })]));
  });

  it('shows a loading state', async () => {
    api.list.mockReturnValue(new Promise(() => {}));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-state-loading')).toBeTruthy();
  });

  it('shows the empty state', async () => {
    api.list.mockResolvedValue(page([]));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-empty')).toBeTruthy();
  });

  it('shows the unauthorized state, not an empty table', async () => {
    api.list.mockRejectedValue(new AdvisoryListRefused(403));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-unauthorized')).toBeTruthy();
    expect(screen.queryByTestId('patch-advisories-empty')).toBeNull();
  });

  it('asks to sign in when the session has ended, and does not speak of a missing right', async () => {
    api.list.mockRejectedValue(new AdvisoryListRefused(401));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-unauthorized')).toHaveTextContent('Sign in as a platform admin');
    expect(screen.queryByText('Access denied')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Patch advisories');
  });

  it('shows an error with retry that reloads', async () => {
    api.list.mockRejectedValueOnce(new Error('500'));
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisories-state-retry'));
    expect(await rowOf('a1')).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('renders package, version, severity, state, partners, devices and expiry', async () => {
    render(<PatchAdvisoriesAdmin />);
    const r = await rowOf('a1');
    expect(r.textContent).toContain('Zoom.Zoom');
    expect(r.textContent).toContain('6.4.1.1234');
    expect(within(r).getByTestId('patch-advisory-severity-a1').textContent).toBe('Removes the app');
    expect(within(r).getByTestId('patch-advisory-state-a1').textContent).toBe('Candidate');
    expect(within(r).getByTestId('patch-advisory-partners-a1').textContent).toBe('4');
    expect(within(r).getByTestId('patch-advisory-devices-a1').textContent).toBe('37');
    expect(within(r).getByTestId('patch-advisory-expires-a1').textContent).not.toBe('');
  });

  it('says plainly that candidates are not enforced until activated', async () => {
    render(<PatchAdvisoriesAdmin />);
    expect((await screen.findByTestId('patch-advisories-note')).textContent).toMatch(/not enforced until/i);
  });

  it('offers Activate on candidates only, and Withdraw on active rows only', async () => {
    render(<PatchAdvisoriesAdmin />);
    expect(await offered('a1')).toEqual(['activate']);
    expect(await offered('a2')).toEqual(['publish', 'withdraw']);
  });

  it('activates a candidate after confirming, then reloads', async () => {
    api.activate.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    await press('a1', 'activate');
    expect(api.activate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(api.activate).toHaveBeenCalledWith('a1'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('withdraw requires a reason of at least 3 characters before it calls the API', async () => {
    api.withdraw.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    const submit = await screen.findByTestId('patch-advisory-withdraw-submit');
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('patch-advisory-withdraw-reason'), { target: { value: 'ab' } });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('patch-advisory-withdraw-reason'), { target: { value: '  fixed upstream  ' } });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.withdraw).toHaveBeenCalledWith('a2', 'fixed upstream'));
  });

  it('explains the MFA refusal on activate, and stays on the page', async () => {
    api.activate.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<PatchAdvisoriesAdmin />);
    await press('a1', 'activate');
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
    expect(screen.queryByTestId('patch-advisories-unauthorized')).toBeNull();
    expect(screen.getByTestId(rowId('a1'))).toBeTruthy();
  });

  it('explains the MFA refusal on withdraw and keeps the dialog open with the reason', async () => {
    api.withdraw.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'fixed upstream' } });
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
    expect((screen.getByTestId('patch-advisory-withdraw-reason') as HTMLInputElement).value).toBe('fixed upstream');
  });

  it('holds the page for the reason, until the page shows that access is missing', async () => {
    api.withdraw.mockResolvedValue(refuse(403, { error: 'Forbidden' }));
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'fixed upstream' } });
    expect(leavingAsks()).toBe(true);
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(screen.queryByTestId('patch-advisory-withdraw-reason')).toBeNull());
    expect(leavingAsks()).toBe(false);
  });

  it('a 409 from the server is shown, not swallowed', async () => {
    api.activate.mockResolvedValue(refuse(409, { error: 'This candidate has expired', code: 'expired' }));
    render(<PatchAdvisoriesAdmin />);
    await press('a1', 'activate');
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toContain('expired');
  });

  it('after a 409 it reloads the list and closes the withdraw dialog', async () => {
    api.withdraw.mockResolvedValue(refuse(409, { error: 'Only a candidate or an active advisory can be withdrawn; this advisory is withdrawn', code: 'not_withdrawable' }));
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'fixed upstream' } });
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('patch-advisory-withdraw-submit')).toBeNull());
  });

  it('a failed reload after a change keeps the rows and says so', async () => {
    api.activate.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    await press('a1', 'activate');
    api.list.mockRejectedValueOnce(new Error('500'));
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    expect(await screen.findByTestId('patch-advisories-stale')).toBeTruthy();
    expect(screen.getByTestId(rowId('a1'))).toBeTruthy();
    expect(screen.queryByTestId('patch-advisories-state-error')).toBeNull();
  });

  describe('pages, search and order', () => {
    it('reads one page and says how many advisories there are in all', async () => {
      api.list.mockResolvedValue(page([adv()], 731));
      render(<PatchAdvisoriesAdmin />);
      await rowOf('a1');
      expect(lastQuery()).toEqual({ limit: 50, offset: 0 });
      expect(screen.getByTestId('patch-advisories-pager-range').textContent).toContain('731');
      fireEvent.click(screen.getByTestId('patch-advisories-pager-next'));
      await waitFor(() => expect(lastQuery()).toEqual({ limit: 50, offset: 50 }));
    });

    it('sends the search, the state and the order to the server', async () => {
      render(<PatchAdvisoriesAdmin />);
      await rowOf('a1');
      fireEvent.click(screen.getByTestId('patch-advisories-table-sort-version'));
      await waitFor(() => expect(lastQuery()).toMatchObject({ sort: 'version', order: 'asc', offset: 0 }));
      fireEvent.change(screen.getByLabelText('Search advisories by package or version'), { target: { value: ' zoom ' } });
      await waitFor(() => expect(lastQuery()).toMatchObject({ search: 'zoom', sort: 'version', order: 'asc' }));
    });

    it('narrows the list on the server to the state of its address', async () => {
      const filter = encodeListFilter({ operator: 'AND', conditions: [{ field: 'state', operator: 'equals', value: 'active' }] });
      window.history.replaceState(null, '', `/admin/patch-advisories#filters=${encodeURIComponent(filter)}`);
      render(<PatchAdvisoriesAdmin />);
      await rowOf('a1');
      expect(api.list.mock.calls.map(([query]) => query)).toEqual([{ limit: 50, offset: 0, state: 'active' }]);
    });

    it('says why the counts cannot be sorted', async () => {
      render(<PatchAdvisoriesAdmin />);
      await rowOf('a1');
      for (const column of ['partners', 'devices']) {
        expect(screen.queryByTestId(`patch-advisories-table-sort-${column}`)).toBeNull();
        expect(screen.getByTestId(`patch-advisories-table-sort-disabled-${column}`)).toBeTruthy();
      }
    });

    it('stays on its page with its search after a change, and shows the new state', async () => {
      window.history.replaceState(null, '', '/admin/patch-advisories#q=zoom&page=2');
      api.list.mockResolvedValue(page([adv()], 60));
      api.activate.mockResolvedValue(ok());
      render(<PatchAdvisoriesAdmin />);
      await press('a1', 'activate');
      api.list.mockResolvedValue(page([adv({ state: 'active' })], 60));
      fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
      await waitFor(() => expect(cell('a1', 'state')!.textContent).toBe('Active'));
      expect(lastQuery()).toEqual({ limit: 50, offset: 50, search: 'zoom' });
    });

    it('opens the first page with no filter from the bare address of the sidebar and the command palette', async () => {
      render(<PatchAdvisoriesAdmin />);
      await rowOf('a1');
      expect(api.list.mock.calls.map(([query]) => query)).toEqual([{ limit: 50, offset: 0 }]);
    });

    it('a search with no match is not "no advisories yet"', async () => {
      window.history.replaceState(null, '', '/admin/patch-advisories#q=nothing');
      api.list.mockResolvedValue(page([]));
      render(<PatchAdvisoriesAdmin />);
      expect(await screen.findByTestId('patch-advisories-state-no-match')).toBeTruthy();
      expect(screen.queryByTestId('patch-advisories-empty')).toBeNull();
    });

    it('offers no second change while one is running', async () => {
      let done!: (res: Response) => void;
      api.publish.mockReturnValue(new Promise<Response>((resolve) => { done = resolve; }));
      api.list.mockResolvedValue(page([adv({ id: 'p1', state: 'active', publishState: 'approved' }), adv()]));
      render(<PatchAdvisoriesAdmin />);
      await press('p1', 'unpublish');
      const activate = within(await rowOf('a1')).getByTestId('patch-advisories-inline-activate-a1');
      await waitFor(() => expect(activate.getAttribute('aria-disabled')).toBe('true'));
      expect(activate.getAttribute('title')).toBe('Wait until the running change is done.');
      // The change went through, but the rows still show the state before it.
      let read!: (rows: unknown) => void;
      api.list.mockReturnValueOnce(new Promise((resolve) => { read = resolve; }));
      done(ok());
      await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
      expect(activate.getAttribute('aria-disabled')).toBe('true');
      read(page([adv({ id: 'p1', state: 'active' }), adv()]));
      await waitFor(() => expect(activate.getAttribute('aria-disabled')).toBeNull());
    });
  });

  describe('publication approval', () => {
    const rowsFor = () => [
      adv({ id: 'c1' }),
      adv({ id: 'i1', state: 'active' }),
      adv({ id: 'f1', state: 'active', origin: 'feed' }),
      adv({ id: 'p1', state: 'active', publishState: 'approved' }),
      adv({ id: 'p2', state: 'expired', publishState: 'approved' }),
    ];

    it('offers approval only on an active instance row that is not yet approved', async () => {
      api.list.mockResolvedValue(page(rowsFor()));
      render(<PatchAdvisoriesAdmin />);
      for (const id of ['c1', 'i1', 'f1', 'p1', 'p2']) expect([id, (await offered(id)).includes('publish')]).toEqual([id, id === 'i1']);
    });

    it('shows revoke and the approved label on approved rows only', async () => {
      api.list.mockResolvedValue(page(rowsFor()));
      render(<PatchAdvisoriesAdmin />);
      for (const id of ['c1', 'i1', 'f1', 'p1', 'p2']) {
        const approved = id.startsWith('p');
        expect([id, (await offered(id)).includes('unpublish')]).toEqual([id, approved]);
        if (approved) expect(cell(id, 'published')!.textContent).toMatch(/approved for publication/i);
        else expect(cell(id, 'published')).toBeNull();
      }
    });

    it('approves after confirming, then reloads', async () => {
      api.list.mockResolvedValue(page(rowsFor()));
      api.publish.mockResolvedValue(ok());
      render(<PatchAdvisoriesAdmin />);
      await press('i1', 'publish');
      expect(api.publish).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-confirm'));
      await waitFor(() => expect(api.publish).toHaveBeenCalledWith('i1', true));
      await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    });

    it('revokes without a confirm, then reloads', async () => {
      api.list.mockResolvedValue(page(rowsFor()));
      api.publish.mockResolvedValue(ok());
      render(<PatchAdvisoriesAdmin />);
      await press('p1', 'unpublish');
      await waitFor(() => expect(api.publish).toHaveBeenCalledWith('p1', false));
      await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    });

    it('explains the MFA refusal on approval', async () => {
      api.list.mockResolvedValue(page(rowsFor()));
      api.publish.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
      render(<PatchAdvisoriesAdmin />);
      await press('i1', 'publish');
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-confirm'));
      await waitFor(() => expect(toast).toHaveBeenCalled());
      expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
      expect(screen.queryByTestId('patch-advisories-unauthorized')).toBeNull();
    });
  });
});

describe('Withdraw advisory, with something typed', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.history.replaceState(null, '', '/admin/patch-advisories');
    useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
    api.list.mockResolvedValue(page([adv({ id: 'a2', state: 'active' })]));
  });
  const ways: Array<[string, () => void]> = [
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('patch-advisory-withdraw-reason'), { key: 'Escape' })],
    ['a click beside the window', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ];

  it.each(ways)('%s asks before the text is lost, and No keeps it', async (_way, close) => {
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    await screen.findByTestId('patch-advisory-withdraw-reason');
    fireEvent.change(screen.getByTestId('patch-advisory-withdraw-reason'), { target: { value: 'superseded' } });
    close();
    const question = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('patch-advisory-withdraw-reason')).toHaveValue('superseded');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('patch-advisory-withdraw-reason')).toBeNull());
  });

  it.each(ways)('%s closes at once when nothing was typed', async (_way, close) => {
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    await screen.findByTestId('patch-advisory-withdraw-reason');
    close();
    await waitFor(() => expect(screen.queryByTestId('patch-advisory-withdraw-reason')).toBeNull());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('stays while the withdrawal is being sent', async () => {
    api.withdraw.mockReturnValue(new Promise(() => {}));
    render(<PatchAdvisoriesAdmin />);
    await press('a2', 'withdraw');
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'superseded' } });
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled());
    fireEvent.keyDown(screen.getByTestId('patch-advisory-withdraw-reason'), { key: 'Escape' });
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(screen.getByTestId('patch-advisory-withdraw-reason')).toHaveValue('superseded');
  });
});
