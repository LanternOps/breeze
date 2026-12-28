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

import { AdvisoryListError } from '@/lib/api/patchAdvisories';
import PatchAdvisoriesAdmin from './PatchAdvisoriesAdmin';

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

describe('PatchAdvisoriesAdmin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.list.mockResolvedValue([adv(), adv({ id: 'a2', packageId: 'Foo.Bar', version: '2.0', severity: 'fails_to_install', state: 'active' })]);
  });

  it('shows a loading state', () => {
    api.list.mockReturnValue(new Promise(() => {}));
    render(<PatchAdvisoriesAdmin />);
    expect(screen.getByTestId('patch-advisories-loading')).toBeTruthy();
  });

  it('shows the empty state', async () => {
    api.list.mockResolvedValue([]);
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-empty')).toBeTruthy();
  });

  it('shows the unauthorized state, not an empty table', async () => {
    api.list.mockRejectedValue(new AdvisoryListError('unauthorized', '403'));
    render(<PatchAdvisoriesAdmin />);
    expect(await screen.findByTestId('patch-advisories-unauthorized')).toBeTruthy();
    expect(screen.queryByTestId('patch-advisories-empty')).toBeNull();
  });

  it('shows an error with retry that reloads', async () => {
    api.list.mockRejectedValueOnce(new AdvisoryListError('error', '500'));
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisories-retry'));
    expect(await screen.findByTestId('patch-advisory-row-a1')).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('renders package, version, severity, state, partners, devices and expiry', async () => {
    render(<PatchAdvisoriesAdmin />);
    const r = await screen.findByTestId('patch-advisory-row-a1');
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
    await screen.findByTestId('patch-advisory-row-a1');
    expect(screen.getByTestId('patch-advisory-activate-a1')).toBeTruthy();
    expect(screen.queryByTestId('patch-advisory-withdraw-a1')).toBeNull();
    expect(screen.getByTestId('patch-advisory-withdraw-a2')).toBeTruthy();
    expect(screen.queryByTestId('patch-advisory-activate-a2')).toBeNull();
  });

  it('activates a candidate after confirming, then reloads', async () => {
    api.activate.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-a1'));
    expect(api.activate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(api.activate).toHaveBeenCalledWith('a1'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('withdraw requires a reason of at least 3 characters before it calls the API', async () => {
    api.withdraw.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-withdraw-a2'));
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
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-a1'));
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
    expect(screen.queryByTestId('patch-advisories-unauthorized')).toBeNull();
    expect(screen.getByTestId('patch-advisory-row-a1')).toBeTruthy();
  });

  it('explains the MFA refusal on withdraw and keeps the dialog open with the reason', async () => {
    api.withdraw.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-withdraw-a2'));
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'fixed upstream' } });
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
    expect((screen.getByTestId('patch-advisory-withdraw-reason') as HTMLInputElement).value).toBe('fixed upstream');
  });

  it('a 409 from the server is shown, not swallowed', async () => {
    api.activate.mockResolvedValue(refuse(409, { error: 'This candidate has expired', code: 'expired' }));
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-a1'));
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0].message).toContain('expired');
  });

  it('after a 409 it reloads the list and closes the withdraw dialog', async () => {
    api.withdraw.mockResolvedValue(refuse(409, { error: 'Only a candidate or an active advisory can be withdrawn; this advisory is withdrawn', code: 'not_withdrawable' }));
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-withdraw-a2'));
    fireEvent.change(await screen.findByTestId('patch-advisory-withdraw-reason'), { target: { value: 'fixed upstream' } });
    fireEvent.click(screen.getByTestId('patch-advisory-withdraw-submit'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('patch-advisory-withdraw-submit')).toBeNull());
  });

  it('a failed reload after a change keeps the rows and says so', async () => {
    api.activate.mockResolvedValue(ok());
    render(<PatchAdvisoriesAdmin />);
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-a1'));
    api.list.mockRejectedValueOnce(new AdvisoryListError('error', '500'));
    fireEvent.click(await screen.findByTestId('patch-advisory-activate-confirm'));
    expect(await screen.findByTestId('patch-advisories-refresh-failed')).toBeTruthy();
    expect(screen.getByTestId('patch-advisory-row-a1')).toBeTruthy();
    expect(screen.queryByTestId('patch-advisories-error')).toBeNull();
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
      api.list.mockResolvedValue(rowsFor());
      render(<PatchAdvisoriesAdmin />);
      await screen.findByTestId('patch-advisory-row-c1');
      expect(screen.getByTestId('patch-advisory-publish-i1')).toBeTruthy();
      for (const id of ['c1', 'f1', 'p1', 'p2']) expect(screen.queryByTestId(`patch-advisory-publish-${id}`)).toBeNull();
    });

    it('shows revoke and the approved label on approved rows only', async () => {
      api.list.mockResolvedValue(rowsFor());
      render(<PatchAdvisoriesAdmin />);
      await screen.findByTestId('patch-advisory-row-c1');
      for (const id of ['p1', 'p2']) {
        expect(screen.getByTestId(`patch-advisory-unpublish-${id}`)).toBeTruthy();
        expect(screen.getByTestId(`patch-advisory-published-${id}`).textContent).toMatch(/approved for publication/i);
      }
      for (const id of ['c1', 'i1', 'f1']) {
        expect(screen.queryByTestId(`patch-advisory-unpublish-${id}`)).toBeNull();
        expect(screen.queryByTestId(`patch-advisory-published-${id}`)).toBeNull();
      }
    });

    it('approves after confirming, then reloads', async () => {
      api.list.mockResolvedValue(rowsFor());
      api.publish.mockResolvedValue(ok());
      render(<PatchAdvisoriesAdmin />);
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-i1'));
      expect(api.publish).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-confirm'));
      await waitFor(() => expect(api.publish).toHaveBeenCalledWith('i1', true));
      await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    });

    it('revokes without a confirm, then reloads', async () => {
      api.list.mockResolvedValue(rowsFor());
      api.publish.mockResolvedValue(ok());
      render(<PatchAdvisoriesAdmin />);
      fireEvent.click(await screen.findByTestId('patch-advisory-unpublish-p1'));
      await waitFor(() => expect(api.publish).toHaveBeenCalledWith('p1', false));
      await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    });

    it('explains the MFA refusal on approval', async () => {
      api.list.mockResolvedValue(rowsFor());
      api.publish.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
      render(<PatchAdvisoriesAdmin />);
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-i1'));
      fireEvent.click(await screen.findByTestId('patch-advisory-publish-confirm'));
      await waitFor(() => expect(toast).toHaveBeenCalled());
      expect(toast.mock.calls[0][0].message).toMatch(/two-factor/i);
      expect(screen.queryByTestId('patch-advisories-unauthorized')).toBeNull();
    });
  });
});
