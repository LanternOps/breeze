import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The compliance report export. The device list below it is a stub: PatchComplianceDeviceList.test.tsx covers it.
const showToast = vi.fn();
vi.mock('../../components/shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const downloadBlobMock = vi.fn();
vi.mock('@/lib/downloadBlob', () => ({
  downloadBlob: (...a: unknown[]) => downloadBlobMock(...a),
}));
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null }));
vi.mock('../../stores/orgStore', () => {
  const organizations = [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }];
  const read = (select?: (s: unknown) => unknown) => {
    const state = { organizations, currentOrgId: orgState.currentOrgId };
    return select ? select(state) : state;
  };
  return { useOrgStore: Object.assign(read, { getState: () => read(), subscribe: () => () => {} }) };
});

import en from '../../locales/en/patches.json';
import { PatchComplianceDeviceList } from './PatchComplianceDeviceList';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const signIn = (grants: string[] | undefined) =>
  useAuthStore.setState({
    user: {
      id: 'u-1', email: 'reader@example.com', name: 'Reader',
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0]!, action: grant.split(':')[1]! })),
    } as never,
  });

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const emptyComplianceImpl = (extra: (url: string) => Response | null) =>
  async (input: unknown) => {
    const url = String(input);
    if (url.startsWith('/patches/compliance?')) return makeJsonResponse({ data: { totalDevices: 0, compliantDevices: 0 } });
    return extra(url) ?? makeJsonResponse({}, false, 404);
  };

