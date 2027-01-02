import '@/lib/i18n';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { fetchMock, mintMock, sitesMock, toastMock, orgState } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  mintMock: vi.fn(),
  sitesMock: vi.fn(),
  toastMock: vi.fn(),
  orgState: {
    organizations: [
      { id: 'org-a', name: 'Acme', status: 'active' },
      { id: 'org-archived', name: 'Old Co', status: 'archived' },
    ],
    organizationsLoaded: true,
    organizationsFailure: null as 'denied' | 'failed' | null,
    fetchOrganizations: vi.fn(async () => undefined),
  },
}));

vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof orgState) => unknown) => selector(orgState),
}));
vi.mock('@/lib/fetchAllSites', () => ({ fetchAllSites: sitesMock }));
vi.mock('../../lib/mfaStepUp', () => ({
  mintStepUpGrant: mintMock,
  StepUpMintError: class StepUpMintError extends Error {},
}));
vi.mock('../shared/Toast', () => ({ showToast: toastMock }));
// #8318: the reattach gate reads the auth store, which this file mocks away.
vi.mock('../../lib/reattachCapability', () => ({ useCanReattachDevice: () => false }));

import AssignParkedDeviceDialog, { type ParkedDeviceSummary } from './AssignParkedDeviceDialog';

const deviceA: ParkedDeviceSummary = {
  id: 'dev-a',
  hostname: 'LAPTOP-A',
  osType: 'windows',
  osVersion: '11',
  serialNumber: 'SER-A',
  manufacturer: 'Dell',
  model: 'XPS',
  primaryMacAddress: 'aa:bb:cc:dd:ee:01',
};
const deviceB: ParkedDeviceSummary = { ...deviceA, id: 'dev-b', hostname: 'LAPTOP-B', serialNumber: 'SER-B' };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

function renderDialog(devices: ParkedDeviceSummary[], onCompleted = vi.fn(), partnerId?: string) {
  render(
    <AssignParkedDeviceDialog
      open
      devices={devices}
      partnerId={partnerId}
      passkeyCount={0}
      mfaMethod="totp"
      onClose={vi.fn()}
      onCompleted={onCompleted}
    />,
  );
  return { onCompleted };
}

async function chooseDestination(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByTestId('assign-parked-target-org'), 'org-a');
  await waitFor(() => expect(screen.getByTestId('assign-parked-target-site')).toBeTruthy());
  await user.selectOptions(screen.getByTestId('assign-parked-target-site'), 'site-1');
}

beforeEach(() => {
  vi.clearAllMocks();
  sitesMock.mockResolvedValue([{ id: 'site-1', name: 'HQ' }]);
  mintMock.mockResolvedValue('grant-1');
});

