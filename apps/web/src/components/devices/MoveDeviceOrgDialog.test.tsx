import '@/lib/i18n';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { moveMock, mintMock, sendSmsMock, mfaOptionsMock, ssoMintMock, ssoOptionsMock, fetchMock, canMock, orgState } = vi.hoisted(() => ({
  moveMock: vi.fn(),
  mintMock: vi.fn(),
  sendSmsMock: vi.fn(),
  mfaOptionsMock: vi.fn(),
  ssoMintMock: vi.fn(),
  ssoOptionsMock: vi.fn(),
  fetchMock: vi.fn(),
  canMock: vi.fn(),
  orgState: {
    organizations: [
      { id: 'o1', name: 'Current Org', status: 'active' },
      { id: 'o2', name: 'Target Org', status: 'active' },
      { id: 'o3', name: 'Archived Org', status: 'archived' },
    ] as Array<{ id: string; name: string; status: string; partnerId?: string }>,
    fetchOrganizations: vi.fn(async () => undefined),
  },
}));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock, apiGetMfaEnrollmentOptions: mfaOptionsMock }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof orgState) => unknown) => selector(orgState),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: canMock }) }));
vi.mock('../../services/deviceActions', () => ({
  moveDeviceOrg: moveMock,
  DeviceActionError: class DeviceActionError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string, readonly details?: unknown) {
      super(message);
    }
  },
}));
vi.mock('../../lib/mfaStepUp', () => ({
  mintStepUpGrant: mintMock,
  sendStepUpSmsCode: sendSmsMock,
  StepUpMintError: class StepUpMintError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
}));
vi.mock('../../lib/deviceMoveSsoStepUp', () => ({
  discoverDeviceMoveSsoProviders: ssoOptionsMock,
  mintDeviceMoveSsoGrant: ssoMintMock,
}));

import MoveDeviceOrgDialog from './MoveDeviceOrgDialog';

const DEVICE = { id: 'd1', hostname: 'host-a', orgId: 'o1', orgName: 'Current Org' };
const stepUpDenial = Object.assign(new Error('Step-up required'), { status: 403, code: 'STEP_UP_REQUIRED' });
const RESOURCE = { deviceId: 'd1', targetOrgId: 'o2', targetSiteId: 's2', acceptCurrencyMismatch: false };

function renderDialog(props: Partial<React.ComponentProps<typeof MoveDeviceOrgDialog>> = {}) {
  return render(
    <MoveDeviceOrgDialog open device={DEVICE} onClose={vi.fn()} onCompleted={vi.fn()} {...props} />,
  );
}

async function chooseTarget() {
  await userEvent.selectOptions(screen.getByTestId('move-org-target-org'), 'o2');
  await userEvent.selectOptions(await screen.findByTestId('move-org-target-site'), 's2');
}