describe('PatchComplianceDeviceList report export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgState.currentOrgId = 'org-1';
    signIn(['devices:read', 'reports:read', 'reports:export']);
  });

  it.each([['one organization', 'org-1'], ['all organizations', null]])('is off without reports:export and says so (%s)', async (_name, orgId) => {
    signIn(['devices:read', 'reports:read', 'reports:write']);
    orgState.currentOrgId = orgId;
    fetchMock.mockImplementation(emptyComplianceImpl(() => null));
    render(<PatchComplianceDeviceList ringId={null} />);
    const exportBtn = await screen.findByRole('button', { name: /Export/i });
    expect(exportBtn).toHaveAttribute('aria-disabled', 'true');
    expect(exportBtn).toHaveAccessibleDescription(en.patchComplianceView.export.noPermission);
    expect(screen.getByText(en.patchComplianceView.export.noPermission)).toBeVisible();
    fireEvent.click(exportBtn);
    await act(async () => {});
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/patches/compliance/report'))).toBe(false);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('is off without reports:read, which the state of the report asks for', async () => {
    signIn(['devices:read', 'reports:export']);
    fetchMock.mockImplementation(emptyComplianceImpl(() => null));
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByRole('button', { name: /Export/i })).toHaveAttribute('aria-disabled', 'true');
  });

  it('claims no missing permission while the permissions are not known', async () => {
    signIn(undefined);
    fetchMock.mockImplementation(emptyComplianceImpl(() => null));
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByRole('button', { name: /Export/i })).not.toHaveAttribute('aria-disabled');
  });

  it('disables Export in All-orgs mode (no org, no ring) with a select-an-org hint', async () => {
    orgState.currentOrgId = null;
    fetchMock.mockImplementation(emptyComplianceImpl(() => null));

    render(<PatchComplianceDeviceList ringId={null} />);

    const exportBtn = await screen.findByRole('button', { name: /Export/i });
    expect(exportBtn).toBeDisabled();
    expect(exportBtn).toHaveAttribute('title', expect.stringMatching(/select an organization/i));
  });

  it('exports (orgId auto-injected) and surfaces a queued banner when an org is selected', async () => {
    orgState.currentOrgId = 'org-1';
    fetchMock.mockImplementation(
      emptyComplianceImpl((url) =>
        url.startsWith('/patches/compliance/report?')
          ? makeJsonResponse({ reportId: 'rep-1' })
          : null
      )
    );

    render(<PatchComplianceDeviceList ringId={null} />);

    fireEvent.click(await screen.findByRole('button', { name: /Export/i }));

    await waitFor(() => {
      const exportCall = fetchMock.mock.calls.find((c) =>
        String(c[0]).startsWith('/patches/compliance/report?')
      );
      expect(exportCall).toBeTruthy();
    });
    expect(await screen.findByText(/Compliance report rep-1 queued/i)).toBeTruthy();
  });

  it('stops polling and shows the expired state when the report file has expired', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      orgState.currentOrgId = 'org-1';
      fetchMock.mockImplementation(
        emptyComplianceImpl((url) => {
          if (url.startsWith('/patches/compliance/report?')) return makeJsonResponse({ reportId: 'rep-1' });
          if (url === '/patches/compliance/report/rep-1') {
            return makeJsonResponse({ data: { id: 'rep-1', status: 'expired', downloadUrl: null } });
          }
          return null;
        })
      );

      render(<PatchComplianceDeviceList ringId={null} />);
      fireEvent.click(await screen.findByRole('button', { name: /Export/i }));
      await screen.findByText(/Compliance report rep-1 queued/i);

      await vi.advanceTimersByTimeAsync(3100);

      expect(await screen.findByText(/Compliance report rep-1 has expired/i)).toBeTruthy();
      const statusCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]) === '/patches/compliance/report/rep-1').length;
      const callsAfterExpiry = statusCalls();
      await vi.advanceTimersByTimeAsync(6100);
      expect(statusCalls()).toBe(callsAfterExpiry);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that the check failed when it gets no answer, not the words of the browser', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      orgState.currentOrgId = 'org-1';
      fetchMock.mockImplementation(
        emptyComplianceImpl((url) => {
          if (url.startsWith('/patches/compliance/report?')) return makeJsonResponse({ reportId: 'rep-1' });
          if (url === '/patches/compliance/report/rep-1') throw new TypeError('Failed to fetch');
          return null;
        }),
      );
      render(<PatchComplianceDeviceList ringId={null} />);
      fireEvent.click(await screen.findByRole('button', { name: /Export/i }));
      await screen.findByText(/Compliance report rep-1 queued/i);
      await vi.advanceTimersByTimeAsync(3100);
      expect(await screen.findByText(en.patchComplianceView.export.checkFailed)).toBeInTheDocument();
      expect(screen.queryByText('Failed to fetch')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces an error toast when the export request fails (HTTP 500)', async () => {
    orgState.currentOrgId = 'org-1';
    fetchMock.mockImplementation(
      emptyComplianceImpl((url) =>
        url.startsWith('/patches/compliance/report?')
          ? makeJsonResponse({ error: 'report engine down' }, false, 500)
          : null
      )
    );

    render(<PatchComplianceDeviceList ringId={null} />);

    fireEvent.click(await screen.findByRole('button', { name: /Export/i }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'report engine down' })
      );
    });
  });

  describe('completed report download (#8306)', () => {
    const originalLocation = window.location;
    let assign: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      assign = vi.fn();
      Object.defineProperty(window, 'location', {
        value: { ...originalLocation, assign, href: originalLocation.href },
        writable: true,
        configurable: true,
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(window, 'location', {
        value: originalLocation,
        writable: true,
        configurable: true,
      });
    });

    const csvBlob = new Blob(['device,status\n'], { type: 'text/csv' });
    const makeBlobResponse = (ok = true, status = ok ? 200 : 500): Response =>
      ({
        ok,
        status,
        statusText: ok ? 'OK' : 'ERROR',
        blob: vi.fn().mockResolvedValue(csvBlob),
        json: vi.fn().mockResolvedValue({ error: 'download failed' }),
      }) as unknown as Response;

    const exportImpl = (download: () => Response) =>
      emptyComplianceImpl((url) => {
        if (url.startsWith('/patches/compliance/report?')) return makeJsonResponse({ reportId: 'rep-1' });
        if (url === '/patches/compliance/report/rep-1') {
          return makeJsonResponse({ data: { id: 'rep-1', status: 'completed' } });
        }
        if (url === '/patches/compliance/report/rep-1/download') return download();
        return null;
      });

    it('fetches the download with the session (fetchWithAuth) and saves the CSV without navigating', async () => {
      orgState.currentOrgId = 'org-1';
      fetchMock.mockImplementation(exportImpl(() => makeBlobResponse()));

      render(<PatchComplianceDeviceList ringId={null} />);
      fireEvent.click(await screen.findByRole('button', { name: /Export/i }));
      expect(await screen.findByText(/Compliance report rep-1 queued/i)).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });

      await waitFor(() => {
        expect(downloadBlobMock).toHaveBeenCalledWith(csvBlob, 'patch-compliance-rep-1.csv');
      });
      expect(fetchMock).toHaveBeenCalledWith('/patches/compliance/report/rep-1/download');
      expect(assign).not.toHaveBeenCalled();
    });

    it('surfaces an error and saves nothing when the download request fails', async () => {
      orgState.currentOrgId = 'org-1';
      fetchMock.mockImplementation(exportImpl(() => makeBlobResponse(false, 500)));

      render(<PatchComplianceDeviceList ringId={null} />);
      fireEvent.click(await screen.findByRole('button', { name: /Export/i }));
      expect(await screen.findByText(/Compliance report rep-1 queued/i)).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });

      expect(await screen.findByText(/Failed to download compliance report rep-1/i)).toBeTruthy();
      expect(downloadBlobMock).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    it('a superseded export whose download fails does not stop the newer export poll', async () => {
      orgState.currentOrgId = 'org-1';
      let queued = 0;
      let failStaleDownload: (r: Response) => void = () => {};
      const staleDownload = new Promise<Response>((resolve) => { failStaleDownload = resolve; });
      fetchMock.mockImplementation(async (input: unknown) => {
        const url = String(input);
        if (url.startsWith('/patches/compliance/report?')) {
          queued += 1;
          return makeJsonResponse({ reportId: queued === 1 ? 'rep-1' : 'rep-2' });
        }
        if (url === '/patches/compliance/report/rep-1') {
          return makeJsonResponse({ data: { id: 'rep-1', status: 'completed' } });
        }
        if (url === '/patches/compliance/report/rep-1/download') return staleDownload;
        if (url === '/patches/compliance/report/rep-2') {
          return makeJsonResponse({ data: { id: 'rep-2', status: 'pending' } });
        }
        return emptyComplianceImpl(() => null)(input);
      });

      render(<PatchComplianceDeviceList ringId={null} />);
      const exportBtn = await screen.findByRole('button', { name: /Export/i });
      fireEvent.click(exportBtn);
      expect(await screen.findByText(/Compliance report rep-1 queued/i)).toBeTruthy();

      // rep-1 completes; its download is now in flight (held open).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/patches/compliance/report/rep-1/download');
      });

      // The user exports again while rep-1's download is still pending.
      fireEvent.click(exportBtn);
      expect(await screen.findByText(/Compliance report rep-2 queued/i)).toBeTruthy();

      // The stale rep-1 download now fails.
      await act(async () => {
        failStaleDownload(makeBlobResponse(false, 500));
        await Promise.resolve();
      });

      const rep2Polls = () =>
        fetchMock.mock.calls.filter((c) => String(c[0]) === '/patches/compliance/report/rep-2').length;
      const before = rep2Polls();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(rep2Polls()).toBeGreaterThan(before);
      expect(screen.queryByText(/Failed to download compliance report rep-1/i)).toBeNull();
      expect(screen.getByText(/Compliance report rep-2 queued/i)).toBeTruthy();
    });
  });
});
