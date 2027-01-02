import { i18n, loadLocale } from '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DevicePatchStatusTab from './DevicePatchStatusTab';
import { fetchWithAuth } from '../../stores/auth';

const auth = vi.hoisted(() => ({ permissions: undefined as { resource: string; action: string }[] | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: auth.permissions } }),
  registerOrgIdProvider: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const deviceId = '11111111-1111-1111-1111-111111111111';

describe('DevicePatchStatusTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('without the permission to run commands there is no install and no scan', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
      data: {
        compliancePercent: 0,
        pending: [{ id: 'p-1', title: 'Update one', source: 'microsoft', category: 'security', status: 'pending', approvalStatus: 'approved' }],
        installed: [],
      },
    }));
    auth.permissions = [{ resource: 'devices', action: 'read' }];
    const viewer = render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Update one');
    expect(screen.queryByRole('button', { name: /install/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /scan/i })).toBeNull();
    viewer.unmount();

    auth.permissions = [{ resource: 'devices', action: 'execute' }];
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Update one');
    expect(screen.getAllByRole('button', { name: /install/i }).length).toBeGreaterThan(1);
    expect(screen.getAllByRole('button', { name: /scan/i })).toHaveLength(2);
    auth.permissions = undefined;
  });

  it('renders Windows-specific patch sections for Windows devices', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 80,
          pending: [
            {
              id: 'p-1',
              title: '2026-01 Cumulative Update for Windows 11 (KB5050001)',
              source: 'microsoft',
              category: 'security',
              status: 'pending',
              severity: 'important',
              releaseDate: '2026-02-01',
              requiresReboot: true
            },
            {
              id: 'p-2',
              title: 'Google Chrome',
              source: 'third_party',
              category: 'application',
              status: 'pending',
              severity: 'low',
              releaseDate: '2026-01-30'
            }
          ],
          installed: [
            {
              id: 'i-1',
              title: 'Security Intelligence Update for Microsoft Defender',
              source: 'microsoft',
              category: 'definitions',
              status: 'installed',
              installedAt: '2026-02-01T08:30:00.000Z'
            },
            {
              id: 'i-2',
              title: 'Zoom',
              source: 'third_party',
              category: 'application',
              status: 'installed',
              installedAt: '2026-02-02T11:00:00.000Z'
            }
          ]
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByText('Pending Windows Updates');
    expect(screen.queryByText('Installed Windows Updates')).not.toBeNull();
    expect(screen.queryByText('Pending Third-Party Updates')).not.toBeNull();
    expect(screen.queryByText('Important')).not.toBeNull();
    expect(screen.queryByText('KB5050001')).not.toBeNull();
    expect(screen.queryByText('Reboot required')).not.toBeNull();
    expect(screen.queryAllByText(/Released/i).length).toBeGreaterThan(0);
    expect(screen.queryByText('Pending Apple Updates')).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${deviceId}/patches`);
  });

  it('keeps Apple-specific patch sections for macOS devices', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 100,
          pending: [
            {
              id: 'm-1',
              title: 'macOS Sonoma 14.7.1',
              source: 'apple',
              category: 'system',
              status: 'pending'
            }
          ],
          installed: [
            {
              id: 'm-2',
              title: 'XProtectPlistConfigData',
              source: 'apple',
              category: 'security',
              status: 'installed',
              installedAt: '2026-02-01T06:00:00.000Z'
            }
          ]
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="macos" />);

    await screen.findByText('Pending Apple Updates');
    expect(screen.queryByText('Installed Apple Updates')).not.toBeNull();
    expect(screen.queryByText('Pending Windows Updates')).toBeNull();
  });

  it('queues OS scan with source for a Windows device', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(
        makeJsonResponse({
          data: {
            compliancePercent: 70,
            pending: [],
            installed: []
          }
        })
      )
      // PatchInstallHistory child may also fetch; provide default responses
      .mockResolvedValue(
        makeJsonResponse({
          queuedCommandIds: ['cmd-1'],
          jobId: 'scan-123'
        })
      );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    const button = await screen.findByRole('button', { name: 'Run OS patch scan' });
    fireEvent.click(button);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/patches/scan',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            deviceIds: [deviceId],
            source: 'microsoft'
          })
        })
      );
    });

    await screen.findByText(/Run Windows patch scan queued/i);
  });

  it('queues install for pending third-party patches', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'f0cfbd5f-6f8d-4682-9f52-bc37f8d6edbf',
            title: 'Google Chrome',
            externalId: 'third_party:Google Chrome:122.0.6261.57',
            description: 'installed: 121.0.6167.184',
            source: 'third_party',
            category: 'application',
            status: 'pending'
          }
        ],
        installed: []
      }
    };

    // Route responses by URL to avoid PatchInstallHistory and polling
    // consuming mock slots meant for the install action
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) {
        return makeJsonResponse({ success: true, commandId: 'cmd-install-1', patchCount: 1 });
      }
      // Patch data endpoint and any other fetches
      return makeJsonResponse(patchData);
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="macos" />);

    await screen.findByText('Installed 121.0.6167.184 → 122.0.6261.57');
    await screen.findByText('Homebrew');

    const installButton = await screen.findByRole('button', { name: /Install 3rd-party patches \(1\)/i });
    fireEvent.click(installButton);

    // Destructive batch install now requires confirmation before firing.
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/patches/install`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            patchIds: ['f0cfbd5f-6f8d-4682-9f52-bc37f8d6edbf']
          })
        })
      );
    });

    // After install succeeds, startInstallPolling immediately replaces the
    // success notice with a polling info message.
    await screen.findByText(/Installing patches/i);
  });

  it('disables install controls when there are no pending patches', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 100,
          pending: [],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="linux" />);

    const installOsButton = await screen.findByRole('button', { name: /Install pending OS patches \(0\)/i });
    const installThirdPartyButton = await screen.findByRole('button', { name: /Install 3rd-party patches \(0\)/i });

    expect((installOsButton as HTMLButtonElement).disabled).toBe(true);
    expect((installThirdPartyButton as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows Linux pending updates and recent install history without showing installed package inventory', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.includes('/patches/history?') && url.includes('type=install')) {
        return makeJsonResponse({
          history: [
            {
              type: 'install_patches',
              status: 'completed',
              completedAt: '2026-06-21T22:47:00.000Z',
              result: {
                results: [
                  {
                    id: 'installed-1',
                    title: 'bash',
                    source: 'linux',
                    externalId: 'apt:bash@5.1-6ubuntu1.1',
                    packageId: 'apt:bash',
                    installId: 'apt:bash',
                    status: 'installed',
                  },
                ],
              },
            },
            {
              type: 'software_update',
              status: 'completed',
              completedAt: '2026-06-20T18:30:00.000Z',
              result: {
                results: [
                  {
                    id: 'installed-2',
                    title: 'netbird',
                    source: 'linux',
                    externalId: 'netbird',
                    installId: 'netbird',
                    status: 'installed',
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.includes('/patches/history')) {
        return makeJsonResponse({ history: [], total: 0 });
      }
      return makeJsonResponse({
        data: {
          compliancePercent: 100,
          pending: [
            {
              id: 'pending-1',
              title: 'openssl',
              source: 'linux',
              externalId: 'apt:openssl@3.0.2-0ubuntu1.20',
              packageId: 'apt:openssl',
              category: 'system',
              status: 'pending',
            },
          ],
          installed: [
            {
              id: 'pkg-1',
              title: 'zlib1g',
              source: 'linux',
              externalId: 'apt:zlib1g',
              packageId: 'apt:zlib1g',
              category: 'system',
              status: 'installed',
            },
          ],
        },
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="linux" />);

    await screen.findByText('Pending Linux Updates');
    await screen.findByText('openssl');
    await screen.findByText('Recently Installed Linux Updates');
    await screen.findByText('bash');
    await screen.findByText('netbird');
    expect(screen.queryByText('Installed Linux Updates')).toBeNull();
    expect(screen.queryByText('zlib1g')).toBeNull();
    expect(screen.queryByText('0% compliant')).not.toBeNull();
    const historyUrl = fetchWithAuthMock.mock.calls
      .map(([url]) => String(url))
      .find((url) => url.includes('/patches/history?') && url.includes('type=install'));
    expect(historyUrl).toBeTruthy();
    const historyParams = new URL(`https://test.local${historyUrl}`).searchParams;
    expect(historyParams.get('limit')).toBe('100');
    expect(historyParams.get('completedAfter')).toBeTruthy();
  });

  it('refreshes recent Linux install history when patch data is refreshed', async () => {
    let recentHistoryCalls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.includes('/patches/history?') && url.includes('type=install')) {
        recentHistoryCalls += 1;
        return makeJsonResponse({
          history: recentHistoryCalls >= 2
            ? [
                {
                  type: 'software_update',
                  status: 'completed',
                  completedAt: '2026-06-22T02:46:00.000Z',
                  result: {
                    results: [
                      {
                        id: 'netbird',
                        title: 'netbird',
                        name: 'netbird',
                        source: 'linux',
                        externalId: 'netbird',
                        installId: 'netbird',
                        status: 'installed',
                      },
                    ],
                  },
                },
              ]
            : [],
        });
      }
      if (url.includes('/patches/history')) {
        return makeJsonResponse({ history: [], total: 0 });
      }
      return makeJsonResponse({
        data: {
          compliancePercent: 100,
          pending: [],
          installed: [],
        },
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="linux" />);

    await screen.findByText('No recent Linux update installs.');
    fireEvent.click(await screen.findByRole('button', { name: /Refresh patch data/i }));

    await screen.findByText('netbird');
    expect(recentHistoryCalls).toBeGreaterThanOrEqual(2);
  });

  it('excludes missing records from pending install counts', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 100,
          lastPatchScanAt: '2026-06-22T06:15:00.000Z',
          lastPatchScanStatus: 'completed',
          pending: [],
          missing: [
            {
              id: '34d7275b-055d-4ca2-8f42-04c61f8513d1',
              title: 'Old package record',
              source: 'third_party',
              category: 'application',
              status: 'missing'
            }
          ],
          installed: [],
          patches: [
            {
              id: '34d7275b-055d-4ca2-8f42-04c61f8513d1',
              title: 'Old package record',
              source: 'third_party',
              category: 'application',
              status: 'missing'
            }
          ]
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="macos" />);

    const installOsButton = await screen.findByRole('button', { name: /Install pending OS patches \(0\)/i });
    const installThirdPartyButton = await screen.findByRole('button', { name: /Install 3rd-party patches \(0\)/i });

    expect((installOsButton as HTMLButtonElement).disabled).toBe(true);
    expect((installThirdPartyButton as HTMLButtonElement).disabled).toBe(true);
    await screen.findByText((_content, node) =>
      node?.textContent?.startsWith('Last scan:') === true &&
      node.textContent.includes('Completed')
    );
    expect(screen.queryByText(/updates? from earlier scans/i)).not.toBeInTheDocument();
  });

  it.each([
    ['completed', 'Abgeschlossen'],
    ['failed', 'Fehlgeschlagen'],
    ['timeout', 'Keine Antwort rechtzeitig'],
    ['odd', 'Unbekannt (odd)'],
  ])('says the result "%s" of the last scan in the words of the history below', async (status, word) => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
        data: { compliancePercent: 100, lastPatchScanAt: '2026-06-22T06:15:00.000Z', lastPatchScanStatus: status, pending: [], missing: [], installed: [], patches: [] },
      }));
      render(<DevicePatchStatusTab deviceId={deviceId} osType="macos" />);
      expect(await screen.findByText(`(${word})`)).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('sends only approved pending OS patch ids to the install endpoint', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'approved-1',
            title: '2026-01 Cumulative Update (KB5050001)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved'
          },
          {
            id: 'pending-1',
            title: '2026-01 Feature Update (KB5050099)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'pending'
          },
          {
            id: 'pending-third-party-1',
            title: 'Google Chrome',
            source: 'third_party',
            category: 'application',
            status: 'pending',
            approvalStatus: 'pending'
          }
        ],
        installed: []
      }
    };

    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) {
        return makeJsonResponse({ success: true, commandId: 'cmd-install-1', patchCount: 1 });
      }
      return makeJsonResponse(patchData);
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    // Button count reflects only the approved patch, and surfaces the pending one.
    const installButton = await screen.findByRole('button', { name: /Install pending OS patches \(1\)/i });
    expect(installButton.textContent).toMatch(/1 pending approval/i);
    expect(screen.getByText('Approved')).toBeTruthy();
    expect(screen.getAllByText('Pending Approval')).toHaveLength(2);

    const approvedRowInstall = screen.getByLabelText('Install 2026-01 Cumulative Update (KB5050001)');
    expect((approvedRowInstall as HTMLButtonElement).disabled).toBe(false);
    const unapprovedOsTitle = 'This org has not approved 2026-01 Feature Update (KB5050099). Approve the patch before installing.';
    expect(screen.getByTitle(unapprovedOsTitle)).toBeTruthy();
    const unapprovedOsRowInstall = screen.getByLabelText(unapprovedOsTitle);
    expect((unapprovedOsRowInstall as HTMLButtonElement).disabled).toBe(true);
    const unapprovedThirdPartyTitle = 'This org has not approved Google Chrome. Approve the patch before installing.';
    expect(screen.getByTitle(unapprovedThirdPartyTitle)).toBeTruthy();
    const unapprovedThirdPartyInstall = screen.getByLabelText(unapprovedThirdPartyTitle);
    expect((unapprovedThirdPartyInstall as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(installButton);
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/patches/install`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ patchIds: ['approved-1'] })
        })
      );
    });
  });

  it('excludes user-scope pending patches from the bulk install request body', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'machine-scope-1',
            title: '2026-01 Cumulative Update (KB5050001)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'machine'
          },
          {
            id: 'user-scope-1',
            title: 'Google Chrome',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'user'
          },
          {
            id: 'scopeless-1',
            title: '2026-01 Feature Update (KB5050099)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved'
          }
        ],
        installed: []
      }
    };

    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) {
        return makeJsonResponse({ success: true, commandId: 'cmd-install-1', patchCount: 2 });
      }
      return makeJsonResponse(patchData);
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    // The bulk-install count reflects only the two installable (approved,
    // non-user-scope) patches.
    const installButton = await screen.findByRole('button', { name: /Install pending OS patches \(2\)/i });
    fireEvent.click(installButton);
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/patches/install`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ patchIds: ['machine-scope-1', 'scopeless-1'] })
        })
      );
    });

    const calledBody = fetchWithAuthMock.mock.calls.find(([url]) =>
      typeof url === 'string' && url.includes('/patches/install')
    )?.[1]?.body as string;
    expect(calledBody).toBeTruthy();
    expect(JSON.parse(calledBody).patchIds).not.toContain('user-scope-1');
  });

  it('disables the per-row install button for a user-scope patch but not a machine-scope patch', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'machine-scope-1',
            title: '2026-01 Cumulative Update (KB5050001)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'machine'
          },
          {
            id: 'user-scope-1',
            title: 'Zoom',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'user'
          }
        ],
        installed: []
      }
    };

    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse(patchData));

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByText('2026-01 Cumulative Update (KB5050001)');

    const machineScopeButton = screen.getByLabelText('Install 2026-01 Cumulative Update (KB5050001)');
    expect((machineScopeButton as HTMLButtonElement).disabled).toBe(false);

    const userScopeTitle = "Zoom is installed in the logged-in user's profile. Per-user apps cannot be patched from the system context yet.";
    const userScopeButton = screen.getByLabelText(userScopeTitle);
    expect((userScopeButton as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the Per-user badge only for the user-scope pending row', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'machine-scope-1',
            title: '2026-01 Cumulative Update (KB5050001)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'machine'
          },
          {
            id: 'user-scope-1',
            title: 'Slack',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved',
            scope: 'user'
          }
        ],
        installed: []
      }
    };

    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse(patchData));

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByText('Slack');
    expect(screen.getAllByText('Per-user')).toHaveLength(1);

    const machineScopeRow = screen.getByText('2026-01 Cumulative Update (KB5050001)').closest('tr');
    expect(machineScopeRow).not.toBeNull();
    expect(machineScopeRow && Array.from(machineScopeRow.querySelectorAll('span')).some(el => el.textContent === 'Per-user')).toBe(false);
  });

  it('shows the per-user-apps-not-scanned note only when lastPatchScanUserScopeScanned is explicitly false', async () => {
    const buildPatchData = (lastPatchScanUserScopeScanned?: boolean) => ({
      data: {
        compliancePercent: 100,
        ...(lastPatchScanUserScopeScanned === undefined ? {} : { lastPatchScanUserScopeScanned }),
        pending: [],
        installed: []
      }
    });

    const noteText = /Per-user apps were not scanned/i;

    // Case 1: explicitly false -- note renders.
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(buildPatchData(false)));
    const { unmount: unmountFalse } = render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Pending Windows Updates');
    expect(screen.queryByText(noteText)).not.toBeNull();
    unmountFalse();

    // Case 2: explicitly true -- note does not render.
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(buildPatchData(true)));
    const { unmount: unmountTrue } = render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Pending Windows Updates');
    expect(screen.queryByText(noteText)).toBeNull();
    unmountTrue();

    // Case 3: field absent -- note does not render (absent must not be treated as false).
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse(buildPatchData(undefined)));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Pending Windows Updates');
    expect(screen.queryByText(noteText)).toBeNull();
  });

  // #12835: a failed SYSTEM machine-scope winget pass used to render as
  // "No pending third-party updates." plus the per-user note naming the wrong
  // cause (no interactive session). The failure reason must replace both.
  it('shows the third-party scan failure instead of the empty state and the per-user note', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
      data: {
        compliancePercent: 100,
        lastPatchScanUserScopeScanned: false,
        lastPatchScanUserScopeSkipReason: 'machine-scope pass failed; user-context pass not attempted',
        lastPatchScanThirdPartyFailure: 'winget exited 0xC0000135 (DLL not found; the Visual C++ runtime is missing)',
        pending: [],
        installed: []
      }
    }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Pending Windows Updates');

    const notice = screen.getByTestId('device-patch-third-party-scan-failed');
    expect(notice.textContent).toBe(
      'Third-party scan failed: winget exited 0xC0000135 (DLL not found; the Visual C++ runtime is missing)'
    );
    expect(screen.queryByText('No pending third-party updates.')).toBeNull();
    expect(screen.queryByText(/Per-user apps were not scanned/i)).toBeNull();
  });

  it('keeps previously reported third-party rows visible under the scan failure warning', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
      data: {
        compliancePercent: 50,
        lastPatchScanThirdPartyFailure: 'winget exited 0xC0000135 (DLL not found; the Visual C++ runtime is missing)',
        pending: [
          { id: 'tp-1', title: 'Mozilla Firefox', source: 'third_party', category: 'application', status: 'pending' }
        ],
        installed: []
      }
    }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('Mozilla Firefox');
    expect(screen.getByTestId('device-patch-third-party-scan-failed').textContent).toContain('Third-party scan failed:');
  });

  it('renders no scan failure warning when the field is absent', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: { compliancePercent: 100, pending: [], installed: [] } }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    await screen.findByText('No pending third-party updates.');
    expect(screen.queryByTestId('device-patch-third-party-scan-failed')).toBeNull();
  });

  it('surfaces unapproved patch count when install returns 409', async () => {
    const patchData = {
      data: {
        compliancePercent: 10,
        pending: [
          {
            id: 'approved-1',
            title: '2026-01 Cumulative Update (KB5050001)',
            source: 'microsoft',
            category: 'security',
            status: 'pending',
            approvalStatus: 'approved'
          }
        ],
        installed: []
      }
    };

    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) {
        return makeJsonResponse(
          {
            error: 'Only approved patches can be installed',
            unapprovedPatchIds: ['approved-1']
          },
          false,
          409
        );
      }
      return makeJsonResponse(patchData);
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    const installButton = await screen.findByRole('button', { name: /Install pending OS patches \(1\)/i });
    fireEvent.click(installButton);
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    await screen.findByText(/pending approval/i);
  });

  it('links to the fleet Patches page and the device\'s assigned patch policy (#4671)', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/configuration-policies/effective/')) {
        return makeJsonResponse({
          deviceId,
          features: {
            patch: {
              featureType: 'patch',
              featurePolicyId: 'feature-policy-1',
              inlineSettings: null,
              sourceLevel: 'organization',
              sourceTargetId: 'org-1',
              sourcePolicyId: 'policy-abc',
              sourcePolicyName: 'Standard Patch Ring',
              sourcePriority: 1
            }
          },
          inheritanceChain: []
        });
      }
      return makeJsonResponse({
        data: {
          compliancePercent: 90,
          pending: [],
          installed: []
        }
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    const manageLink = await screen.findByRole('link', { name: /manage patches/i });
    expect(manageLink.getAttribute('href')).toBe('/patches');

    const policyLink = await screen.findByRole('link', { name: 'Standard Patch Ring' });
    expect(policyLink.getAttribute('href')).toBe('/configuration-policies/policy-abc');

    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/configuration-policies/effective/${deviceId}`);
  });

  it('falls back to the policy id as the link label when sourcePolicyName is missing (#4671)', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/configuration-policies/effective/')) {
        return makeJsonResponse({
          deviceId,
          features: {
            patch: {
              featureType: 'patch',
              featurePolicyId: 'feature-policy-1',
              inlineSettings: null,
              sourceLevel: 'organization',
              sourceTargetId: 'org-1',
              sourcePolicyId: 'policy-xyz'
              // sourcePolicyName intentionally omitted
            }
          },
          inheritanceChain: []
        });
      }
      return makeJsonResponse({
        data: { compliancePercent: 90, pending: [], installed: [] }
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    const policyLink = await screen.findByRole('link', { name: 'policy-xyz' });
    expect(policyLink.getAttribute('href')).toBe('/configuration-policies/policy-xyz');
  });

  it('degrades to no policy link (without crashing) when the effective-config fetch fails (#4671)', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/configuration-policies/effective/')) {
        throw new Error('network error');
      }
      return makeJsonResponse({
        data: { compliancePercent: 90, pending: [], installed: [] }
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    // The rest of the tab still renders normally.
    await screen.findByRole('link', { name: /manage patches/i });
    expect(screen.queryByText(/managed by policy/i)).toBeNull();
  });

  it('clears a previously-resolved policy link when the effective-config fetch returns a non-OK response (#4671)', async () => {
    let effectiveCallCount = 0;
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/configuration-policies/effective/')) {
        effectiveCallCount += 1;
        if (effectiveCallCount === 1) {
          return makeJsonResponse({
            deviceId,
            features: {
              patch: {
                featureType: 'patch',
                featurePolicyId: 'feature-policy-1',
                inlineSettings: null,
                sourceLevel: 'organization',
                sourceTargetId: 'org-1',
                sourcePolicyId: 'policy-abc',
                sourcePolicyName: 'Standard Patch Ring'
              }
            },
            inheritanceChain: []
          });
        }
        return makeJsonResponse({ error: 'server error' }, false, 500);
      }
      return makeJsonResponse({
        data: { compliancePercent: 90, pending: [], installed: [] }
      });
    });

    const { rerender } = render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByRole('link', { name: 'Standard Patch Ring' });

    // Re-render with a different device id to trigger a re-fetch that now 500s.
    rerender(<DevicePatchStatusTab deviceId="22222222-2222-2222-2222-222222222222" osType="windows" />);

    await waitFor(() => {
      expect(screen.queryByText(/managed by policy/i)).toBeNull();
    });
  });

  it('does not show a policy link when no patch policy is assigned to the device (#4671)', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/configuration-policies/effective/')) {
        return makeJsonResponse({
          deviceId,
          features: {},
          inheritanceChain: []
        });
      }
      return makeJsonResponse({
        data: {
          compliancePercent: 90,
          pending: [],
          installed: []
        }
      });
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByRole('link', { name: /manage patches/i });
    expect(screen.queryByText(/managed by policy/i)).toBeNull();
  });

  it('renders "Installed (date unknown)" when an installed patch has null installedAt (#3589)', async () => {
    const patchData = {
      data: {
        compliancePercent: 100,
        pending: [],
        installed: [
          {
            id: 'inst-null-date',
            title: 'Cumulative Update for Windows 11 (KB5101650)',
            source: 'microsoft',
            category: 'security',
            status: 'installed',
            installedAt: null,
            approvalStatus: 'approved'
          }
        ]
      }
    };

    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse(patchData));

    render(<DevicePatchStatusTab deviceId="dev-123" osType="windows" />);

    expect(await screen.findByText('Cumulative Update for Windows 11 (KB5101650)')).toBeInTheDocument();
    expect(screen.getByText('Installed (date unknown)')).toBeInTheDocument();
  });

  it('shows a failed install attempt and its reason instead of "Pending Approval" (#4223)', async () => {
    const BATTERY = 'preflight check "battery" failed: running on battery power (battery: 76%)';
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 50,
          pending: [
            {
              id: 'failed-native-1',
              title: '2026-08 Cumulative Update for Windows 11 (KB5041585)',
              source: 'microsoft',
              category: 'security',
              status: 'pending',
              approvalStatus: 'pending',
              installFailure: { deviceCount: 1, error: BATTERY, failedAt: '2026-08-29T18:00:00.000Z' }
            },
            {
              id: 'failed-third-party-1',
              title: 'Google Chrome',
              source: 'third_party',
              category: 'application',
              status: 'pending',
              approvalStatus: 'pending',
              installFailure: { deviceCount: 1, error: null, failedAt: '2026-08-29T18:00:00.000Z' }
            },
            {
              id: 'clean-native-1',
              title: '2026-08 .NET Update (KB5041000)',
              source: 'microsoft',
              category: 'security',
              status: 'pending',
              approvalStatus: 'pending',
              installFailure: null
            }
          ],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    const nativeBadge = await screen.findByTestId('device-patch-failed-native-1-install-failed');
    expect(nativeBadge.textContent).toContain('Install failed');
    expect(screen.getByText(BATTERY)).toBeTruthy();
    const thirdPartyBadge = screen.getByTestId('device-patch-failed-third-party-1-install-failed');
    expect(thirdPartyBadge.textContent).toContain('Install failed');
    expect(screen.getByText('No reason reported by the agent')).toBeTruthy();
    // Only the patch with no failed attempt still reads "Pending Approval".
    expect(screen.getAllByText('Pending Approval')).toHaveLength(1);
    expect(screen.queryByTestId('device-patch-clean-native-1-install-failed')).toBeNull();
    // #7214 (paper cut #24): "Patch Controls" must not count a patch whose
    // latest install attempt failed as awaiting approval — it stopped being
    // "pending approval" the moment the row shows "Install failed" above.
    // Two native patches are pending; only clean-native-1 has no failure.
    expect(screen.getByText('(1 pending approval)')).toBeInTheDocument();
    expect(screen.queryByText('(2 pending approval)')).not.toBeInTheDocument();
  });

  // #7680: Windows keeps an update that installed but needs a restart at
  // IsInstalled=0 until the device restarts, so it stays in the pending list.
  // The row must say it is installed and waiting for a reboot, not read as an
  // untouched pending (or pending-approval) patch.
  it('shows "Installed, reboot required" for a pending patch whose latest install needs a restart (#7680)', async () => {
    const installedAt = '2026-10-01T09:30:00.000Z';
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 50,
          pending: [
            {
              id: 'restart-approved', title: '2026-09 .NET Framework Security Update (KB5126052)', source: 'microsoft',
              category: 'security', status: 'pending', approvalStatus: 'approved', installFailure: null,
              awaitingRestart: { installedAt }
            },
            {
              id: 'restart-unapproved', title: '2026-09 Cumulative Update (KB5126000)', source: 'microsoft',
              category: 'security', status: 'pending', approvalStatus: 'pending', installFailure: null,
              awaitingRestart: { installedAt }
            },
            {
              id: 'clean-native-2', title: '2026-09 Servicing Stack Update (KB5126001)', source: 'microsoft',
              category: 'security', status: 'pending', approvalStatus: 'pending', installFailure: null, awaitingRestart: null
            }
          ],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-restart-approved-awaiting-restart');
    expect(badge.textContent).toContain('Installed, reboot required');
    expect(badge.getAttribute('title')).toContain('It stays listed as pending until the device restarts.');
    expect(screen.getByTestId('device-patch-restart-unapproved-awaiting-restart')).toBeInTheDocument();
    expect(screen.queryByTestId('device-patch-clean-native-2-awaiting-restart')).toBeNull();
    // An installed-awaiting-restart patch is not waiting on an approval.
    expect(screen.getAllByText('Pending Approval')).toHaveLength(1);
    expect(screen.getByText('(1 pending approval)')).toBeInTheDocument();
  });
  // #7625: a patch the linked update ring auto-approves used to read
  // "Pending Approval" because the badge only knew about manual approvals.
  it('shows the ring-aware approval state instead of "Pending Approval" for ring-managed patches (#7625)', async () => {
    const pendingPatch = (id: string, title: string, effectiveApproval: unknown) => ({
      id, title, source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'pending', effectiveApproval, installFailure: null
    });
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [
            pendingPatch('auto-1', 'Auto Update (KB1)', { state: 'auto_approved', reason: 'ring_auto_approve', holdUntil: null }),
            pendingPatch('held-1', 'Held Update (KB2)', { state: 'deferred', reason: 'held_by_deferral', holdUntil: '2026-10-07T12:00:00.000Z' }),
            pendingPatch('manual-1', 'Manual Update (KB3)', { state: 'needs_approval', reason: 'awaiting_manual_approval', holdUntil: null }),
            pendingPatch('excl-1', 'Excluded Update (KB4)', { state: 'excluded', reason: 'blocked_by_category', holdUntil: null })
          ],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const auto = await screen.findByTestId('device-patch-auto-1-approval');
    expect(auto.textContent).toBe('Auto-approved');
    expect(auto.getAttribute('title')).toContain('Workstations Ring');
    expect(screen.getByTestId('device-patch-held-1-approval').textContent).toBe(
      `Auto-approves ${new Date('2026-10-07T12:00:00.000Z').toLocaleDateString([], { timeZone: 'UTC' })}`
    );
    expect(screen.getByTestId('device-patch-manual-1-approval').textContent).toBe('Pending Approval');
    expect(screen.getByTestId('device-patch-excl-1-approval').textContent).toBe('Excluded by policy');
    // Only the patch nothing will approve counts as awaiting approval.
    expect(screen.getByText('(1 pending approval)')).toBeInTheDocument();
    expect(screen.getByText(/Workstations Ring/, { selector: '[data-testid="device-patch-approval-ring"]' })).toBeInTheDocument();
    // Install takes what the ring approves now, and nothing else (#15180).
    expect(screen.getByRole('button', { name: /Auto Update \(KB1\)/ })).toBeEnabled();
    const installHeld = screen.getByRole('button', { name: /Held Update \(KB2\)/ });
    expect(installHeld).toBeDisabled();
    expect(installHeld.getAttribute('aria-label')).toContain('next scheduled patch run');
    for (const name of [/Manual Update \(KB3\)/, /Excluded Update \(KB4\)/]) expect(screen.getByRole('button', { name })).toBeDisabled();
  });

  it('a patch somebody deferred says so, not that the ring approves it on that date', async () => {
    const deferred = (id: string, holdUntil: string | null) => ({
      id, title: id, source: 'microsoft', category: 'security', status: 'pending', approvalStatus: 'deferred', installFailure: null,
      effectiveApproval: { state: 'deferred', reason: 'deferred_by_decision', holdUntil },
    });
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: {
      compliancePercent: 0,
      approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
      pending: [deferred('dated', '2099-10-07T12:00:00.000Z'), deferred('undated', null)], installed: [],
    } }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);
    const date = new Date('2099-10-07T12:00:00.000Z').toLocaleDateString([], { timeZone: 'UTC' });
    const dated = await screen.findByTestId('device-patch-dated-approval');
    expect(dated).toHaveTextContent(`Deferred until ${date}`);
    expect(dated.getAttribute('title')).toContain('Somebody deferred this patch');
    expect(screen.getByTestId('device-patch-undated-approval')).toHaveTextContent('Deferred until somebody decides');
    // Nothing here is compliant: no green check beside "0% compliant".
    expect(screen.getByText('0% compliant')).toBeInTheDocument();
    expect(screen.queryByTestId('device-patch-compliant-check')).toBeNull();
  });

  // #11073, spec 4.6: says who owns it, not that a policy blocked it.
  it('shows a patch a vendor lane delivers as managed by Vendor updates', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [{
            id: 'driver-1', title: 'Dell Inc. - Display', source: 'microsoft', category: 'driver', status: 'pending',
            approvalStatus: 'pending', installFailure: null,
            effectiveApproval: { state: 'excluded', reason: 'managed_by_vendor_updates', holdUntil: null }
          }],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-driver-1-approval');
    expect(badge.textContent).toBe('Managed by Vendor updates');
    expect(badge.getAttribute('title')).toContain('scheduled patch runs skip it');
    expect(badge.getAttribute('title')).not.toContain('Workstations Ring');
  });

  it('explains a held-back patch when the policy links an invalid update ring', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: null },
          pending: [{
            id: 'badring-1', title: 'Held Update (KB5)', source: 'microsoft', category: 'security', status: 'pending',
            approvalStatus: 'approved', effectiveApproval: { state: 'excluded', reason: 'ring_reference_invalid', holdUntil: null }, installFailure: null
          }],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-badring-1-approval');
    expect(badge.textContent).toBe('Excluded by policy');
    expect(badge.getAttribute('title')).toContain('links an update ring that no longer exists');
  });

  it('explains an excluded per-user install the evaluator denied as unsupported_user_scope (#10249)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [{
            id: 'user-1', title: 'Zoom', source: 'third_party', category: 'application', status: 'pending', scope: 'user',
            approvalStatus: 'approved', effectiveApproval: { state: 'excluded', reason: 'unsupported_user_scope', holdUntil: null }, installFailure: null
          }],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-user-1-approval');
    expect(badge.textContent).toBe('Excluded by policy');
    expect(badge.getAttribute('title')).toContain('per-user install that Breeze cannot apply yet');
    // Not a category exclusion: the fallback title must not be used.
    expect(badge.getAttribute('title')).not.toContain('category');
  });

  it('explains a third-party update held until its device reports it again (awaiting_device_report)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [{
            id: 'held-1', title: 'Contoso App', source: 'third_party', category: null, status: 'pending',
            approvalStatus: 'pending', effectiveApproval: { state: 'needs_approval', reason: 'awaiting_device_report', holdUntil: null }, installFailure: null
          }],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-held-1-approval');
    expect(badge.textContent).toBe('Pending Approval');
    expect(badge.getAttribute('title')).toContain('Waiting for this device to report this update again');
    // Install on the device needs only a manual approval; scheduled installs
    // stay subject to the ring's category lists and feature-update policy
    // while the category is unknown.
    expect(badge.getAttribute('title')).toContain('After a manual approval, Install on this device installs it now');
    expect(badge.getAttribute('title')).toContain(
      "Scheduled installs leave it out if the device's update ring has category lists, or if feature updates are blocked or pinned (blocked is the default, also for a device with no ring) and it is a Windows update"
    );
    // A held row is taken by the first scheduled run after the device's next
    // scan, not by the scan itself; and the text holds for a device with no ring.
    expect(badge.getAttribute('title')).toContain("The first scheduled run after the device's next scan includes it");
    expect(badge.getAttribute('title')).not.toContain("the ring's");
    expect(badge.getAttribute('title')).not.toContain('still installs it');
  });

  it('a manually approved Windows update waiting for its device explains the wait, not another ring', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [{
            id: 'held-2', title: '2026-10 Cumulative Update (KB5066835)', source: 'microsoft', category: null, status: 'pending',
            approvalStatus: 'approved', effectiveApproval: { state: 'needs_approval', reason: 'awaiting_device_report', holdUntil: null }, installFailure: null
          }],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);

    const badge = await screen.findByTestId('device-patch-held-2-approval');
    expect(badge.textContent).toBe('Pending Approval');
    expect(badge.getAttribute('title')).toContain('Waiting for this device to report this update again');
    expect(badge.getAttribute('title')).toContain('feature updates are blocked or pinned (blocked is the default, also for a device with no ring) and it is a Windows update');
    expect(badge.getAttribute('title')).not.toContain('different update ring');
  });

  it('falls back to the manual approval badge when the ring evaluation is unavailable (#7625)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: false, ring: null },
          pending: [
            { id: 'p-1', title: 'Some Update (KB9)', source: 'microsoft', category: 'security', status: 'pending', approvalStatus: 'pending', effectiveApproval: null, installFailure: null }
          ],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    expect((await screen.findByTestId('device-patch-p-1-approval')).textContent).toBe('Pending Approval');
    expect(screen.getByTestId('device-patch-approval-unavailable')).toBeInTheDocument();
  });
  it('combines the ring-aware state with a failed install attempt (#7625 x #4223)', async () => {
    const failure = { deviceCount: 1, error: 'battery', failedAt: '2026-09-29T18:00:00.000Z' };
    const row = (id: string, effectiveApproval: unknown, extra: Record<string, unknown> = {}) => ({
      id, title: `Patch ${id} (KB${id.length})`, source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'pending', effectiveApproval, installFailure: failure, ...extra
    });
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: {
          compliancePercent: 0,
          approvalEvaluation: { available: true, ring: { id: 'ring-1', name: 'Workstations Ring' } },
          pending: [
            row('needs', { state: 'needs_approval', reason: 'awaiting_manual_approval', holdUntil: null }),
            row('auto', { state: 'auto_approved', reason: 'ring_auto_approve', holdUntil: null }),
            row('nodate', { state: 'deferred', reason: 'held_by_deferral', holdUntil: null }, { installFailure: null }),
            row('otherring', { state: 'needs_approval', reason: 'awaiting_manual_approval', holdUntil: null }, { installFailure: null, approvalStatus: 'approved' })
          ],
          installed: []
        }
      })
    );

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    await screen.findByTestId('device-patch-needs-install-failed');
    // #4223 suppression still holds: a failed attempt hides "Pending Approval"...
    expect(screen.queryByTestId('device-patch-needs-approval')).toBeNull();
    // ...but a real ring verdict stays visible next to the failure.
    expect(screen.getByTestId('device-patch-auto-install-failed')).toBeInTheDocument();
    expect(screen.getByTestId('device-patch-auto-approval').textContent).toBe('Auto-approved');
    // No age anchor: held with no date.
    expect(screen.getByTestId('device-patch-nodate-approval').textContent).toBe('Deferred');
    // A manual approval for another ring passes the Install gate but not the
    // ring-aware evaluator; the badge says why the two disagree.
    expect(screen.getByTestId('device-patch-otherring-approval').getAttribute('title')).toContain('different update ring');
  });
  // #7637 option B: the install poll skips the ring-aware evaluation
  // (approvalView=0) and the tab keeps the last known badges instead of
  // flashing the manual-only fallback mid-install.
  it('polls with approvalView=0 during an install and keeps the last ring-aware badges', async () => {
    const ring = { id: 'ring-1', name: 'Workstations Ring' };
    const approved = {
      id: 'appr-1', title: 'Approved Update (KB10)', source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'approved', effectiveApproval: { state: 'approved', reason: 'manual', holdUntil: null }, installFailure: null
    };
    const auto = {
      id: 'auto-1', title: 'Auto Update (KB11)', source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'pending', effectiveApproval: { state: 'auto_approved', reason: 'ring_auto_approve', holdUntil: null }, installFailure: null
    };
    const fresh = {
      id: 'new-1', title: 'Newly Seen Update (KB12)', source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'pending', effectiveApproval: null, installFailure: null
    };
    const fullLoad = { data: { compliancePercent: 0, approvalEvaluation: { available: true, ring }, pending: [approved, auto], installed: [] } };
    // What the server returns when the evaluation is skipped: no verdicts. A
    // third pending patch keeps the count from dropping, so polling continues,
    // and proves the poll response was applied.
    const pollLoad = {
      data: {
        compliancePercent: 0,
        approvalEvaluation: null,
        pending: [{ ...approved, effectiveApproval: null }, { ...auto, effectiveApproval: null }, fresh],
        installed: []
      }
    };
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) {
        return makeJsonResponse({ success: true, commandId: 'cmd-1', patchCount: 1 });
      }
      if (typeof url === 'string' && url.startsWith(`/devices/${deviceId}/patches`) && !url.includes('/history')) {
        return makeJsonResponse(url.includes('approvalView=0') ? pollLoad : fullLoad);
      }
      return makeJsonResponse({});
    });

    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);

    expect((await screen.findByTestId('device-patch-auto-1-approval')).textContent).toBe('Auto-approved');
    // A normal load does not skip the evaluation.
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${deviceId}/patches`);

    fireEvent.click(screen.getByRole('button', { name: /Install pending Windows patches|Install pending OS patches/i }));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    await screen.findByText(/Installing patches/i);

    // First poll tick (5 s): the request skips the evaluation...
    await screen.findByText('Newly Seen Update (KB12)', {}, { timeout: 8000 });
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${deviceId}/patches?approvalView=0`);
    // ...and the badges and ring line from the last full load stay put.
    expect(screen.getByTestId('device-patch-auto-1-approval').textContent).toBe('Auto-approved');
    expect(screen.getByTestId('device-patch-appr-1-approval').textContent).toBe('Approved');
    expect(screen.getByTestId('device-patch-approval-ring').textContent).toContain('Workstations Ring');
  }, 15000);

  // #10250: a failed (or reboot-pending) single-patch install never shrinks the
  // pending list, so the old count-only poll spun "Installing..." for 30 min.
  describe('install polling stops on the install outcome (#10250)', () => {
    const patch = {
      id: 'kb-1', title: 'Cumulative Update (KB5050001)', source: 'microsoft', category: 'security', status: 'pending',
      approvalStatus: 'approved', effectiveApproval: { state: 'approved', reason: 'manual', holdUntil: null }, installFailure: null
    };
    const load = (p: Record<string, unknown>) => ({ data: { compliancePercent: 0, pending: [p], installed: [] } });

    afterEach(() => {
      vi.useRealTimers();
    });

    function mockInstall(opts: { poll: () => unknown; commandStatus: () => string }) {
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url.includes('/patches/install')) {
          return makeJsonResponse({ success: true, commandId: 'cmd-1', commandStatus: 'sent', patchCount: 1 });
        }
        if (url === `/devices/${deviceId}/commands/cmd-1`) {
          return makeJsonResponse({ data: { id: 'cmd-1', status: opts.commandStatus() } });
        }
        if (url.startsWith(`/devices/${deviceId}/patches`) && !url.includes('/history')) {
          return makeJsonResponse(opts.poll());
        }
        return makeJsonResponse({});
      });
    }

    async function clickRowInstall() {
      const button = await screen.findByRole('button', { name: 'Install Cumulative Update (KB5050001)' });
      fireEvent.click(button);
      fireEvent.click(await screen.findByTestId('confirm-install-patches'));
      await screen.findByText(/Installing patches/i);
      return button;
    }

    it('stops polling and shows the failure once the targeted patch reports a new install failure', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let failed = false;
      mockInstall({
        poll: () => load(failed
          ? { ...patch, installFailure: { deviceCount: 1, error: 'installer exited 1603', failedAt: '2026-10-28T10:00:00.000Z' } }
          : patch),
        commandStatus: () => (failed ? 'failed' : 'sent'),
      });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();
      expect(screen.getByText('Polling...')).toBeInTheDocument();

      failed = true;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/0 installed, 1 failed, 0 awaiting a restart/)).toBeInTheDocument();
      expect(screen.getByTestId('device-patch-kb-1-install-failed')).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Install Cumulative Update (KB5050001)' })).not.toBeDisabled();
    }, 15000);

    it('stops polling when a Windows install succeeds but waits for a restart', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let done = false;
      mockInstall({
        poll: () => load(done ? { ...patch, awaitingRestart: { installedAt: '2026-10-28T10:00:00.000Z' } } : patch),
        commandStatus: () => (done ? 'completed' : 'sent'),
      });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();

      done = true;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/0 installed, 0 failed, 1 awaiting a restart/)).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
    }, 15000);

    it('stops polling when the install command is cancelled before the device ran it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let status = 'pending';
      mockInstall({ poll: () => load(patch), commandStatus: () => status });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();

      status = 'cancelled';
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/The install command ended \(cancelled\)/)).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
    }, 15000);

    it('waits for the post-install rescan after the command completes, then stops once the patch leaves the pending list', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'running' | 'completed' | 'rescanned' = 'running';
      mockInstall({
        poll: () => (phase === 'rescanned' ? { data: { compliancePercent: 100, pending: [], installed: [] } } : load(patch)),
        commandStatus: () => (phase === 'running' ? 'sent' : 'completed'),
      });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();

      phase = 'completed';
      await vi.advanceTimersByTimeAsync(5_000);
      // Command done, rescan not in yet: still polling rather than reporting a non-result.
      expect(screen.getByText('Polling...')).toBeInTheDocument();

      phase = 'rescanned';
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/1 patch installed successfully/)).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
    }, 15000);

    it('reports a mixed batch from the bulk install button once every targeted patch has an outcome', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const second = { ...patch, id: 'kb-2', title: 'Security Update (KB5050002)' };
      let done = false;
      mockInstall({
        poll: () => (done
          ? load({ ...patch, installFailure: { deviceCount: 1, error: 'installer exited 1603', failedAt: '2026-10-28T10:00:00.000Z' } })
          : { data: { compliancePercent: 0, pending: [patch, second], installed: [] } }),
        commandStatus: () => (done ? 'failed' : 'sent'),
      });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      fireEvent.click(await screen.findByRole('button', { name: /Install pending Windows patches|Install pending OS patches/i }));
      fireEvent.click(await screen.findByTestId('confirm-install-patches'));
      await screen.findByText(/Installing patches/i);
      const installCall = fetchWithAuthMock.mock.calls.find(([url]) => String(url).includes('/patches/install'));
      expect(JSON.parse(String((installCall?.[1] as RequestInit | undefined)?.body)).patchIds).toEqual(['kb-1', 'kb-2']);

      done = true;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/1 installed, 1 failed, 0 awaiting a restart, 0 not yet confirmed/)).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
    }, 15000);

    it('does not read a response without a pending list as a successful install', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let broken = false;
      mockInstall({ poll: () => (broken ? { data: {} } : load(patch)), commandStatus: () => 'sent' });

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();

      broken = true;
      const callsBeforeTick = fetchWithAuthMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(1_000);

      // Stopping would end with a full (non-poll) reload of the patch list.
      const callsAfter = fetchWithAuthMock.mock.calls.slice(callsBeforeTick).map(([url]) => String(url));
      expect(callsAfter).toContain(`/devices/${deviceId}/patches?approvalView=0`);
      expect(callsAfter).not.toContain(`/devices/${deviceId}/patches`);
      expect(screen.getByText('Polling...')).toBeInTheDocument();
      expect(screen.queryByText(/installed successfully/)).not.toBeInTheDocument();
    }, 15000);

    it('stops and says so when the patch list keeps failing to load', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let failing = false;
      mockInstall({ poll: () => load(patch), commandStatus: () => 'sent' });
      const base = fetchWithAuthMock.getMockImplementation()!;
      fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => (
        failing && url.includes('approvalView=0') ? makeJsonResponse({ error: 'boom' }, false, 503) : base(url, init)
      ));

      render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
      await clickRowInstall();

      failing = true;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(screen.getByText('Polling...')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await screen.findByText(/Could not check the install status/)).toBeInTheDocument();
      expect(screen.queryByText('Polling...')).not.toBeInTheDocument();
    }, 15000);
  });
});

// #14134 (plan W3b Task 3): a version hold shows on the row, and a held install asks first.
describe('DevicePatchStatusTab held versions (#14134)', () => {
  const heldPatch = {
    id: 'zoom-1',
    title: 'Zoom Workplace',
    source: 'third_party',
    category: 'application',
    status: 'pending',
    approvalStatus: 'approved',
  };
  const patchData = { data: { compliancePercent: 10, pending: [heldPatch], installed: [] } };
  const heldBody = (extra: Record<string, unknown> = {}) => ({
    error: 'A version of a package in this install is held',
    code: 'held_version',
    held: [{ patchId: 'zoom-1', packageId: 'Zoom.Zoom', version: '6.4.1.1234', reasonCode: 'removes_app', expiresAt: null, ...extra }],
  });
  const installBodies = () =>
    fetchWithAuthMock.mock.calls
      .filter(([url]) => typeof url === 'string' && url.includes('/patches/install'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  const mockInstall = (answers: Response[]) => {
    const queue = [...answers];
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/patches/install')) return queue.shift() ?? makeJsonResponse({}, false, 500);
      return makeJsonResponse(patchData);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('labels a patch whose version is held, with the date when the hold ends', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      makeJsonResponse({
        data: {
          approvalEvaluation: { available: true, ring: { id: 'r1', name: 'Pilot' } },
          pending: [
            { ...heldPatch, id: 'a', title: 'Until released', effectiveApproval: { state: 'excluded', reason: 'held_version', holdUntil: null } },
            { ...heldPatch, id: 'b', title: 'Until a date', effectiveApproval: { state: 'excluded', reason: 'held_version', holdUntil: '2026-12-31T12:00:00.000Z' } },
          ],
          installed: [],
        },
      }),
    );
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    expect((await screen.findByTestId('device-patch-a-approval')).textContent).toBe('Held');
    expect(screen.getByTestId('device-patch-b-approval').textContent).toMatch(/^Held until /);
  });

  // #14627: the badge said "Held" and nothing about why, or who holds it.
  it.each([
    ['auto', 'removes_app', 'Held', 'Removed the app on devices'],
    ['auto', 'fails_to_install', 'Held', 'Failed to install on devices'],
    ['manual', 'manual', 'Held', 'Held manually'],
    ['advisory', 'removes_app', 'Breeze advisory', 'Reported to remove the app'],
    ['advisory', 'fails_to_install', 'Breeze advisory', 'Reported to fail to install'],
  ])('says why a version is held (%s, %s)', async (origin, reasonCode, label, detail) => {
    const row = (id: string, holdUntil: string | null) => ({
      ...heldPatch, id, title: id, effectiveApproval: { state: 'excluded', reason: 'held_version', holdUntil, hold: { origin, reasonCode } },
    });
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({
      data: {
        approvalEvaluation: { available: true, ring: { id: 'r1', name: 'Pilot' } },
        pending: [row('a', null), row('b', '2026-12-31T12:00:00.000Z')],
        installed: [],
      },
    }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    expect((await screen.findByTestId('device-patch-a-approval')).textContent).toBe(label);
    expect(screen.getByTestId('device-patch-b-approval').textContent).toMatch(new RegExp(`^${label} until `));
    expect(screen.getByTestId('device-patch-a-approval-detail').textContent).toBe(detail);
  });

  it('names a Breeze advisory in the dialog instead of claiming it happened on devices', async () => {
    mockInstall([makeJsonResponse(heldBody({ reason: 'held_version', origin: 'advisory' }), false, 409)]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    expect(await screen.findByTestId('held-install-dialog')).toHaveTextContent('is held: a Breeze advisory reports that it removes the app.');
  });

  it('a mixed refusal asks about the held version only, and leaves out what the agent is too old for', async () => {
    const other = { ...heldPatch, id: 'vlc-1', title: 'VLC' };
    const body = heldBody({ reason: 'held_version', origin: 'auto' });
    const mixed = { ...body, held: [...body.held, { patchId: 'vlc-1', reason: 'agent_too_old_for_held_package', packageId: 'VideoLAN.VLC', version: '3.0.21', reasonCode: 'manual', origin: 'manual', expiresAt: null }] };
    const answers = [makeJsonResponse(mixed, false, 409), makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })];
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      String(url).includes('/patches/install') ? answers.shift()! : makeJsonResponse({ data: { compliancePercent: 10, pending: [heldPatch, other], installed: [] } }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByRole('button', { name: /Install 3rd-party patches/ }));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    const dialog = await screen.findByTestId('held-install-dialog');
    expect(dialog).not.toHaveTextContent('VLC 3.0.21 is held');
    expect(dialog).toHaveTextContent('Install it on this device anyway?');
    expect(screen.getByTestId('held-install-left-out')).toHaveTextContent('VLC');
    fireEvent.click(screen.getByTestId('held-install-confirm'));
    await waitFor(() => expect(installBodies()).toHaveLength(2));
    expect(installBodies()[1]).toEqual({ patchIds: ['zoom-1'], confirmHeld: [{ patchId: 'zoom-1', version: '6.4.1.1234' }] });
  });

  it('asks before it installs one patch, and says which patch and what may happen', async () => {
    mockInstall([makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" offline />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Install Zoom Workplace on this device? The device may restart.');
    expect(question).toHaveTextContent('The device is offline. This runs only if the device comes back online in time; after that it expires and never runs.');
    expect(installBodies()).toEqual([]);
    fireEvent.click(screen.getByTestId('confirm-install-patches'));
    await waitFor(() => expect(installBodies()).toEqual([{ patchIds: ['zoom-1'] }]));
  });

  it('sends no confirmHeld on the first request, then asks before installing a held version', async () => {
    mockInstall([makeJsonResponse(heldBody(), false, 409), makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));

    const dialog = await screen.findByTestId('held-install-dialog');
    expect(dialog.textContent).toContain('Zoom Workplace 6.4.1.1234 is held');
    expect(dialog.textContent).toContain('Install it on this device anyway?');
    expect(installBodies()).toEqual([{ patchIds: ['zoom-1'] }]);
  });

  it('confirming repeats the request with exactly the held versions the server named', async () => {
    mockInstall([makeJsonResponse(heldBody(), false, 409), makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    fireEvent.click(await screen.findByTestId('held-install-confirm'));

    await waitFor(() => expect(installBodies()).toHaveLength(2));
    expect(installBodies()[1]).toEqual({ patchIds: ['zoom-1'], confirmHeld: [{ patchId: 'zoom-1', version: '6.4.1.1234' }] });
    await waitFor(() => expect(screen.queryByTestId('held-install-dialog')).toBeNull());
  });

  it('cancelling sends nothing more', async () => {
    mockInstall([makeJsonResponse(heldBody(), false, 409)]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    await screen.findByTestId('held-install-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('held-install-dialog')).toBeNull());
    expect(installBodies()).toHaveLength(1);
  });

  it('the batch install confirms the same way and resends every patch id', async () => {
    mockInstall([makeJsonResponse(heldBody(), false, 409), makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByRole('button', { name: /Install 3rd-party patches \(1\)/i }));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    fireEvent.click(await screen.findByTestId('held-install-confirm'));

    await waitFor(() => expect(installBodies()).toHaveLength(2));
    expect(installBodies()[1]).toEqual({ patchIds: ['zoom-1'], confirmHeld: [{ patchId: 'zoom-1', version: '6.4.1.1234' }] });
  });

  it('shows a notice with no override when the agent is too old to check holds', async () => {
    mockInstall([
      makeJsonResponse({ error: 'old', code: 'agent_too_old_for_held_package', held: [{ patchId: 'zoom-1', packageId: 'Zoom.Zoom', version: null, reasonCode: 'removes_app', expiresAt: null }] }, false, 409),
    ]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    const notice = await screen.findByTestId('held-install-agent-too-old');
    expect(notice.textContent).toMatch(/update the agent/i);
    expect(screen.queryByTestId('held-install-dialog')).toBeNull();
    expect(screen.queryByTestId('held-install-confirm')).toBeNull();
    expect(installBodies()).toHaveLength(1);
  });

  it('a refusal that names no confirmable version shows the server message instead of a dialog that cannot help', async () => {
    mockInstall([makeJsonResponse({ error: 'A version of a package in this install is held', code: 'held_version', held: [] }, false, 409)]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    await screen.findByText('A version of a package in this install is held');
    expect(screen.queryByTestId('held-install-dialog')).toBeNull();
    expect(installBodies()).toHaveLength(1);
  });

  it('lists only the held versions the tech can confirm when the refusal also names an entry with no version', async () => {
    mockInstall([
      makeJsonResponse(heldBody(), false, 409),
    ]);
    const body = heldBody();
    body.held.push({ patchId: 'zoom-1', packageId: 'Other.Pkg', version: null as unknown as string, reasonCode: 'removes_app', expiresAt: null });
    fetchWithAuthMock.mockReset();
    const answers = [makeJsonResponse(body, false, 409), makeJsonResponse({ commandId: 'c1', commandStatus: 'queued', patchCount: 1 })];
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      typeof url === 'string' && url.includes('/patches/install') ? (answers.shift() as Response) : makeJsonResponse(patchData));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    const dialog = await screen.findByTestId('held-install-dialog');
    expect(dialog.querySelectorAll('li')).toHaveLength(1);
    expect(dialog.textContent).not.toContain('Other.Pkg');
  });

  it('when the confirmed request is refused again as agent too old, shows the notice and no second dialog', async () => {
    mockInstall([
      makeJsonResponse(heldBody(), false, 409),
      makeJsonResponse({ error: 'old', code: 'agent_too_old_for_held_package', held: [] }, false, 409),
    ]);
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByLabelText('Install Zoom Workplace'));
    fireEvent.click(await screen.findByTestId('confirm-install-patches'));
    fireEvent.click(await screen.findByTestId('held-install-confirm'));
    await screen.findByTestId('held-install-agent-too-old');
    expect(screen.queryByTestId('held-install-dialog')).toBeNull();
    expect(installBodies()).toHaveLength(2);
  });
});

describe('DevicePatchStatusTab excluded patches (#15995)', () => {
  const pendingRow = (id: string, state: string | null, extra: Record<string, unknown> = {}) => ({
    id, title: `Update ${id}`, source: 'microsoft', category: 'security', status: 'pending', approvalStatus: 'pending',
    effectiveApproval: state ? { state, reason: state === 'excluded' ? 'explicitly_declined' : 'manual', holdUntil: null } : null,
    ...extra,
  });
  const rows = (count: number, prefix: string, state: string | null, extra?: Record<string, unknown>) =>
    Array.from({ length: count }, (_, i) => pendingRow(`${prefix}-${i}`, state, extra));
  const show = async (pending: unknown[], firstTitle: string) => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({
      data: { compliancePercent: 0, approvalEvaluation: { available: true, ring: null }, pending, installed: [] },
    }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="UTC" />);
    await screen.findByText(firstTitle);
  };
  const total = () => screen.getByTestId('device-patch-pending-total').textContent;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts 20 rows with 8 excluded as 12 pending and 8 excluded, in the total and per section', async () => {
    await show([
      ...rows(9, 'os', 'needs_approval'),
      ...rows(1, 'deferred', 'deferred'),
      ...rows(5, 'driver', 'excluded'),
      ...rows(2, 'app', 'auto_approved', { source: 'third_party' }),
      ...rows(3, 'app-out', 'excluded', { source: 'third_party' }),
    ], 'Update os-0');

    expect(total()).toBe('12 pending, 8 excluded');
    expect(screen.getByTestId('device-patch-native-pending-count')).toHaveTextContent('10');
    expect(screen.getByTestId('device-patch-native-excluded-count')).toHaveTextContent('5 excluded');
    expect(screen.getByTestId('device-patch-third-party-pending-count')).toHaveTextContent('2');
    expect(screen.getByTestId('device-patch-third-party-excluded-count')).toHaveTextContent('3 excluded');
    // Off by default: every row is listed.
    expect(screen.getAllByText(/^Update /)).toHaveLength(20);
  });

  it('hides the excluded rows, says how many, and brings them back', async () => {
    await show([
      ...rows(2, 'os', 'needs_approval'),
      ...rows(1, 'driver', 'excluded'),
      ...rows(2, 'app-out', 'excluded', { source: 'third_party' }),
    ], 'Update os-0');
    const toggle = screen.getByRole('checkbox', { name: 'Hide excluded' });

    fireEvent.click(toggle);
    expect(screen.getAllByText(/^Update /).map(el => el.textContent)).toEqual(['Update os-0', 'Update os-1']);
    expect(total()).toBe('2 pending, 3 excluded (hidden)');
    expect(screen.getByTestId('device-patch-native-excluded-count')).toHaveTextContent('1 excluded (hidden)');
    // A list that holds only excluded patches does not claim there is nothing.
    expect(screen.queryByTestId('device-patch-third-party-pending-count')).toBeNull();
    expect(screen.getAllByText('2 excluded (hidden)')).toHaveLength(2);

    fireEvent.click(toggle);
    expect(screen.getAllByText(/^Update /)).toHaveLength(5);
  });

  it('keeps an excluded patch that failed to install or waits for a restart in the total and in the list', async () => {
    await show([
      pendingRow('failed', 'excluded', { installFailure: { deviceCount: 1, failedAt: '2026-12-30T10:00:00.000Z', error: 'on battery' } }),
      pendingRow('restart', 'excluded', { awaitingRestart: { installedAt: '2026-12-30T10:00:00.000Z' } }),
      pendingRow('out', 'excluded'),
    ], 'Update out');

    expect(total()).toBe('2 pending, 1 excluded');
    fireEvent.click(screen.getByTestId('device-patch-hide-excluded'));
    expect(screen.getByText('Update failed')).toBeInTheDocument();
    expect(screen.getByText('Update restart')).toBeInTheDocument();
    expect(screen.queryByText('Update out')).toBeNull();
  });

  it('counts every row and offers no switch without a verdict', async () => {
    await show(rows(3, 'os', null, { approvalStatus: 'rejected' }), 'Update os-0');

    expect(total()).toBe('3 pending');
    expect(screen.queryByTestId('device-patch-hide-excluded')).toBeNull();
    expect(screen.queryByTestId('device-patch-native-excluded-count')).toBeNull();
  });
});

describe('DevicePatchStatusTab dates in the console language', () => {
  afterEach(() => localStorage.clear());

  it('writes dates the German way, in the device time zone, and a date without a time on its own day', async () => {
    localStorage.setItem('breeze.locale', 'de-DE');
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ data: {
      compliancePercent: 50,
      pending: [{ id: 'p-1', title: 'Update one', source: 'microsoft', category: 'security', status: 'pending', releaseDate: '2026-02-01' }],
      installed: [{ id: 'i-1', title: 'Update two', source: 'microsoft', category: 'security', status: 'installed', installedAt: '2026-02-17T03:00:00.000Z' }],
    } }));
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" timezone="America/Denver" />);
    expect(await screen.findByText('Released 1.2.2026')).toBeInTheDocument();
    // 03:00 UTC is still the evening before in Denver.
    expect(screen.getByText('16.2.2026')).toBeInTheDocument();
  });
});

describe('DevicePatchStatusTab keyboard focus after a question', () => {
  const patch = (id: string, title: string) => ({ id, title, source: 'third_party', category: 'application', status: 'pending', approvalStatus: 'approved' });
  const held = { error: 'held', code: 'held_version', held: [{ patchId: 'zoom-1', packageId: 'Zoom.Zoom', version: '6.4', reasonCode: 'removes_app', expiresAt: null }] };
  let answerInstall: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation((url: string) =>
      url.includes('/patches/install')
        ? new Promise<Response>((resolve) => { answerInstall = () => resolve(makeJsonResponse(held, false, 409)); })
        : Promise.resolve(makeJsonResponse({ data: { compliancePercent: 10, pending: [patch('zoom-1', 'Zoom Workplace')], installed: [] } })));
  });

  const pressEscape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  /** Opens with a click that leaves the focus where it was, as Safari does. */
  const ask = async (name: string | RegExp) => {
    const button = await screen.findByRole('button', { name });
    fireEvent.click(button);
    await screen.findByTestId('confirm-install-patches');
    return button;
  };
  /** The server refuses the install, and the second question opens. */
  const askHeld = async (name: string | RegExp) => {
    const button = await ask(name);
    button.focus();
    fireEvent.click(screen.getByTestId('confirm-install-patches'));
    await waitFor(() => expect(button).toBeDisabled());
    // A browser takes the focus from a button that is disabled; jsdom leaves it there.
    const other = document.body.appendChild(document.createElement('input'));
    other.focus();
    other.remove();
    expect(document.body).toHaveFocus();
    answerInstall();
    await screen.findByTestId('held-install-dialog');
    return button;
  };

  it('Escape on the install question returns to the button of the patch', async () => {
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    const button = await ask('Install Zoom Workplace');
    pressEscape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button).toHaveFocus();
  });

  it('Escape on the held version question returns to the button of the patch', async () => {
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    const button = await askHeld('Install Zoom Workplace');
    pressEscape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button).toHaveFocus();
  });

  it('and to the button for all patches when that one asked', async () => {
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    const button = await askHeld(/Install 3rd-party patches \(1\)/i);
    pressEscape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button).toHaveFocus();
  });

  it('goes to the heading of the table while the button of the patch cannot take it', async () => {
    render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
    const button = await ask('Install Zoom Workplace');
    fireEvent.click(screen.getByTestId('confirm-install-patches'));
    await waitFor(() => expect(button).toBeDisabled());
    expect(screen.getByRole('heading', { name: 'Pending Third-Party Updates' })).toHaveFocus();
  });

  it('leaves the focus alone when the person is already somewhere else', async () => {
    render(<><input aria-label="Elsewhere" /><DevicePatchStatusTab deviceId={deviceId} osType="windows" /></>);
    const button = await ask('Install Zoom Workplace');
    fireEvent.click(screen.getByTestId('confirm-install-patches'));
    await waitFor(() => expect(button).toBeDisabled());
    screen.getByLabelText('Elsewhere').focus();
    answerInstall();
    await screen.findByTestId('held-install-dialog');
    pressEscape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByLabelText('Elsewhere')).toHaveFocus();
  });
});
