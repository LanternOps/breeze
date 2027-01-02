import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceWarrantyCard from './DeviceWarrantyCard';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));

// runAction calls showToast; mock it so we can assert feedback surfaces without
// rendering a real toast.
vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);
const navigateToMock = vi.mocked(navigateTo);

const deviceId = '22222222-2222-2222-2222-222222222222';

function jsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

function warrantyPayload(overrides: Record<string, unknown> = {}) {
  return {
    warranty: {
      id: 'w1',
      deviceId,
      manufacturer: 'dell',
      serialNumber: 'ABC123',
      status: 'unknown',
      warrantyStartDate: null,
      warrantyEndDate: null,
      entitlements: [],
      dataSource: 'provider',
      lastSyncAt: '2026-06-20T00:00:00.000Z',
      lastSyncError: null,
      ...overrides,
    },
  };
}

describe('DeviceWarrantyCard — refresh feedback (#1723)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('surfaces a queued toast on Refresh click', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ message: 'Warranty refresh queued' });
      }
      return jsonResponse(warrantyPayload());
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'Refreshing warranty…' })
      );
    });
    // POST was sent to the refresh route.
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      `/devices/${deviceId}/warranty/refresh`,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('shows the in-progress "Checking…" label after click, then settles once a newer sync arrives', async () => {
    let syncStamp = '2026-06-20T00:00:00.000Z';
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ message: 'Warranty refresh queued' });
      }
      return jsonResponse(warrantyPayload({ lastSyncAt: syncStamp }));
    });

    const onChanged = vi.fn();
    render(<DeviceWarrantyCard deviceId={deviceId} onChanged={onChanged} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    // The card flips to the in-progress label as soon as the refresh is queued.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /checking/i })).toBeInTheDocument();
    });
    // Queued is not changed: nothing new to show yet.
    expect(onChanged).not.toHaveBeenCalled();

    // Worker stamps a newer lastSyncAt; the poll detects it and the card settles
    // back to "Refresh" on its own (no manual reload). Default poll is 2s.
    syncStamp = '2026-06-21T00:00:00.000Z';
    await waitFor(
      () => {
        expect(screen.getByRole('button', { name: /^refresh$/i })).toBeInTheDocument();
      },
      { timeout: 8000 }
    );
    // A successful refresh surfaces a success toast.
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Warranty information updated.' })
    );
    // The new result is reported once, so the header's warranty chip can follow.
    expect(onChanged).toHaveBeenCalledTimes(1);
  }, 12000);

  it('surfaces an error toast when the worker reports a failure (lastSyncError) despite advancing lastSyncAt', async () => {
    let payload = warrantyPayload({ lastSyncAt: '2026-06-20T00:00:00.000Z' });
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ message: 'Warranty refresh queued' });
      }
      return jsonResponse(payload);
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    // Worker advances lastSyncAt but stamps a failure — this must NOT read as success.
    payload = warrantyPayload({
      lastSyncAt: '2026-06-21T00:00:00.000Z',
      lastSyncError: 'Dell API returned 500',
    });
    await waitFor(
      () => {
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: expect.stringContaining('Dell API returned 500') })
        );
      },
      { timeout: 8000 }
    );
    expect(showToastMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Warranty information updated.' })
    );
  }, 12000);

  it('surfaces an in-progress toast and stops the spinner when the poll times out', async () => {
    // GET always returns the same lastSyncAt → the poll never detects an advance
    // and must settle on the timeout branch. A tiny pollTimeoutMs makes it fast.
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ message: 'Warranty refresh queued' });
      }
      return jsonResponse(warrantyPayload({ lastSyncAt: '2026-06-20T00:00:00.000Z' }));
    });

    render(<DeviceWarrantyCard deviceId={deviceId} pollTimeoutMs={1} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    await waitFor(
      () => {
        expect(showToastMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'warning', message: expect.stringContaining('still in progress') })
        );
      },
      { timeout: 8000 }
    );
    // Spinner cleared even though no fresher sync ever arrived.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeInTheDocument();
    });
  }, 12000);

  it('cleans up the poll timer on unmount without erroring', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ message: 'Warranty refresh queued' });
      }
      // Never advances → poll keeps scheduling until unmount.
      return jsonResponse(warrantyPayload({ lastSyncAt: '2026-06-20T00:00:00.000Z' }));
    });

    const { unmount } = render(<DeviceWarrantyCard deviceId={deviceId} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /checking/i })).toBeInTheDocument();
    });

    const callsBefore = fetchWithAuthMock.mock.calls.length;
    unmount();
    // Give a poll interval a chance to fire; the cleared timer must not run.
    await new Promise((r) => setTimeout(r, 2500));
    expect(fetchWithAuthMock.mock.calls.length).toBe(callsBefore);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  }, 12000);

  it('surfaces an error toast when the queue request fails', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ error: 'boom' }, false, 500);
      }
      return jsonResponse(warrantyPayload());
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' })
      );
    });
    // Spinner resets after the failure (button returns to Refresh).
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeInTheDocument();
    });
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('redirects to login on a 401 from the refresh route', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/warranty/refresh') && method === 'POST') {
        return jsonResponse({ error: 'unauthorized' }, false, 401);
      }
      return jsonResponse(warrantyPayload());
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    const refreshBtn = await screen.findByRole('button', { name: /refresh/i });
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(navigateToMock).toHaveBeenCalled();
    });
  });
});

