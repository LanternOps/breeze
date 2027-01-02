import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const h = vi.hoisted(() => ({ canManagePartnerWide: undefined as boolean | undefined }));
const api = vi.hoisted(() => ({ list: vi.fn(), set: vi.fn() }));
vi.mock('@/lib/api/heldVersions', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/heldVersions')>()),
  listHeldVersions: api.list,
  setVersionHold: api.set,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: h.canManagePartnerWide, permissions: [{ resource: 'devices', action: 'execute' }] } }), { getState: () => ({ user: null }), subscribe: () => () => {} }),
}));

import HeldVersionsTab from './HeldVersionsTab';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  provider: 'winget',
  packageId: 'Zoom.Zoom',
  version: '6.4.1.1234',
  name: 'Zoom Workplace',
  reasonCode: 'removes_app',
  origin: 'auto',
  expiresAt: null,
  fixesCves: [],
  damagedDevices: 3,
  failedDevices: 0,
  note: null,
  heldBy: null,
  ...over,
});
const ok = (body: unknown = { data: {} }) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const refuse = (status: number, body: unknown) => ({ ok: false, status, json: async () => body }) as unknown as Response;

describe('HeldVersionsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.canManagePartnerWide = true;
    window.history.replaceState({}, '', '/');
    api.list.mockResolvedValue([row()]);
  });

  it('shows the empty state', async () => {
    api.list.mockResolvedValue([]);
    render(<HeldVersionsTab />);
    expect((await screen.findByTestId('held-versions-empty')).textContent).toBe('No versions are held.');
  });

  it('renders package, version and name', async () => {
    render(<HeldVersionsTab />);
    const r = await screen.findByTestId('held-versions-table-row-h1');
    expect(r.textContent).toContain('Zoom Workplace');
    expect(r.textContent).toContain('Zoom.Zoom');
    expect(r.textContent).toContain('6.4.1.1234');
    expect(within(r).getByTestId('held-version-until-h1').textContent).toBe('Until released');
  });

  it.each([
    ['removes the app, many', { reasonCode: 'removes_app', damagedDevices: 3 }, 'Removed the app on 3 of your devices'],
    ['removes the app, one', { reasonCode: 'removes_app', damagedDevices: 1 }, 'Removed the app on 1 of your devices'],
    ['fails to install', { reasonCode: 'fails_to_install', damagedDevices: 0, failedDevices: 7 }, 'Failed to install on 7 of your devices'],
    ['manual with a holder', { reasonCode: 'manual', origin: 'manual', heldBy: { id: 'u1', name: 'Dana' } }, 'Held by Dana'],
    ['manual with no holder name', { reasonCode: 'manual', origin: 'manual', heldBy: { id: 'u1', name: null } }, 'Held manually'],
  ])('why: %s', async (_l, over, text) => {
    api.list.mockResolvedValue([row(over)]);
    render(<HeldVersionsTab />);
    expect(((await screen.findAllByTestId('held-version-why-h1'))[0]!).textContent).toContain(text);
  });

  describe('a Breeze advisory row (origin advisory)', () => {
    const advisory = (over: Record<string, unknown> = {}) => ({
      provider: 'winget',
      packageId: 'Foo.Bar',
      name: 'Foo Bar',
      version: '2.0',
      origin: 'advisory',
      severity: 'removes_app',
      expiresAt: null,
      ...over,
    });
    const key = 'advisory:winget:Foo.Bar:2.0';

    it.each([
      ['removes_app', 'Breeze advisory: removes the app'],
      ['fails_to_install', 'Breeze advisory: fails to install'],
    ])('reads %s as "%s", with no count, no holder and no failure class', async (severity, text) => {
      api.list.mockResolvedValue([advisory({ severity })]);
      render(<HeldVersionsTab />);
      const why = (await screen.findAllByTestId(`held-version-why-${key}`))[0]!;
      expect(why.textContent).toBe(text);
      const rowText = screen.getByTestId(`held-versions-table-row-${key}`).textContent ?? '';
      expect(rowText).not.toMatch(/\d+ of your devices|held by|held manually|partner/i);
      expect(rowText).not.toMatch(/undefined|null/);
    });

    it('keeps an ordinary hold in the same list unchanged', async () => {
      api.list.mockResolvedValue([row(), advisory()]);
      render(<HeldVersionsTab />);
      expect(((await screen.findAllByTestId('held-version-why-h1'))[0]!).textContent).toContain('Removed the app on 3 of your devices');
      expect(screen.getAllByTestId(`held-version-why-${key}`)[0]!.textContent).toBe('Breeze advisory: removes the app');
      // #14627: each row says who holds the version.
      expect(screen.getAllByTestId(`held-version-type-${key}`)[0]!.textContent).toBe('Breeze advisory');
      expect(screen.getAllByTestId('held-version-type-h1')[0]!.textContent).toBe('Automatic');
    });

    it('Release posts released for the advisory by provider, package and version', async () => {
      api.list.mockResolvedValue([advisory()]);
      api.set.mockResolvedValue(ok());
      render(<HeldVersionsTab />);
      fireEvent.click((await screen.findAllByTestId(`held-versions-inline-release-${key}`))[0]!);
      fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
      await waitFor(() =>
        expect(api.set).toHaveBeenCalledWith({ provider: 'winget', packageId: 'Foo.Bar', version: '2.0' }, 'released'),
      );
    });

    it('shows no Release for a user who cannot manage partner-wide state', async () => {
      h.canManagePartnerWide = false;
      api.list.mockResolvedValue([advisory()]);
      render(<HeldVersionsTab />);
      await screen.findByTestId(`held-versions-table-row-${key}`);
      expect(screen.queryAllByTestId(`held-versions-inline-release-${key}`)[0] ?? null).toBeNull();
    });
  });

  describe('an automatic hold for one organization', () => {
    const limited = () => row({ limitedToOrg: { id: 'o1', name: 'Contoso' } });

    it('names the organization, and holds the version for all on request', async () => {
      api.list.mockResolvedValue([limited(), row({ id: 'h2', packageId: 'Foo.Bar', limitedToOrg: null })]);
      api.set.mockResolvedValue(ok());
      render(<HeldVersionsTab />);
      expect(((await screen.findAllByTestId('held-version-reach-h1'))[0]!).textContent).toContain('Only for Contoso');
      expect(screen.queryAllByTestId('held-version-reach-h2')).toEqual([]);
      expect(screen.queryByTestId('held-versions-menu-h2')).toBeNull();
      const { provider, packageId, version } = limited();
      fireEvent.click(screen.getAllByTestId('held-versions-menu-h1')[0]!);
      fireEvent.click(await screen.findByTestId('held-versions-action-holdForAll-h1'));
      await waitFor(() => expect(api.set).toHaveBeenCalledWith({ provider, packageId, version }, 'held'));
    });

    it('offers no action to a user who cannot manage partner-wide state', async () => {
      h.canManagePartnerWide = false;
      api.list.mockResolvedValue([limited()]);
      render(<HeldVersionsTab />);
      expect(((await screen.findAllByTestId('held-version-reach-h1'))[0]!).textContent).toContain('Contoso');
      expect(screen.queryByTestId('held-versions-menu-h1')).toBeNull();
    });
  });

  it('shows a manual hold\'s note', async () => {
    api.list.mockResolvedValue([row({ reasonCode: 'manual', origin: 'manual', note: 'Breaks SSO', heldBy: { id: 'u', name: 'Dana' } })]);
    render(<HeldVersionsTab />);
    expect(((await screen.findAllByTestId('held-version-why-h1'))[0]!).textContent).toContain('Breaks SSO');
  });

  it('shows the fixed CVEs and a date for an expiring hold', async () => {
    api.list.mockResolvedValue([row({ fixesCves: ['CVE-2026-1111'], expiresAt: '2026-12-31T00:00:00Z' })]);
    render(<HeldVersionsTab />);
    const why = (await screen.findAllByTestId('held-version-why-h1'))[0]!;
    expect(why.textContent).toContain('Fixes CVE-2026-1111');
    expect(screen.getAllByTestId('held-version-until-h1')[0]!.textContent).not.toBe('Until released');
  });

  describe('a user limited to some organizations (no counts, note or holder, no capability)', () => {
    beforeEach(() => {
      h.canManagePartnerWide = false;
    });
    it.each([
      ['removes_app', 'Removed the app after an update'],
      ['fails_to_install', 'Failed to install'],
      ['manual', 'Held manually'],
    ])('uses count-less wording for %s and hides the actions', async (reasonCode, text) => {
      api.list.mockResolvedValue([row({ reasonCode, damagedDevices: undefined, failedDevices: undefined, note: undefined, heldBy: undefined })]);
      render(<HeldVersionsTab />);
      const why = (await screen.findAllByTestId('held-version-why-h1'))[0]!;
      expect(why.textContent).toBe(text);
      expect(why.textContent).not.toMatch(/\b0\b|undefined/);
      expect(screen.queryAllByTestId('held-versions-inline-release-h1')[0] ?? null).toBeNull();
      expect(screen.queryByTestId('held-versions-hold-button')).toBeNull();
    });
  });

  it.each([[true], [undefined]])('shows the actions when canManagePartnerWide is %s (undefined = not loaded yet)', async (flag) => {
    h.canManagePartnerWide = flag;
    render(<HeldVersionsTab />);
    expect((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!).toBeTruthy();
    expect(screen.getByTestId('held-versions-hold-button')).toBeTruthy();
  });

  it('gives each Release button the package and version in its name', async () => {
    render(<HeldVersionsTab />);
    expect((await screen.findAllByRole('button', { name: 'Release Zoom.Zoom 6.4.1.1234' }))[0]).toBeTruthy();
  });

  it('Release asks first, posts released, then refetches', async () => {
    api.set.mockResolvedValue(ok());
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    expect(api.set).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith({ provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1.1234' }, 'released'),
    );
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('turns an MFA refusal into a readable toast and leaves the row', async () => {
    api.set.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(JSON.stringify(toast.mock.calls)).toMatch(/two-factor/i);
    expect(screen.getByTestId('held-versions-table-row-h1')).toBeTruthy();
  });

  it('disables Release while its request is in flight (one request only)', async () => {
    let finish!: (r: Response) => void;
    api.set.mockReturnValue(new Promise<Response>((r) => { finish = r; }));
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    await waitFor(() => expect(api.set).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId('held-versions-inline-release-h1')[0]!).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('held-versions-hold-button')).toBeDisabled();
    finish(ok());
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('Hold a version posts held with the note and refetches', async () => {
    api.set.mockResolvedValue(ok());
    render(<HeldVersionsTab />);
    fireEvent.click(await screen.findByTestId('held-versions-hold-button'));
    fireEvent.change(screen.getByTestId('hold-version-package'), { target: { value: 'Git.Git' } });
    fireEvent.change(screen.getByTestId('hold-version-version'), { target: { value: '2.50.0' } });
    fireEvent.change(screen.getByTestId('hold-version-note'), { target: { value: 'Breaks the build' } });
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith({ provider: 'winget', packageId: 'Git.Git', version: '2.50.0' }, 'held', 'Breaks the build'),
    );
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('hold-version-submit')).toBeNull();
  });

  it('an MFA refusal on Hold keeps the dialog and what was typed, and shows the readable toast', async () => {
    api.set.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<HeldVersionsTab />);
    fireEvent.click(await screen.findByTestId('held-versions-hold-button'));
    fireEvent.change(screen.getByTestId('hold-version-package'), { target: { value: 'Git.Git' } });
    fireEvent.change(screen.getByTestId('hold-version-version'), { target: { value: '2.50.0' } });
    fireEvent.click(screen.getByTestId('hold-version-submit'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0]).toMatchObject({ type: 'error', message: expect.stringMatching(/two-factor authentication/i) });
    expect((screen.getByTestId('hold-version-package') as HTMLInputElement).value).toBe('Git.Git');
  });

  it('a 500 on Release shows the failure toast and keeps the row', async () => {
    api.set.mockResolvedValue(refuse(500, { error: 'boom' }));
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(screen.getByTestId('held-versions-table-row-h1')).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('a 401 shows no toast and does not refetch', async () => {
    api.set.mockResolvedValue(refuse(401, { error: 'expired' }));
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    await waitFor(() => expect(api.set).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByTestId('held-versions-inline-release-h1')[0]!).not.toHaveAttribute('aria-disabled'));
    expect(toast).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('reopening Hold a version starts with an empty form', async () => {
    api.set.mockResolvedValue(ok());
    render(<HeldVersionsTab />);
    fireEvent.click(await screen.findByTestId('held-versions-hold-button'));
    fireEvent.change(screen.getByTestId('hold-version-package'), { target: { value: 'Git.Git' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('hold-version-package')).toBeNull());
    fireEvent.click(screen.getByTestId('held-versions-hold-button'));
    expect((screen.getByTestId('hold-version-package') as HTMLInputElement).value).toBe('');
  });

  it('shows a load failure with a retry', async () => {
    api.list.mockRejectedValueOnce(new Error('boom'));
    render(<HeldVersionsTab />);
    expect(await screen.findByTestId('held-versions-load-failed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('held-versions-load-failed-retry'));
    await screen.findByTestId('held-versions-table-row-h1');
  });

  // /patches F16
  it('a failed refresh keeps the rows under a notice, and Retry reads them again and keeps focus', async () => {
    api.set.mockResolvedValue(ok());
    render(<HeldVersionsTab />);
    fireEvent.click((await screen.findAllByTestId('held-versions-inline-release-h1'))[0]!);
    api.list.mockRejectedValueOnce(new Error('held versions: 500'));
    fireEvent.click(await screen.findByTestId('held-version-release-confirm'));
    const retry = await screen.findByTestId('held-versions-stale-retry');
    expect(screen.getByTestId('held-versions-table-row-h1')).toBeTruthy();

    let answer!: (rows: unknown[]) => void;
    api.list.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(api.list).toHaveBeenCalledTimes(3);
    await act(async () => answer([row({ id: 'h2' })]));
    expect(await screen.findByTestId('held-versions-table-row-h2')).toBeTruthy();
    expect(screen.queryByTestId('held-versions-stale')).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });
});