describe('MoveDeviceOrgDialog (device move-org step-up D5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ssoOptionsMock.mockResolvedValue([]);
    canMock.mockReturnValue(false);
    fetchMock.mockImplementation(async (path: string) => ({
      ok: true,
      json: async () => {
        if (path === '/users/me') return { mfaMethod: 'totp' };
        if (path === '/auth/passkeys') return { passkeys: [] };
        if (path.startsWith('/orgs/sites?organizationId=o2')) return { data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] };
        return {};
      },
    }));
  });

  it('offers only OTHER active/trial organizations as targets', () => {
    renderDialog();
    const options = Array.from(screen.getByTestId('move-org-target-org').querySelectorAll('option')).map((o) => o.textContent);
    expect(options).toContain('Target Org');
    expect(options).not.toContain('Current Org');
    expect(options).not.toContain('Archived Org');
  });

  it('does not claim policies move with the device, since the move removes its own policy assignments (#12491)', () => {
    renderDialog();
    expect(screen.getByText(/history and tickets move with it/i)).toBeTruthy();
    expect(screen.queryByText(/policies move with it/i)).toBeNull();
  });

  it('loads the chosen organization\'s sites and disables submit until both are chosen', async () => {
    renderDialog();
    expect(screen.getByTestId('move-org-submit')).toBeDisabled();
    await userEvent.selectOptions(screen.getByTestId('move-org-target-org'), 'o2');
    // Without an explicit limit the route defaults to 50 (utils/pagination.ts),
    // so an org with more sites than that has targets the tech cannot select at
    // all. `fetchAllSites` (#6412) pages to exhaustion at the route's max
    // (100) instead of a single fixed limit, so the request carries explicit
    // `page`/`limit` params.
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/orgs/sites?organizationId=o2&page=1&limit=100', { orgIdOverride: 'o2' }),
    );
    expect(screen.getByTestId('move-org-submit')).toBeDisabled();
    await userEvent.selectOptions(await screen.findByTestId('move-org-target-site'), 's2');
    expect(screen.getByTestId('move-org-submit')).toBeEnabled();
  });

  it('offers a site from the SECOND page — the destination the old single-page fetch hid (#6412)', async () => {
    // 105 sites: the pre-fix picker asked once and rendered whatever the route
    // returned (50 by default, 100 at most), so `site-105` was a move target
    // the technician could not reach by any route in the UI.
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `site-${i + 1}`, name: `Site ${i + 1}`, orgId: 'o2' }));
    const page2 = Array.from({ length: 5 }, (_, i) => ({ id: `site-${i + 101}`, name: `Site ${i + 101}`, orgId: 'o2' }));
    fetchMock.mockImplementation(async (path: string) => ({
      ok: true,
      json: async () => {
        if (path === '/users/me') return { mfaMethod: 'totp' };
        if (path === '/auth/passkeys') return { passkeys: [] };
        if (path.startsWith('/orgs/sites?organizationId=o2')) {
          const page = new URLSearchParams(path.split('?')[1]).get('page');
          // Default to page 1 when the caller sends no `page` — that is what the
          // server does, and it is what makes this test FAIL against the
          // pre-fix single-request picker instead of passing vacuously.
          return page === '2'
            ? { data: page2, pagination: { total: 105 } }
            : { data: page1, pagination: { total: 105 } };
        }
        return {};
      },
    }));

    renderDialog();
    await userEvent.selectOptions(screen.getByTestId('move-org-target-org'), 'o2');

    const sitePicker = await screen.findByTestId('move-org-target-site');
    await waitFor(() =>
      expect(Array.from(sitePicker.querySelectorAll('option')).map((o) => o.getAttribute('value'))).toContain('site-105'),
    );
    await userEvent.selectOptions(sitePicker, 'site-105');
    expect(screen.getByTestId('move-org-submit')).toBeEnabled();
  });

  it('submits WITHOUT a grant first, then reveals the factor step on 403 STEP_UP_REQUIRED', async () => {
    moveMock.mockRejectedValueOnce(stepUpDenial);
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));

    await waitFor(() => expect(screen.getByTestId('move-org-stepup-code')).toBeInTheDocument());
    expect(moveMock.mock.calls[0]).toEqual(['d1', { orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: false }]);
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('confirms the code with Enter once it is complete, and calls a wrong code a wrong code', async () => {
    moveMock.mockRejectedValueOnce(stepUpDenial);
    mintMock.mockRejectedValueOnce(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    const code = await screen.findByTestId('move-org-stepup-code');
    await userEvent.type(code, '12345{Enter}');
    expect(mintMock).not.toHaveBeenCalled();
    await userEvent.type(code, '6{Enter}');
    expect(mintMock).toHaveBeenCalledWith(expect.objectContaining({ reauth: { method: 'totp', code: '123456' } }));
    expect(await screen.findByTestId('move-org-error')).toHaveTextContent('This code is wrong.');
    expect(screen.queryByText('Invalid credentials')).toBeNull();
  });

  it('mints against the SAME canonical resource it submitted, then resubmits carrying the grant', async () => {
    moveMock.mockRejectedValueOnce(stepUpDenial).mockResolvedValueOnce({ success: true, device: null });
    mintMock.mockResolvedValueOnce('grant-1');
    const onCompleted = vi.fn();
    renderDialog({ onCompleted });
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
    await userEvent.click(screen.getByTestId('move-org-submit'));

    await waitFor(() => expect(moveMock).toHaveBeenCalledTimes(2));
    // Whole-object equality: an added or dropped field would change the server digest.
    expect(mintMock).toHaveBeenCalledWith({
      operation: 'device_move_org',
      resource: RESOURCE,
      reauth: { method: 'totp', code: '123456' },
    });
    expect(moveMock.mock.calls[1]).toEqual([
      'd1',
      { orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: false, stepUpGrant: 'grant-1' },
    ]);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ targetOrgId: 'o2', targetOrgName: 'Target Org' }));
  });

    it('uses the linked IdP by default, keeping the exact move resource without a Breeze code', async () => {
      ssoOptionsMock.mockResolvedValue([{ id: 'keycloak', name: 'Keycloak' }]);
      ssoMintMock.mockResolvedValue('idp-grant');
      moveMock.mockRejectedValueOnce(stepUpDenial).mockResolvedValueOnce({ success: true });
      renderDialog({ passkeyCount: 0, mfaMethod: null });
      await chooseTarget();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      expect(await screen.findByTestId('move-org-stepup-sso')).toBeInTheDocument();
      expect(screen.queryByTestId('move-org-stepup-code')).toBeNull();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      await waitFor(() => expect(moveMock).toHaveBeenCalledTimes(2));
      expect(ssoMintMock).toHaveBeenCalledWith({
        providerId: 'keycloak', resource: RESOURCE, signal: expect.any(AbortSignal),
      });
      expect(moveMock.mock.calls[1][1]).toEqual({
        orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: false, stepUpGrant: 'idp-grant',
      });
      expect(mintMock).not.toHaveBeenCalled();
    });

    it('keeps the local factor as an explicit alternative to the IdP', async () => {
      ssoOptionsMock.mockResolvedValue([{ id: 'keycloak', name: 'Keycloak' }]);
      moveMock.mockRejectedValueOnce(stepUpDenial);
      renderDialog();
      await chooseTarget();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      await userEvent.selectOptions(await screen.findByTestId('move-org-stepup-method'), '');
      expect(screen.getByTestId('move-org-stepup-code')).toBeInTheDocument();
      expect(screen.queryByTestId('move-org-stepup-sso')).toBeNull();
    });

    it('surfaces discovery failure while preserving a usable local factor', async () => {
      ssoOptionsMock.mockRejectedValue(new Error('Unavailable'));
      moveMock.mockRejectedValueOnce(stepUpDenial);
      renderDialog();
      await chooseTarget();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      expect(await screen.findByTestId('move-org-stepup-code')).toBeInTheDocument();
      expect(screen.getByTestId('move-org-error')).toHaveTextContent(/verification options/i);
    });

    it('aborts a pending IdP ceremony when closed and never moves on a late result', async () => {
      ssoOptionsMock.mockResolvedValue([{ id: 'keycloak', name: 'Keycloak' }]);
      let finish!: (grant: string) => void;
      ssoMintMock.mockReturnValue(new Promise<string>((resolve) => { finish = resolve; }));
      moveMock.mockRejectedValueOnce(stepUpDenial);
      const { rerender } = renderDialog();
      await chooseTarget();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      await screen.findByTestId('move-org-stepup-sso');
      await userEvent.click(screen.getByTestId('move-org-submit'));
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
      expect(screen.getByTestId('move-org-stepup-method')).toBeDisabled();
      const { signal } = ssoMintMock.mock.calls[0][0];
      rerender(<MoveDeviceOrgDialog open={false} device={DEVICE} onClose={vi.fn()} onCompleted={vi.fn()} />);
      expect(signal.aborted).toBe(true);
      await act(async () => { finish('late-grant'); });
      expect(moveMock).toHaveBeenCalledTimes(1);
    });
  it('a grant-carrying resubmit refused with STEP_UP_REQUIRED again says so instead of silently emptying the code', async () => {
    // The route answers a consumed / raced / epoch-bumped grant with the same
    // 403 body as a missing one (MoveOrgStepUpConsumedError in moveOrg.ts).
    moveMock.mockRejectedValueOnce(stepUpDenial).mockRejectedValueOnce(stepUpDenial);
    mintMock.mockResolvedValueOnce('grant-1');
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
    await userEvent.click(screen.getByTestId('move-org-submit'));

    await waitFor(() => expect(moveMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('move-org-error')).toHaveTextContent(/fresh/i);
    expect(screen.getByTestId('move-org-stepup-code')).toHaveValue('');
  });

  it('does not dispatch after cancellation during step-up', async () => {
    moveMock.mockRejectedValueOnce(stepUpDenial);
    let finish!: (grant: string) => void;
    mintMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { unmount } = renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(mintMock).toHaveBeenCalledOnce());
    unmount();
    await act(async () => finish('late-grant'));
    expect(moveMock).toHaveBeenCalledTimes(1);
  });

  it('shows the MFA copy, not the factor step, on 403 MFA_REQUIRED', async () => {
    moveMock.mockRejectedValueOnce(Object.assign(new Error('MFA required'), { status: 403, code: 'MFA_REQUIRED' }));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(screen.getByText(/complete mfa sign-in/i)).toBeInTheDocument());
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
  });

  describe('with a text-message code', () => {
    const options = (sms: boolean) => ({
      success: true, options: { allowedMethods: { totp: true, sms, passkey: true }, phoneConfigured: true },
    });
    const send = () => userEvent.click(screen.getByTestId('move-org-stepup-send-sms'));
    const submit = () => userEvent.click(screen.getByTestId('move-org-submit'));
    async function toStepUp(props = {}) {
      moveMock.mockRejectedValueOnce(stepUpDenial);
      renderDialog(props);
      await chooseTarget();
      await submit();
    }
    beforeEach(() => {
      sendSmsMock.mockResolvedValue(undefined);
      mfaOptionsMock.mockResolvedValue(options(true));
      fetchMock.mockImplementation(async (path: string) => ({
        ok: true,
        json: async () => {
          if (path === '/users/me') return { mfaEnabled: true, mfaMethod: 'sms' };
          if (path === '/auth/passkeys') return { passkeys: [] };
          if (path.startsWith('/orgs/sites?organizationId=o2')) return { data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] };
          return {};
        },
      }));
    });

    it.each([
      ['found by the dialog', {}],
      ['known to the caller', { passkeyCount: 0, mfaMethod: 'sms' }],
    ])('sends one on request and mints with it, the factors %s', async (_from, props) => {
      await toStepUp(props);
      await screen.findByTestId('move-org-stepup-send-sms');
      expect(sendSmsMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId('move-org-stepup-code')).toBeNull();
      expect(screen.getByTestId('move-org-submit')).toBeDisabled();
      await send();
      await userEvent.type(await screen.findByLabelText('Text-message code'), '123456');
      mintMock.mockResolvedValueOnce('sms-grant');
      moveMock.mockResolvedValueOnce({ success: true, device: null });
      await submit();
      await waitFor(() => expect(moveMock).toHaveBeenCalledTimes(2));
      expect(mintMock).toHaveBeenCalledWith({
        operation: 'device_move_org', resource: RESOURCE, reauth: { method: 'sms', code: '123456' },
      });
      expect(moveMock.mock.calls[1][1]).toMatchObject({ stepUpGrant: 'sms-grant' });
    });

    it('does not talk about an authenticator app when the code is wrong', async () => {
      await toStepUp();
      await screen.findByTestId('move-org-stepup-send-sms');
      await send();
      await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '111111');
      mintMock.mockRejectedValueOnce(Object.assign(new Error('raw'), { responseCode: 'mfa_proof_invalid' }));
      await submit();
      expect(await screen.findByTestId('move-org-error')).toHaveTextContent('Verification was not accepted. Try again.');
      expect(screen.getByTestId('move-org-stepup-code')).toBeInTheDocument();
    });

    it('asks for a new one after a move that used it failed', async () => {
      await toStepUp();
      await screen.findByTestId('move-org-stepup-send-sms');
      await send();
      await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
      mintMock.mockResolvedValueOnce('sms-grant');
      moveMock.mockRejectedValueOnce(Object.assign(new Error('Server error'), { status: 500 }));
      await submit();
      await screen.findByTestId('move-org-error');
      expect(screen.queryByTestId('move-org-stepup-code')).toBeNull();
      await send();
      expect(await screen.findByTestId('move-org-stepup-code')).toHaveValue('');
    });

    it('is the Breeze factor beside single sign-on', async () => {
      ssoOptionsMock.mockResolvedValue([{ id: 'keycloak', name: 'Keycloak' }]);
      await toStepUp();
      await screen.findByTestId('move-org-stepup-sso');
      expect(screen.queryByTestId('move-org-stepup-send-sms')).toBeNull();
      await userEvent.selectOptions(screen.getByTestId('move-org-stepup-method'), '');
      expect(screen.getByTestId('move-org-stepup-send-sms')).toBeInTheDocument();
    });

    it('is not offered when the policy does not allow SMS', async () => {
      mfaOptionsMock.mockResolvedValue(options(false));
      await toStepUp({ passkeyCount: 0, mfaMethod: 'sms' });
      await screen.findByTestId('move-org-no-factor');
      expect(screen.queryByTestId('move-org-submit')).toBeNull();
    });
  });

  it('a password-only account is only blocked after the server requests step-up', async () => {
    renderDialog({ passkeyCount: 0, mfaMethod: null });
    moveMock.mockRejectedValueOnce(stepUpDenial);
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await screen.findByTestId('move-org-no-factor');
    expect(screen.getByText(/authenticator app or passkey/i)).toBeInTheDocument();
    expect(screen.queryByTestId('move-org-submit')).not.toBeInTheDocument();
  });

  it('discovers passkeys with omitted factor props and mints with the passkey ceremony', async () => {
    fetchMock.mockImplementation(async (path: string) => ({
      ok: true,
      json: async () => {
        if (path === '/users/me') return { mfaMethod: null };
        if (path === '/auth/passkeys') return { passkeys: [{ id: 'p1' }] };
        if (path.startsWith('/orgs/sites?organizationId=o2')) return { data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] };
        return {};
      },
    }));
    moveMock.mockRejectedValueOnce(stepUpDenial).mockResolvedValueOnce({ success: true, device: null });
    mintMock.mockResolvedValueOnce('passkey-grant');
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await screen.findByTestId('move-org-stepup-passkey');
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(mintMock).toHaveBeenCalledWith(expect.objectContaining({ reauth: { method: 'passkey' } })));
    expect(moveMock.mock.calls[1][1].stepUpGrant).toBe('passkey-grant');
  });

  it('shows discovery failure without guessing a factor or minting a grant', async () => {
    fetchMock.mockImplementation(async (path: string) =>
      path.startsWith('/orgs/sites')
        ? { ok: true, json: async () => ({ data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] }) }
        : { ok: false, json: async () => ({}) },
    );
    moveMock.mockRejectedValueOnce(stepUpDenial);
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await screen.findByTestId('move-org-error');
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('admits first-submit success without discovery even with no usable configured factor', async () => {
    moveMock.mockResolvedValueOnce({ success: true, device: null });
    const onCompleted = vi.fn();
    renderDialog({ passkeyCount: 0, mfaMethod: null, onCompleted });
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalledWith('/users/me');
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('on 409 TICKET_MOVE_CURRENCY_BLOCKED offers the accept checkbox ONLY to invoices:write and re-mints against acceptCurrencyMismatch:true', async () => {
    canMock.mockImplementation((r: string, a: string) => r === 'invoices' && a === 'write');
    const details = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 3, unbilledParts: 1, blockedByCurrency: [] };
    moveMock
      .mockRejectedValueOnce(Object.assign(new Error('Unbilled work'), { status: 409, code: 'TICKET_MOVE_CURRENCY_BLOCKED', details }))
      .mockRejectedValueOnce(stepUpDenial)
      .mockResolvedValueOnce({ success: true, device: null });
    mintMock.mockResolvedValueOnce('grant-2');
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    const accept = await screen.findByTestId('move-org-currency-accept');
    expect(screen.getByText(/USD → EUR/)).toBeInTheDocument();
    await userEvent.click(accept);
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
    await userEvent.click(screen.getByTestId('move-org-submit'));

    await waitFor(() => expect(moveMock).toHaveBeenCalledTimes(3));
    expect(moveMock.mock.calls[1][1]).toEqual({ orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: true });
    expect(mintMock).toHaveBeenCalledWith(expect.objectContaining({ resource: { ...RESOURCE, acceptCurrencyMismatch: true } }));
    expect(moveMock.mock.calls[2][1]).toEqual({ orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: true, stepUpGrant: 'grant-2' });
  });

  // The SHIPPED server order with 2FA on (routes/devices/moveOrg.ts): the grant
  // is validated and CONSUMED before the in-transaction currency guard runs, so
  // the 409 arrives on the resubmit that carried a grant — while the dialog is
  // in the step-up phase. The burned grant was bound to acceptCurrencyMismatch:
  // false, so the accept path needs a NEW grant for the new digest.
  it('a 409 currency block that arrives AFTER step-up returns to the form so the mismatch can be accepted and re-proved', async () => {
    canMock.mockImplementation((r: string, a: string) => r === 'invoices' && a === 'write');
    const details = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 3, unbilledParts: 1, blockedByCurrency: [] };
    moveMock
      .mockRejectedValueOnce(stepUpDenial)
      .mockRejectedValueOnce(Object.assign(new Error('Unbilled work'), { status: 409, code: 'TICKET_MOVE_CURRENCY_BLOCKED', details }))
      .mockRejectedValueOnce(stepUpDenial)
      .mockResolvedValueOnce({ success: true, device: null });
    mintMock.mockResolvedValueOnce('grant-a').mockResolvedValueOnce('grant-b');
    const onCompleted = vi.fn();
    renderDialog({ onCompleted });
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '123456');
    await userEvent.click(screen.getByTestId('move-org-submit'));

    const accept = await screen.findByTestId('move-org-currency-accept');
    expect(accept).toBeEnabled();
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
    await userEvent.click(accept);
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await userEvent.type(await screen.findByTestId('move-org-stepup-code'), '654321');
    await userEvent.click(screen.getByTestId('move-org-submit'));

    await waitFor(() => expect(onCompleted).toHaveBeenCalled());
    expect(mintMock.mock.calls[0][0].resource).toEqual(RESOURCE);
    expect(mintMock.mock.calls[1][0]).toEqual({
      operation: 'device_move_org',
      resource: { ...RESOURCE, acceptCurrencyMismatch: true },
      reauth: { method: 'totp', code: '654321' },
    });
    // The burned grant is never replayed; the accept submit goes out bare first.
    expect(moveMock.mock.calls[2][1]).toEqual({ orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: true });
    expect(moveMock.mock.calls[3][1]).toEqual({ orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: true, stepUpGrant: 'grant-b' });
  });

  it('on 409 TICKET_MOVE_CURRENCY_BLOCKED without invoices:write explains and offers no checkbox', async () => {
    const details = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 3, unbilledParts: 1, blockedByCurrency: [] };
    moveMock.mockRejectedValueOnce(Object.assign(new Error('Unbilled work'), { status: 409, code: 'TICKET_MOVE_CURRENCY_BLOCKED', details }));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await screen.findByText(/invoice write permission/i);
    expect(screen.queryByTestId('move-org-currency-accept')).not.toBeInTheDocument();
  });

  it('explains a 409 PAM_DEVICE_MOVE_BLOCKED in localized copy, not the raw server text', async () => {
    moveMock.mockRejectedValueOnce(Object.assign(
      new Error('Device organization move is blocked because durable PAM lifecycle evidence exists'),
      { status: 409, code: 'PAM_DEVICE_MOVE_BLOCKED' },
    ));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(screen.getByTestId('move-org-error')).toHaveTextContent(/not enabled on this deployment/i));
    expect(screen.getByTestId('move-org-error')).not.toHaveTextContent(/durable PAM lifecycle evidence/);
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
  });

  it('explains a 409 PAM_DEVICE_MOVE_ACTIVE as a session that has not finished cleanup', async () => {
    moveMock.mockRejectedValueOnce(Object.assign(
      new Error('raw server text'),
      { status: 409, code: 'PAM_DEVICE_MOVE_ACTIVE' },
    ));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(screen.getByTestId('move-org-error')).toHaveTextContent(/not finished cleanup/i));
    expect(screen.getByTestId('move-org-error')).not.toHaveTextContent('raw server text');
    expect(screen.queryByTestId('move-org-stepup-code')).not.toBeInTheDocument();
  });

  it('on a client timeout says the move may still be completing instead of a bare failure (#7988)', async () => {
    const onCompleted = vi.fn();
    moveMock.mockRejectedValueOnce(new DOMException('Request timed out after 300s', 'TimeoutError'));
    renderDialog({ onCompleted });
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(screen.getByText(/may still be completing/i)).toBeInTheDocument());
    expect(screen.queryByText(/timed out after 300s/)).not.toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it.each([502, 504, 524])('treats a %i gateway timeout as possibly still completing (#7988)', async (status) => {
    moveMock.mockRejectedValueOnce(Object.assign(new Error('Failed to move device'), { status }));
    renderDialog();
    await chooseTarget();
    await userEvent.click(screen.getByTestId('move-org-submit'));
    await waitFor(() => expect(screen.getByText(/may still be completing/i)).toBeInTheDocument());
  });

  describe('device-level configuration policy assignments the move removes (#12491)', () => {
    const ASSIGNMENTS_PATH = '/configuration-policies/assignments/target?level=device&targetId=d1';
    const originalOrgs = orgState.organizations;
    const respondWith = (assignments: { ok: boolean; data?: unknown[] }) => {
      fetchMock.mockImplementation(async (path: string) => {
        if (path === ASSIGNMENTS_PATH) return { ok: assignments.ok, status: assignments.ok ? 200 : 403, json: async () => ({ data: assignments.data }) };
        return {
          ok: true,
          json: async () => (path.startsWith('/orgs/sites?organizationId=o2') ? { data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] } : {}),
        };
      });
    };
    const ROWS = [
      { assignment: { id: 'a1' }, policyName: 'Org Policy', policyOrgId: 'o1', policyPartnerId: null },
      { assignment: { id: 'a2' }, policyName: 'MSP Policy', policyOrgId: null, policyPartnerId: 'p1' },
    ];
    const withTargetPartner = (partnerId: string) => {
      orgState.organizations = [
        { id: 'o1', name: 'Current Org', status: 'active', partnerId: 'p1' },
        { id: 'o2', name: 'Target Org', status: 'active', partnerId },
      ];
    };
    afterEach(() => { orgState.organizations = originalOrgs; });

    it('lists the org-owned policy and leaves out the partner-owned one on a same-partner move', async () => {
      withTargetPartner('p1');
      respondWith({ ok: true, data: ROWS });
      renderDialog();

      const block = await screen.findByTestId('move-org-policy-assignments');
      expect(block).toHaveTextContent('Org Policy');
      await chooseTarget();
      expect(screen.getByTestId('move-org-policy-assignments')).toHaveTextContent('Org Policy');
      expect(screen.getByTestId('move-org-policy-assignments')).not.toHaveTextContent('MSP Policy');
    });

    it('lists the partner-owned policy too when the target organization is under another partner', async () => {
      withTargetPartner('p2');
      respondWith({ ok: true, data: ROWS });
      renderDialog();

      await screen.findByTestId('move-org-policy-assignments');
      await chooseTarget();
      expect(screen.getByTestId('move-org-policy-assignments')).toHaveTextContent('MSP Policy');
    });

    it('shows nothing and still moves the device when the assignments read fails', async () => {
      withTargetPartner('p1');
      respondWith({ ok: false });
      moveMock.mockResolvedValueOnce(undefined);
      const onCompleted = vi.fn();
      renderDialog({ onCompleted });

      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(ASSIGNMENTS_PATH, { orgIdOverride: 'o1' }));
      await chooseTarget();
      expect(screen.queryByTestId('move-org-policy-assignments')).not.toBeInTheDocument();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ targetOrgId: 'o2', targetOrgName: 'Target Org' }));
    });
  });

  describe('what the move drops: custom field values and static group memberships', () => {
    const FIELDS = [
      { id: 'f1', name: 'Asset owner', fieldKey: 'asset_owner', orgId: 'o1', partnerId: null },
      { id: 'f2', name: 'Rack', fieldKey: 'rack', orgId: 'o1', partnerId: null },
      { id: 'f3', name: 'Rack number', fieldKey: 'rack', orgId: 'o2', partnerId: null },
      { id: 'f4', name: 'Tier', fieldKey: 'tier', orgId: null, partnerId: 'p1' },
      { id: 'f5', name: 'Floor', fieldKey: 'floor', orgId: 'o1', partnerId: null },
    ];
    const DEVICE = {
      id: 'd1',
      customFields: { asset_owner: 'Kim', rack: 'A1', tier: 'gold', floor: null },
      groups: [
        { groupId: 'g1', groupName: 'Hand-picked', groupType: 'static' },
        { groupId: 'g2', groupName: 'All Windows', groupType: 'dynamic' },
      ],
    };
    const originalOrgs = orgState.organizations;
    beforeEach(() => {
      orgState.organizations = [
        { id: 'o1', name: 'Current Org', status: 'active', partnerId: 'p1' },
        { id: 'o2', name: 'Target Org', status: 'active', partnerId: 'p1' },
      ];
    });
    afterEach(() => { orgState.organizations = originalOrgs; });
    const serve = (answers: { device?: unknown; fields?: unknown }) => fetchMock.mockImplementation(async (path: string) => {
      const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (path.startsWith('/orgs/sites?organizationId=o2')) return ok({ data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] });
      if (path === '/devices/d1') return answers.device ? ok(answers.device) : new Response('{}', { status: 500 });
      if (path === '/custom-fields') return answers.fields ? ok({ data: answers.fields }) : new Response('{}', { status: 403 });
      return ok({});
    });

    it('names the values the target does not know and the static groups, and nothing that stays', async () => {
      serve({ device: DEVICE, fields: FIELDS });
      renderDialog();
      await chooseTarget();
      const block = await screen.findByTestId('move-org-losses');
      expect(block).toHaveTextContent('Asset owner');
      expect(block).toHaveTextContent('Hand-picked');
      for (const kept of ['Rack', 'Tier', 'Floor', 'All Windows']) expect(block).not.toHaveTextContent(kept);
      expect(fetchMock).toHaveBeenCalledWith('/custom-fields', { orgIdOverride: 'o2' });
    });

    it('says nothing when nothing is lost', async () => {
      serve({ device: { ...DEVICE, customFields: { tier: 'gold' }, groups: [] }, fields: FIELDS });
      renderDialog();
      await chooseTarget();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/custom-fields', expect.anything()));
      expect(screen.queryByTestId('move-org-losses')).toBeNull();
    });

    it.each([['the device', { fields: FIELDS }], ['the fields', { device: DEVICE }]])('names the two kinds when the read of %s fails', async (_what, answers) => {
      serve(answers);
      renderDialog();
      await chooseTarget();
      expect(await screen.findByTestId('move-org-losses')).toHaveTextContent(/custom fields.*static groups/i);
    });

    it('hands the numbers of the move on', async () => {
      serve({ device: DEVICE, fields: FIELDS });
      const lost = { customFieldValues: 1, staticGroupMemberships: 2 };
      moveMock.mockResolvedValueOnce({ success: true, device: null, lost });
      const onCompleted = vi.fn();
      renderDialog({ onCompleted });
      await chooseTarget();
      await userEvent.click(screen.getByTestId('move-org-submit'));
      await waitFor(() => expect(onCompleted).toHaveBeenCalledWith({ targetOrgId: 'o2', targetOrgName: 'Target Org', lost }));
    });
  });

  it('shows the no-other-org state when every other org is inactive', () => {
    orgState.organizations = [
      { id: 'o1', name: 'Current Org', status: 'active' },
      { id: 'o3', name: 'Archived Org', status: 'archived' },
    ];
    renderDialog();
    expect(screen.getByTestId('move-org-no-targets')).toBeInTheDocument();
    expect(screen.queryByTestId('move-org-submit')).not.toBeInTheDocument();
    orgState.organizations = [
      { id: 'o1', name: 'Current Org', status: 'active' },
      { id: 'o2', name: 'Target Org', status: 'active' },
      { id: 'o3', name: 'Archived Org', status: 'archived' },
    ];
  });
});

it('stays open on Escape while its request is under way', async () => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (path: string) => ({
    ok: true,
    json: async () => (path.startsWith('/orgs/sites') ? { data: [{ id: 's2', name: 'Site Two', orgId: 'o2' }] } : {}),
  }));
  moveMock.mockReturnValue(new Promise(() => {}));
  const onClose = vi.fn();
  renderDialog({ onClose });
  await chooseTarget();
  await userEvent.click(screen.getByTestId('move-org-submit'));
  expect(moveMock).toHaveBeenCalled();
  await userEvent.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});