describe('DeviceWarrantyCard — imported data and source labels (#9862)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['import', 'Source: Imported'],
    ['agent_cmsl', 'Source: Agent (HP CMSL)'],
    ['agent_plist', 'Source: Agent (macOS plist)'],
    ['provider', 'Source: Vendor API'],
  ])('labels data source %s', async (dataSource, label) => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({ dataSource })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  const VENDOR_BASE = {
    provider: 'dell',
    serviceLevelDescription: 'Basic Hardware Service',
    entitlementType: 'INITIAL',
    startDate: '2023-03-31',
    endDate: '2026-03-31',
  };

  it('says when the vendor reports an earlier end than the kept import', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({
      dataSource: 'import', status: 'active', warrantyEndDate: '2028-06-30', entitlements: [VENDOR_BASE],
    })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText('Source: Imported (vendor reports earlier end date)')).toBeInTheDocument();
  });

  it('keeps the plain Imported label when the vendor entitlements do not end earlier', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({
      dataSource: 'import',
      status: 'active',
      warrantyEndDate: '2028-06-30',
      entitlements: [{ ...VENDOR_BASE, endDate: '2028-06-30' }],
    })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText('Source: Imported')).toBeInTheDocument();
  });

  it('does not pair the vendor service level with the imported end date', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({
      dataSource: 'import', status: 'active', warrantyEndDate: '2028-06-30', entitlements: [VENDOR_BASE],
    })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText('Source: Imported (vendor reports earlier end date)')).toBeInTheDocument();
    expect(screen.queryByText('Coverage')).not.toBeInTheDocument();
    expect(screen.queryByText(/Basic Hardware Service/)).not.toBeInTheDocument();
  });

  it('prints a prototype-member token as stored instead of crashing the card', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({ dataSource: 'constructor' })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText('Source: constructor')).toBeInTheDocument();
  });

  it('falls back to the stored token for a source it does not know', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(warrantyPayload({ dataSource: 'some_new_source' })));
    render(<DeviceWarrantyCard deviceId={deviceId} />);
    expect(await screen.findByText('Source: some_new_source')).toBeInTheDocument();
  });

  it('says the imported data was kept when no vendor lookup exists, as a warning, without polling', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/warranty/refresh') && init?.method === 'POST') {
        return jsonResponse(
          { error: 'server copy', code: 'WARRANTY_REFRESH_NOT_AVAILABLE', reason: 'no_vendor_lookup' },
          false,
          409,
        );
      }
      return jsonResponse(warrantyPayload({ dataSource: 'import', status: 'active', warrantyEndDate: '2099-05-01' }));
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    fireEvent.click(await screen.findByRole('button', { name: /refresh/i }));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({
        type: 'warning',
        message: 'No vendor warranty lookup is available for this manufacturer. The existing warranty data was kept.',
      });
    });
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeInTheDocument();
    });
    // One GET on mount, the POST, and no poll GETs afterwards — waited past the
    // 2s poll interval so a scheduled poll would have fired by now.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  }, 10000);

  it('explains an agent-collected refusal as a warning too', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/warranty/refresh') && init?.method === 'POST') {
        return jsonResponse(
          { error: 'server copy', code: 'WARRANTY_REFRESH_NOT_AVAILABLE', reason: 'agent_collected' },
          false,
          409,
        );
      }
      return jsonResponse(warrantyPayload({ dataSource: 'agent_cmsl' }));
    });

    render(<DeviceWarrantyCard deviceId={deviceId} />);
    fireEvent.click(await screen.findByRole('button', { name: /refresh/i }));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith({
        type: 'warning',
        message: "This device's warranty is collected by the Breeze agent, so a vendor refresh can't add anything newer.",
      });
    });
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('DeviceWarrantyCard — date-only warranty dates', () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    vi.clearAllMocks();
    // A bare YYYY-MM-DD parsed as UTC renders the previous day west of UTC;
    // pin a western zone so the assertion cannot pass by accident of the host TZ.
    process.env.TZ = 'America/Denver';
  });

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('shows warrantyEndDate 2027-12-08 as Dec 8, not Dec 7, west of UTC (matches the device list)', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      jsonResponse(warrantyPayload({ status: 'active', warrantyStartDate: '2024-12-08', warrantyEndDate: '2027-12-08' })),
    );

    render(<DeviceWarrantyCard deviceId={deviceId} />);

    // Expected is built from local calendar parts, independent of the code under test.
    const fmt = (y: number, m: number, d: number) =>
      new Date(y, m - 1, d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    expect((await screen.findAllByText(new RegExp(fmt(2027, 12, 8)))).length).toBeGreaterThan(0);
    expect(screen.getAllByText(fmt(2024, 12, 8)).length).toBeGreaterThan(0);
  });

  it('writes the same calendar dates the German way when the console is German', async () => {
    localStorage.setItem('breeze.locale', 'de-DE');
    try {
      fetchWithAuthMock.mockImplementation(async () =>
        jsonResponse(warrantyPayload({ status: 'active', warrantyStartDate: '2024-12-08', warrantyEndDate: '2027-12-08' })),
      );
      render(<DeviceWarrantyCard deviceId={deviceId} />);
      expect((await screen.findAllByText(/8\. Dez\. 2027/)).length).toBeGreaterThan(0);
      expect(screen.getByText('8. Dez. 2024')).toBeInTheDocument();
    } finally {
      localStorage.clear();
    }
  });
});

