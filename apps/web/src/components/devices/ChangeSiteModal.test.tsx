import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import ChangeSiteModal, { type ChangeSiteSubject } from './ChangeSiteModal';
import { fetchWithAuth } from '../../stores/auth';
import type { Device } from './deviceTypes';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 400): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const device: Device = {
  id: 'dev-1',
  hostname: 'host-1',
  os: 'windows',
  osVersion: '10',
  status: 'online',
  cpuPercent: 0,
  ramPercent: 0,
  lastSeen: '2026-04-18T00:00:00Z',
  orgId: 'org-1',
  orgName: 'Acme',
  siteId: 'site-a',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  tags: [],
};

const SITE_A = { id: 'site-a', orgId: 'org-1', name: 'HQ' };
const SITE_B = { id: 'site-b', orgId: 'org-1', name: 'Branch' };

describe('ChangeSiteModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches sites scoped to the device org', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));

    render(
      <ChangeSiteModal device={device} isOpen onClose={vi.fn()} onSaved={vi.fn()} />
    );

    await waitFor(() => {
      // `fetchAllSites` (#6412) pages to exhaustion, so the request also
      // carries explicit `page`/`limit` params, pinned to that organization.
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/orgs/sites?organizationId=${device.orgId}&page=1&limit=100`,
        { orgIdOverride: device.orgId },
      );
    });
  });

  it('marks the current site with a space before "(current)" and names the close button (#10082)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));

    render(
      <ChangeSiteModal device={device} isOpen onClose={vi.fn()} onSaved={vi.fn()} />
    );

    expect(await screen.findByRole('option', { name: 'HQ (current)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Branch' })).toBeTruthy();
    expect(screen.getByTestId('change-site-close')).toHaveAccessibleName('Cancel');
  });

  it('disables the move button until a different site is chosen', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));

    render(
      <ChangeSiteModal device={device} isOpen onClose={vi.fn()} onSaved={vi.fn()} />
    );

    const moveButton = await screen.findByRole('button', { name: /move device/i });
    expect(moveButton).toBeDisabled();

    const select = await screen.findByLabelText(/new site/i);
    fireEvent.change(select, { target: { value: 'site-b' } });
    expect(moveButton).not.toBeDisabled();
  });

  it('submits PATCH with the new siteId and calls onSaved on success', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }))
      .mockResolvedValueOnce(makeJsonResponse({ id: device.id, siteId: 'site-b' }));

    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <ChangeSiteModal device={device} isOpen onClose={onClose} onSaved={onSaved} />
    );

    const select = await screen.findByLabelText(/new site/i);
    fireEvent.change(select, { target: { value: 'site-b' } });

    fireEvent.click(screen.getByRole('button', { name: /move device/i }));

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    expect(fetchWithAuthMock).toHaveBeenLastCalledWith(
      `/devices/${device.id}`,
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ siteId: 'site-b', expectedSiteId: 'site-a' }),
      })
    );
  });

  it('stays open on Escape while its request is under way', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }))
      .mockReturnValueOnce(new Promise(() => {}));
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ChangeSiteModal device={device} isOpen onClose={onClose} onSaved={vi.fn()} />);
    await user.selectOptions(await screen.findByLabelText(/new site/i), 'site-b');
    await user.click(screen.getByRole('button', { name: /move device/i }));
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('surfaces API error to the user and does not close', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }))
      .mockResolvedValueOnce(makeJsonResponse({ error: 'Target site not found' }, false));

    const onClose = vi.fn();
    const onSaved = vi.fn();

    render(
      <ChangeSiteModal device={device} isOpen onClose={onClose} onSaved={onSaved} />
    );

    const select = await screen.findByLabelText(/new site/i);
    fireEvent.change(select, { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: /move device/i }));

    expect(await screen.findByText(/target site not found/i)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the policy-implication note naming the device', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));
    render(<ChangeSiteModal device={{ ...device, hostname: 'PC-1' }} isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(
      await screen.findByText(
        /Moving changes which site's configuration policies, maintenance windows, alert routing and reports apply to PC-1\. Breeze will not move it back automatically\./,
      ),
    ).toBeInTheDocument();
  });

  it('on 409 device_site_changed shows the moved-by-someone-else message and stays open', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }))
      .mockResolvedValueOnce(
        makeJsonResponse({ error: 'device_site_changed', currentSiteId: 'site-b' }, false, 409),
      );
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<ChangeSiteModal device={device} isOpen onClose={onClose} onSaved={onSaved} />);

    fireEvent.change(await screen.findByLabelText(/new site/i), { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: /move device/i }));

    expect(
      await screen.findByText(/This device was moved by someone else — reload to see its current site/),
    ).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ChangeSiteModal — generalised subject + submit (network assets)', () => {
  const subject: ChangeSiteSubject = {
    id: 'asset-1',
    name: 'Core switch',
    orgId: 'org-1',
    siteId: 'site-a',
    siteName: 'HQ',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches sites for the subject org and hands the chosen site to submit instead of PATCHing /devices', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));
    const submit = vi.fn().mockResolvedValue({ siteMove: { unlinkedDevice: false } });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <ChangeSiteModal subject={subject} submit={submit} isOpen onClose={onClose} onSaved={onSaved} />
    );

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/orgs/sites?organizationId=${subject.orgId}&page=1&limit=100`,
        { orgIdOverride: subject.orgId },
      );
    });
    expect(screen.getByText('Core switch')).toBeInTheDocument();

    const select = await screen.findByLabelText(/new site/i);
    fireEvent.change(select, { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: /move device/i }));

    await waitFor(() => {
      expect(submit).toHaveBeenCalledWith('site-b', 'Branch');
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    // Only the site listing went through fetchWithAuth; the write is the caller's.
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('does not show the device policy note and never sends expectedSiteId', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));
    const submit = vi.fn().mockResolvedValue({});
    render(
      <ChangeSiteModal subject={subject} submit={submit} isOpen onClose={vi.fn()} onSaved={vi.fn()} />
    );
    fireEvent.change(await screen.findByLabelText(/new site/i), { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: /move device/i }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('site-b', 'Branch'));
    expect(submit.mock.calls[0]).toHaveLength(2);
    expect(screen.queryByText(/configuration policies, maintenance windows/i)).not.toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it('shows a submit rejection inline and keeps the dialog open', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));
    const submit = vi.fn().mockRejectedValue(new Error('Access to this site denied'));
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <ChangeSiteModal subject={subject} submit={submit} isOpen onClose={onClose} onSaved={onSaved} />
    );

    const select = await screen.findByLabelText(/new site/i);
    fireEvent.change(select, { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: /move device/i }));

    expect(await screen.findByText(/access to this site denied/i)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('omits the "within <org>" clause when the subject carries no org name', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }));

    render(
      <ChangeSiteModal subject={subject} submit={vi.fn()} isOpen onClose={vi.fn()} onSaved={vi.fn()} />
    );

    await screen.findByLabelText(/new site/i);
    expect(screen.queryByText(/to a different site within/i)).not.toBeInTheDocument();
    expect(screen.getByText(/to a different site\./i)).toBeInTheDocument();
  });
});

describe('ChangeSiteModal: a move that failed, in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says so in that language when the server gives no reason', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [SITE_A, SITE_B] }))
      .mockResolvedValueOnce(makeJsonResponse({}, false, 500));
    render(<ChangeSiteModal device={device} isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'site-b' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('devices:changeSiteModal.moveDevice') }));
    const text = i18n.t('devices:changeSiteModal.failedToChangeSite');
    expect(text).not.toBe('Failed to move the device to the site');
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});