describe('AssignParkedDeviceDialog', () => {
  it('labels the identity fields as reported by the device', () => {
    renderDialog([deviceA]);
    expect(screen.getByTestId('assign-parked-identity').textContent).toContain('SER-A');
    expect(screen.getByTestId('assign-parked-identity-caption').textContent).toMatch(/reported by the device/i);
  });

  it('is no higher than the window and scrolls inside', () => {
    renderDialog([deviceA]);
    expect(screen.getByRole('dialog')).toHaveClass('max-h-[90vh]', 'overflow-y-auto');
  });

  it('offers only live organizations', () => {
    renderDialog([deviceA]);
    const options = Array.from((screen.getByTestId('assign-parked-target-org') as HTMLSelectElement).options).map((o) => o.value);
    expect(options).toContain('org-a');
    expect(options).not.toContain('org-archived');
  });

  it('keeps submit disabled until the possession checkbox is ticked', async () => {
    const user = userEvent.setup();
    renderDialog([deviceA]);
    await chooseDestination(user);
    const submit = screen.getByTestId('assign-parked-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(screen.getByTestId('assign-parked-possession'));
    expect(submit.disabled).toBe(false);
  });

  it.each([
    ['a network error', new TypeError('Failed to fetch')],
    ['a 500', Object.assign(new Error('Failed to fetch sites (status 500)'), { status: 500 })],
  ])('%s of the sites is said in the site field with Retry, never as "no sites"', async (_name, failure) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    sitesMock.mockRejectedValueOnce(failure);
    renderDialog([deviceA]);
    await user.selectOptions(screen.getByTestId('assign-parked-target-org'), 'org-a');
    expect(await screen.findByText(/The sites of this organization could not be loaded\./)).toBeInTheDocument();
    expect(screen.queryByTestId('assign-parked-no-sites')).toBeNull();
    expect(screen.queryByTestId('assign-parked-error')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('assign-parked-target-site')).toHaveTextContent('HQ');
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
    expect(sitesMock).toHaveBeenCalledTimes(2);
  });

  it('a refused read of the sites says that access is missing and offers no Retry', async () => {
    const user = userEvent.setup();
    sitesMock.mockRejectedValueOnce(Object.assign(new Error('Failed to fetch sites (status 403)'), { status: 403 }));
    renderDialog([deviceA]);
    await user.selectOptions(screen.getByTestId('assign-parked-target-org'), 'org-a');
    expect(await screen.findByText(/You don't have permission to view this\./)).toBeInTheDocument();
    expect(screen.queryByTestId('assign-parked-no-sites')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('single: asks for step-up when the server does, then mints a grant bound to the device and destination', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(200, { success: true, deviceId: 'dev-a', orgId: 'org-a', siteId: 'site-1' }));
    const { onCompleted } = renderDialog([deviceA]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));

    await waitFor(() => expect(screen.getByTestId('assign-parked-stepup-code')).toBeTruthy());
    const firstCall = fetchMock.mock.calls[0]!;
    expect(firstCall[0]).toBe('/pre-assignment/devices/dev-a/assign');
    expect(JSON.parse(firstCall[1].body)).toEqual({ orgId: 'org-a', siteId: 'site-1', possessionConfirmed: true });

    await user.type(screen.getByTestId('assign-parked-stepup-code'), '123456');
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalled());
    expect(mintMock).toHaveBeenCalledWith({
      operation: 'parked_device_assign',
      resource: { deviceId: 'dev-a', targetOrgId: 'org-a', targetSiteId: 'site-1' },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({
      orgId: 'org-a', siteId: 'site-1', possessionConfirmed: true, stepUpGrant: 'grant-1',
    });
  });

  it('Enter in the code field submits, and a wrong code is said in words', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }));
    mintMock.mockRejectedValueOnce(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
    renderDialog([deviceA]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    // An incomplete code is not sent.
    await user.type(await screen.findByTestId('assign-parked-stepup-code'), '12345{Enter}');
    expect(mintMock).not.toHaveBeenCalled();
    await user.type(screen.getByTestId('assign-parked-stepup-code'), '6{Enter}');
    expect(await screen.findByText(/^This code is wrong\./)).toBeInTheDocument();
  });

  // #13250 review: system scope names the partner on the assign routes.
  it('names the partner of a system-scope caller on single and bulk assign', async () => {
    const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }));
    renderDialog([deviceA], vi.fn(), PARTNER);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([p]) => p === `/pre-assignment/devices/dev-a/assign?partnerId=${PARTNER}`)).toBe(true));
    cleanup();

    fetchMock.mockClear();
    renderDialog([deviceA, deviceB], vi.fn(), PARTNER);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([p]) => p === `/pre-assignment/devices/assign-bulk?partnerId=${PARTNER}`)).toBe(true));
  });

  it('bulk: mints ONE grant for the whole batch with the bulk operation', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(200, { results: [{ deviceId: 'dev-a', ok: true }, { deviceId: 'dev-b', ok: false, code: 'DEVICE_IDENTITY_COLLISION' }] }));
    const { onCompleted } = renderDialog([deviceA, deviceB]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-stepup-code')).toBeTruthy());
    expect(fetchMock.mock.calls[0]![0]).toBe('/pre-assignment/devices/assign-bulk');

    await user.type(screen.getByTestId('assign-parked-stepup-code'), '654321');
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-results')).toBeTruthy());
    expect(mintMock).toHaveBeenCalledTimes(1);
    expect(mintMock).toHaveBeenCalledWith({
      operation: 'parked_device_assign_bulk',
      resource: {
        items: [
          { deviceId: 'dev-a', targetOrgId: 'org-a', targetSiteId: 'site-1' },
          { deviceId: 'dev-b', targetOrgId: 'org-a', targetSiteId: 'site-1' },
        ],
      },
      reauth: { method: 'totp', code: '654321' },
    });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({
      items: [
        { deviceId: 'dev-a', orgId: 'org-a', siteId: 'site-1' },
        { deviceId: 'dev-b', orgId: 'org-a', siteId: 'site-1' },
      ],
      possessionConfirmed: true,
      stepUpGrant: 'grant-1',
    });
    expect(screen.getByTestId('assign-parked-result-dev-b').textContent).toMatch(/hostname/i);
    expect(onCompleted).toHaveBeenCalled();
  });

  it('single: offers to accept a hostname collision the server reports', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(409, { error: 'A device with this hostname already exists at the target site', code: 'DEVICE_IDENTITY_COLLISION', collidingDeviceIds: ['other'] }))
      .mockResolvedValueOnce(json(200, { success: true }));
    const { onCompleted } = renderDialog([deviceA]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-accept-collision')).toBeTruthy());
    await user.click(screen.getByTestId('assign-parked-accept-collision'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toMatchObject({ acceptIdentityCollision: true });
  });

  it('single: after a collision refusal, the accept retry reuses the still-valid grant instead of asking again', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(409, { error: 'collision', code: 'DEVICE_IDENTITY_COLLISION', collidingDeviceIds: ['other'] }))
      .mockResolvedValueOnce(json(200, { success: true }));
    const { onCompleted } = renderDialog([deviceA]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-stepup-code')).toBeTruthy());
    await user.type(screen.getByTestId('assign-parked-stepup-code'), '123456');
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-accept-collision')).toBeTruthy());
    await user.click(screen.getByTestId('assign-parked-accept-collision'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(onCompleted).toHaveBeenCalled());
    expect(mintMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body)).toEqual({
      orgId: 'org-a', siteId: 'site-1', possessionConfirmed: true, stepUpGrant: 'grant-1', acceptIdentityCollision: true,
    });
  });

  it('single: a reused grant the server no longer accepts falls back to a fresh step-up', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(409, { error: 'collision', code: 'DEVICE_IDENTITY_COLLISION' }))
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }));
    renderDialog([deviceA]);
    await chooseDestination(user);
    await user.click(screen.getByTestId('assign-parked-possession'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-stepup-code')).toBeTruthy());
    await user.type(screen.getByTestId('assign-parked-stepup-code'), '123456');
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-accept-collision')).toBeTruthy());
    await user.click(screen.getByTestId('assign-parked-accept-collision'));
    await user.click(screen.getByTestId('assign-parked-submit'));
    await waitFor(() => expect(screen.getByTestId('assign-parked-stepup-code')).toBeTruthy());
    expect((screen.getByTestId('assign-parked-stepup-code') as HTMLInputElement).value).toBe('');
  });
});