// Warranty is administrative, so it lives on the Details tab as one
// "Warranty & purchase" section with the purchase date as its first row.
describe('DeviceWarrantyCard — Warranty & purchase section on Details', () => {
  beforeEach(() => vi.clearAllMocks());
  const purchaseRow = <div data-testid="purchase-slot">Purchase date row</div>;

  it('puts the purchase date first and drops the coverage start when it is the purchase date', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      jsonResponse(warrantyPayload({ status: 'active', warrantyStartDate: '2024-12-08', warrantyEndDate: '2027-12-08',
        entitlements: [{ provider: 'dell', serviceLevelDescription: 'ProSupport Plus', entitlementType: 'INITIAL', startDate: '2024-12-08', endDate: '2027-12-08' }] })),
    );
    render(<DeviceWarrantyCard deviceId={deviceId} purchaseDate="2024-12-08" purchase={purchaseRow} />);
    expect(await screen.findByText('Coverage ends')).toBeInTheDocument();
    const section = screen.getByTestId('device-warranty');
    expect(section.querySelector('dl')!.firstElementChild).toBe(screen.getByTestId('purchase-slot'));
    expect(screen.getByText('Warranty & purchase')).toBeInTheDocument();
    expect(screen.queryByText('Coverage starts')).toBeNull();
    expect(screen.getByText('ProSupport Plus')).toBeInTheDocument();
    // Manufacturer and serial already sit in the System section above.
    expect(screen.queryByText('ABC123')).toBeNull();
    // One entitlement is the Coverage row; the table is only for several.
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('keeps the coverage start when it differs from the purchase date', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      jsonResponse(warrantyPayload({ status: 'active', warrantyStartDate: '2025-01-15', warrantyEndDate: '2028-01-15' })),
    );
    render(<DeviceWarrantyCard deviceId={deviceId} purchaseDate="2024-12-08" purchase={purchaseRow} />);
    await screen.findByTestId('device-warranty');
    expect(await screen.findByText('Coverage starts')).toBeInTheDocument();
  });

  it('with no warranty on file still shows the purchase date and offers a lookup', async () => {
    fetchWithAuthMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? jsonResponse({ success: true }) : jsonResponse({ warranty: null }),
    );
    render(<DeviceWarrantyCard deviceId={deviceId} purchaseDate={null} purchase={purchaseRow} />);
    const section = await screen.findByTestId('device-warranty');
    expect(screen.getByTestId('purchase-slot')).toBeInTheDocument();
    await waitFor(() => expect(section).toHaveTextContent('No warranty on file'));
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${deviceId}/warranty/refresh`, expect.objectContaining({ method: 'POST' })),
    );
  });

  it('a failed warranty load keeps the purchase date row editable', async () => {
    fetchWithAuthMock.mockImplementation(async () => jsonResponse({}, false));
    render(<DeviceWarrantyCard deviceId={deviceId} purchaseDate={null} purchase={purchaseRow} />);
    await screen.findByTestId('device-warranty');
    expect(screen.getByTestId('purchase-slot')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /retry/i })).toBeInTheDocument();
  });
});