it('stays open on Escape while its request is under way', async () => {
  const user = userEvent.setup();
  fetchMock.mockReturnValue(new Promise(() => {}));
  const onClose = vi.fn();
  render(
    <AssignParkedDeviceDialog open devices={[deviceA]} passkeyCount={0} mfaMethod="totp" onClose={onClose} onCompleted={vi.fn()} />,
  );
  await chooseDestination(user);
  await user.click(screen.getByRole('checkbox'));
  await user.click(screen.getByTestId('assign-parked-submit'));
  expect(fetchMock).toHaveBeenCalled();
  await user.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});

describe('AssignParkedDeviceDialog: no organizations to choose from', () => {
  const loaded = orgState.organizations;
  const set = (organizations: typeof loaded, organizationsLoaded: boolean, failure: 'denied' | 'failed' | null) =>
    Object.assign(orgState, { organizations, organizationsLoaded, organizationsFailure: failure });
  afterEach(() => { set(loaded, true, null); });
  const dialog = () => (
    <AssignParkedDeviceDialog open devices={[deviceA]} passkeyCount={0} mfaMethod="totp" onClose={vi.fn()} onCompleted={vi.fn()} />
  );

  it('says that the list could not be read, and Retry reads it and leads on into the form', async () => {
    set([], false, 'failed');
    const view = render(dialog());
    expect(screen.queryByTestId('assign-parked-no-orgs')).toBeNull();
    expect(screen.getByTestId('assign-parked-orgs-error')).toHaveTextContent('could not be loaded');
    let done: () => void = () => {};
    orgState.fetchOrganizations.mockClear();
    orgState.fetchOrganizations.mockImplementationOnce(() => new Promise<undefined>((resolve) => { done = () => resolve(undefined); }));
    const user = userEvent.setup();
    const retry = screen.getByTestId('assign-parked-orgs-retry');
    await user.click(retry);
    await user.click(retry);
    expect(orgState.fetchOrganizations).toHaveBeenCalledTimes(1);
    set(loaded, true, null);
    view.rerender(dialog());
    await act(async () => { done(); });
    expect(screen.getByTestId('assign-parked-target-org')).toBeTruthy();
    // The part itself, not only the dialog, which takes back a lost focus too.
    await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-label', 'Organization'));
  });

  it('does not say that there are none when an empty list could not be read again', () => {
    set([], true, 'failed');
    render(dialog());
    expect(screen.getByTestId('assign-parked-orgs-retry')).toBeTruthy();
    expect(screen.queryByTestId('assign-parked-no-orgs')).toBeNull();
  });

  it('offers no Retry when the person may not read the list', () => {
    set([], false, 'denied');
    render(dialog());
    expect(screen.getByTestId('assign-parked-orgs-denied')).toBeTruthy();
    expect(screen.queryByTestId('assign-parked-orgs-retry')).toBeNull();
    expect(screen.queryByTestId('assign-parked-no-orgs')).toBeNull();
  });

  it('claims nothing while the list is still being read', () => {
    set([], false, null);
    render(dialog());
    expect(screen.getByTestId('assign-parked-orgs-loading')).toBeTruthy();
    expect(screen.queryByTestId('assign-parked-no-orgs')).toBeNull();
  });

  it('says that there are none when the list was read', () => {
    set([], true, null);
    render(dialog());
    expect(screen.getByTestId('assign-parked-no-orgs')).toBeTruthy();
  });
});
