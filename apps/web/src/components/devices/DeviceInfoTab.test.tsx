import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { STATUS_PILL } from '../billing/shared/statusPillRoles';
import DeviceInfoTab from './DeviceInfoTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));

// runAction calls showToast; mock it so we can assert error surfaces without
// rendering a real toast.
vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));
// The warranty section fetches on its own and is tested in DeviceWarrantyCard.test.tsx.
// Stubbed: it has nothing to do with the saves tested here.
vi.mock('./DeviceWarrantyCard', () => ({
  default: ({ purchase, onChanged }: { purchase?: import('react').ReactNode; onChanged?: () => void }) => (
    <section data-testid="device-warranty">
      <dl>{purchase}</dl>
      <button type="button" data-testid="warranty-changed" onClick={() => onChanged?.()}>Changed</button>
    </section>
  ),
}));
const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const deviceId = '11111111-1111-1111-1111-111111111111';

const baseDeviceInfoPayload = {
  hostname: 'TST-LAPTOP-01',
  displayName: null,
  osType: 'windows',
  osVersion: '11',
  tags: [],
  status: 'online',
};

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

function mockInitialLoad(displayName: string | null) {
  fetchWithAuthMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === `/devices/${deviceId}` && method === 'GET') {
      return makeJsonResponse({
        ...baseDeviceInfoPayload,
        displayName,
      });
    }
    if (url === '/custom-fields') {
      return makeJsonResponse({ data: [] });
    }
    return makeJsonResponse({}, false, 404);
  });
}

/**
 * Answers the next PATCH, and only that. `mockImplementationOnce` answers whatever
 * request comes next, and on a slow machine that is a read the page still had to start.
 */
function answerNextSave(answer: () => Promise<Response>) {
  const otherwise = fetchWithAuthMock.getMockImplementation();
  let answered = false;
  fetchWithAuthMock.mockImplementation(async (input, init) => {
    if (init?.method !== 'PATCH' || answered) return otherwise!(input, init);
    answered = true;
    return answer();
  });
}

describe('DeviceInfoTab — status chip', () => {
  it.each([
    ['quarantined', 'Quarantined', STATUS_PILL.warning],
    ['offline', 'Offline', STATUS_PILL.danger],
    ['something-new', 'Something-new', STATUS_PILL.neutral],
  ])('has the tone that the record header gives the state: %s', async (status, word, tone) => {
    fetchWithAuthMock.mockImplementation(async (input) =>
      String(input) === `/devices/${deviceId}`
        ? makeJsonResponse({ ...baseDeviceInfoPayload, status })
        : makeJsonResponse({ data: [] }, String(input) === '/custom-fields', String(input) === '/custom-fields' ? 200 : 404));
    render(<DeviceInfoTab deviceId={deviceId} />);
    expect(await screen.findByText(word)).toHaveClass(...tone.split(' '));
  });
});

describe('DeviceInfoTab — warranty section', () => {
  it('tells the page when a warranty lookup produced a new result, so the header chip follows', async () => {
    mockInitialLoad(null);
    const onWarrantyChanged = vi.fn();
    render(<DeviceInfoTab deviceId={deviceId} onWarrantyChanged={onWarrantyChanged} />);
    fireEvent.click(await screen.findByTestId('warranty-changed'));
    expect(onWarrantyChanged).toHaveBeenCalledTimes(1);
  });
});

describe('DeviceInfoTab — headings and role copy (#9030)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts at h2 (no h1 → h3 skip) and says an unassessed role is not assessed yet', async () => {
    mockInitialLoad(null);
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    const headings = screen.getAllByRole('heading');
    expect(headings.length).toBeGreaterThan(0);
    expect(headings[0]!.tagName).toBe('H2');
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0);
    expect(screen.getByText('Role not assessed yet')).toBeInTheDocument();
    expect(screen.queryByText(/^Unknown$/)).toBeNull();
  });
});

describe('DeviceInfoTab — OS version display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('omits redundant macOS text from the OS Version row', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          hostname: 'MACBOOK-PRO',
          displayName: null,
          osType: 'macos',
          osVersion: 'darwin 26.5.1',
          osBuild: '25.5.0',
          architecture: 'amd64',
          tags: [],
          status: 'online',
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Operating System');
    expect(screen.getByText('macOS')).toBeInTheDocument();
    expect(screen.getByText('26.5.1')).toBeInTheDocument();
    expect(screen.queryByText('macOS 26.5.1')).toBeNull();
  });

  it('derives the OS Build row from a bare NT osVersion like the header does (#9610)', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          osVersion: '10.0.22631.4317',
          osBuild: '',
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Operating System');
    const label = screen.getByText('OS Build');
    expect(label.parentElement).toHaveTextContent('22631');
  });

  it('capitalizes Linux distro names in the OS Version row', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          hostname: 'RAMPHEX-PI-P52',
          displayName: null,
          osType: 'linux',
          osVersion: 'raspbian 13.5',
          osBuild: '6.18.33+rpt-rpi-v8',
          architecture: 'arm64',
          tags: [],
          status: 'online',
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Operating System');
    expect(screen.getByText('Raspbian 13.5')).toBeInTheDocument();
    expect(screen.queryByText('raspbian 13.5')).toBeNull();
  });
});

describe('DeviceInfoTab — desktop access unsupported_os copy (#7331)', () => {
  it('describes the login window, not an outdated macOS version', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/devices/${deviceId}`) {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          osType: 'macos',
          desktopAccess: {
            mode: 'unavailable',
            reason: 'unsupported_os',
            remoteDesktopPermission: null,
            checkedAt: '2026-09-28T00:00:00Z',
          },
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText(/at the login window/i);
    expect(screen.getByText('Login Window (macOS)')).toBeInTheDocument();
    expect(screen.queryByText(/Unsupported macOS Version/i)).toBeNull();
    expect(screen.queryByText(/below the macOS 14/i)).toBeNull();
  });
});

describe('DeviceInfoTab — update offers withheld (#6449)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, agentVersion: '0.106.0', ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it('shows the withheld notice with the since-date when offers are withheld', async () => {
    load({
      updateOfferWithheldReason: 'edition_unconfirmed',
      updateOfferWithheldSince: '2026-10-01T00:00:00.000Z',
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    expect(await screen.findByTestId('update-offer-withheld')).toBeInTheDocument();
  });

  it('os_below_minimum renders the OS copy, not the edition copy', async () => {
    load({
      updateOfferWithheldReason: 'os_below_minimum',
      updateOfferWithheldSince: '2026-10-01T00:00:00.000Z',
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const el = await screen.findByTestId('update-offer-withheld');
    expect(el.textContent).toContain('macOS version is below the minimum');
    expect(el.textContent).not.toContain('edition');
  });

  it('os_version_unknown renders the unknown-OS copy', async () => {
    load({
      updateOfferWithheldReason: 'os_version_unknown',
      updateOfferWithheldSince: '2026-10-01T00:00:00.000Z',
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const el = await screen.findByTestId('update-offer-withheld');
    expect(el.textContent).toContain('macOS version could not be determined');
    expect(el.textContent).not.toContain('edition');
  });

  it('edition_unconfirmed keeps the edition copy', async () => {
    load({
      updateOfferWithheldReason: 'edition_unconfirmed',
      updateOfferWithheldSince: '2026-10-01T00:00:00.000Z',
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const el = await screen.findByTestId('update-offer-withheld');
    expect(el.textContent).toContain('edition');
    expect(el.textContent).not.toContain('macOS');
  });

  it('shows no notice for a healthy device', async () => {
    load({ updateOfferWithheldReason: null, updateOfferWithheldSince: null });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('update-offer-withheld')).toBeNull();
  });
});

describe('DeviceInfoTab — stuck agent update (#4073)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, agentVersion: '0.106.0', ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it('shows the stuck-update notice with target and attempt count', async () => {
    load({
      updateAttemptTargetVersion: '0.110.0',
      updateAttemptStartedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      updateAttemptLastAt: new Date(Date.now() - 60_000).toISOString(),
      updateAttemptCount: 180,
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('update-stuck');
    expect(notice.textContent).toContain('0.110.0');
    expect(notice.textContent).toContain('180');
  });

  it('formats the "since" date the same way as Last Seen / Enrolled (#7214, paper cut #22)', async () => {
    load({
      updateAttemptTargetVersion: '0.110.0',
      updateAttemptStartedAt: '2026-09-27T09:54:11.000Z',
      updateAttemptLastAt: new Date(Date.now() - 60_000).toISOString(),
      updateAttemptCount: 14,
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('update-stuck');
    // The shared formatter (used by Last Seen / Enrolled below) renders
    // "Sep 27, 2026, ..." — short month, no seconds. The banner previously
    // called formatDateTime with no options (locale-default, often including
    // seconds / a different order) instead of that shared style.
    expect(notice.textContent).toMatch(/Sep 27, 2026, \d{1,2}:\d{2}/);
    expect(notice.textContent).not.toMatch(/:\d{2}:\d{2}\s*(AM|PM)?$/);
  });

  it('shows no notice while a fresh update is in progress', async () => {
    load({
      updateAttemptTargetVersion: '0.110.0',
      updateAttemptStartedAt: new Date(Date.now() - 60_000).toISOString(),
      updateAttemptLastAt: new Date().toISOString(),
      updateAttemptCount: 1,
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('update-stuck')).toBeNull();
  });
});

describe('DeviceInfoTab — no logs-silent notice (#7067)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  // Agents ship warn+ by default, so log quiet is normal — no notice from
  // last_log_at recency alone, whether stale or never set.
  it('shows no notice for an online device log-quiet past six hours', async () => {
    load({ lastLogAt: new Date(Date.now() - 7 * 60 * 60_000).toISOString() });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('logs-silent')).toBeNull();
  });

  it('shows no notice for a long-enrolled device that has never shipped a log', async () => {
    load({ lastLogAt: null, enrolledAt: new Date(Date.now() - 7 * 60 * 60_000).toISOString() });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('logs-silent')).toBeNull();
  });
});

describe('DeviceInfoTab — hardware summary display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders semicolon-delimited GPU models as a vertical list', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          hardware: {
            gpuModel: 'SudoMaker Virtual Display Adapter; Intel(R) Graphics; NVIDIA GeForce RTX 5090',
          },
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Hardware Summary');
    expect(screen.getByText('SudoMaker Virtual Display Adapter')).toBeInTheDocument();
    expect(screen.getByText('Intel(R) Graphics')).toBeInTheDocument();
    expect(screen.getByText('NVIDIA GeForce RTX 5090')).toBeInTheDocument();
    expect(
      screen.queryByText('SudoMaker Virtual Display Adapter; Intel(R) Graphics; NVIDIA GeForce RTX 5090'),
    ).toBeNull();
  });

  it('hides placeholder hardware identity values from custom Windows builds', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          hardware: {
            serialNumber: 'System Serial Number',
            manufacturer: 'ASUS',
            model: 'System Product Name',
          },
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Hardware Summary');
    expect(screen.getByText('ASUS')).toBeInTheDocument();
    expect(screen.queryByText('System Serial Number')).toBeNull();
    expect(screen.queryByText('System Product Name')).toBeNull();
  });

  describe('product number (#9593)', () => {
    const renderWithHardware = async (hardware: Record<string, unknown>) => {
      fetchWithAuthMock.mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === `/devices/${deviceId}` && method === 'GET') {
          return makeJsonResponse({ ...baseDeviceInfoPayload, hardware });
        }
        if (url === '/custom-fields') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });
      render(<DeviceInfoTab deviceId={deviceId} />);
      await screen.findByText('Hardware Summary');
    };

    it('shows the product number directly after the serial number', async () => {
      await renderWithHardware({ serialNumber: 'SN-1', productSku: '5S3F8EA#ABB', manufacturer: 'HP' });

      const value = screen.getByText('5S3F8EA#ABB');
      const label = screen.getByText('Product Number');
      expect(value.parentElement).toBe(label.parentElement);
      expect(label.parentElement?.previousElementSibling).toHaveTextContent('Serial Number');
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['blank', '  '],
      ['a placeholder', 'To be filled by O.E.M.'],
    ])('hides the row when the value is %s', async (_label, productSku) => {
      await renderWithHardware({ serialNumber: 'SN-1', productSku, manufacturer: 'HP' });

      expect(screen.getByText('Serial Number')).toBeInTheDocument();
      expect(screen.queryByText('Product Number')).toBeNull();
    });
  });

  it('renders motherboard details in the hardware summary', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          hardware: {
            motherboardManufacturer: 'ASUS',
            motherboardProduct: 'ASUS ROG STRIX Z790-E GAMING WIFI',
            motherboardVersion: 'Rev 1.xx',
          },
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Hardware Summary');
    expect(screen.getByText('Motherboard')).toBeInTheDocument();
    expect(screen.getByText('ASUS ROG STRIX Z790-E GAMING WIFI Rev 1.xx')).toBeInTheDocument();
  });
});

describe('DeviceInfoTab — display name inline edit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('saves a non-empty display name via PATCH', async () => {
    mockInitialLoad('Old Name');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Old Name');

    // Wire the PATCH response BEFORE the click.
    answerNextSave(async () => makeJsonResponse({ ok: true }));

    fireEvent.click(screen.getByTitle('Edit display name'));
    const input = screen.getByPlaceholderText('Leave blank to clear') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'New Name' } });
    fireEvent.click(screen.getByTitle('Save'));

    await waitFor(() => {
      const patchCall = fetchWithAuthMock.mock.calls.find(
        ([, init]) => init?.method === 'PATCH',
      );
      expect(patchCall).toBeDefined();
      expect(patchCall?.[0]).toBe(`/devices/${deviceId}`);
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({ displayName: 'New Name' });
    });

    // After save, modal collapses and the new value renders.
    await waitFor(() => expect(screen.getByText('New Name')).toBeInTheDocument());
  });

  it('CLEARING the display name sends PATCH {displayName: null} (the headline use case)', async () => {
    mockInitialLoad('Existing Name');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Existing Name');

    answerNextSave(async () => makeJsonResponse({ ok: true }));

    fireEvent.click(screen.getByTitle('Edit display name'));
    const input = screen.getByPlaceholderText('Leave blank to clear') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByTitle('Save'));

    await waitFor(() => {
      const patchCall = fetchWithAuthMock.mock.calls.find(
        ([, init]) => init?.method === 'PATCH',
      );
      expect(patchCall).toBeDefined();
      const body = JSON.parse(String(patchCall?.[1]?.body));
      expect(body).toEqual({ displayName: null });
    });

    // Scoped to the display-name row: the purchase-date row also says "Not set".
    const row = screen.getByTitle('Edit display name').closest('div') as HTMLElement;
    await waitFor(() => expect(within(row).getByText('Not set')).toBeInTheDocument());
  });

  it('whitespace-only input is treated as clearing (trimmed → null)', async () => {
    mockInitialLoad('Existing');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Existing');

    answerNextSave(async () => makeJsonResponse({ ok: true }));

    fireEvent.click(screen.getByTitle('Edit display name'));
    const input = screen.getByPlaceholderText('Leave blank to clear') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByTitle('Save'));

    await waitFor(() => {
      const patchCall = fetchWithAuthMock.mock.calls.find(
        ([, init]) => init?.method === 'PATCH',
      );
      const body = JSON.parse(String(patchCall?.[1]?.body));
      expect(body).toEqual({ displayName: null });
    });
  });

  it('Cancel reverts to the original value without firing a PATCH', async () => {
    mockInitialLoad('Original');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Original');

    fireEvent.click(screen.getByTitle('Edit display name'));
    const input = screen.getByPlaceholderText('Leave blank to clear') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Discarded edit' } });
    fireEvent.click(screen.getByTitle('Cancel'));

    expect(screen.getByText('Original')).toBeInTheDocument();
    const patchCall = fetchWithAuthMock.mock.calls.find(
      ([, init]) => init?.method === 'PATCH',
    );
    expect(patchCall).toBeUndefined();
  });

  it('surfaces an error toast when the API rejects the save (runAction integration)', async () => {
    mockInitialLoad('Old');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Old');

    answerNextSave(async () =>
      makeJsonResponse({ error: 'Invalid display name' }, false, 400),
    );

    fireEvent.click(screen.getByTitle('Edit display name'));
    const input = screen.getByPlaceholderText('Leave blank to clear') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.click(screen.getByTitle('Save'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Invalid display name' }),
      );
    });
    // The editor should NOT collapse on error — user keeps the chance to fix the value.
    expect(screen.getByPlaceholderText('Leave blank to clear')).toBeInTheDocument();
  });

  it('renders the inline error message at the top of the page (visible even with no custom fields)', async () => {
    mockInitialLoad('Old');
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Old');

    answerNextSave(async () =>
      makeJsonResponse({ error: 'Conflict — name already used' }, false, 409),
    );

    fireEvent.click(screen.getByTitle('Edit display name'));
    fireEvent.change(screen.getByPlaceholderText('Leave blank to clear'), {
      target: { value: 'Dup' },
    });
    fireEvent.click(screen.getByTitle('Save'));

    // The hoisted container should render the message regardless
    // of whether the Custom Fields section is present.
    const alert = await screen.findByTestId('device-info-save-error');
    expect(alert).toHaveTextContent('Conflict — name already used');
  });
});

describe('DeviceInfoTab — watchdog version display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the watchdog version when the watchdog has reported one', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          agentVersion: '0.70.0',
          watchdogVersion: '0.70.1',
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Watchdog Version');
    expect(screen.getByText('0.70.1')).toBeInTheDocument();
    expect(screen.queryByText('Not Installed')).not.toBeInTheDocument();
  });

  it('shows Not Installed when no watchdog version has ever been reported', async () => {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          agentVersion: '0.70.0',
          watchdogVersion: null,
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);

    await screen.findByText('Watchdog Version');
    expect(screen.getByText('Not Installed')).toBeInTheDocument();
  });
});

describe('DeviceInfoTab — helper version display (#6751)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockDevice(helperVersion: string | null) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          agentVersion: '0.70.0',
          watchdogVersion: '0.70.0',
          helperVersion,
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it('shows the helper version the agent reported', async () => {
    mockDevice('0.69.4');

    render(<DeviceInfoTab deviceId={deviceId} />);

    const label = await screen.findByText('Assist version');
    expect(label.parentElement).toHaveTextContent('0.69.4');
  });

  it('shows a dash (not "Not Installed") when no helper version has been reported', async () => {
    // null means "not reported" — an old agent, or the helper is absent — so
    // the row must not claim the helper is uninstalled.
    mockDevice(null);

    render(<DeviceInfoTab deviceId={deviceId} />);

    const label = await screen.findByText('Assist version');
    expect(label.parentElement).toHaveTextContent('—');
    expect(label.parentElement).not.toHaveTextContent('Not Installed');
  });
});

// ---------------------------------------------------------------------------
// runAction adoption on the other two mutating handlers in this file.
// ---------------------------------------------------------------------------

describe('DeviceInfoTab — role + custom-field mutations also use runAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Device Role save fires success toast via runAction', async () => {
    // Initial load with a windows device that supports role editing.
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({
          ...baseDeviceInfoPayload,
          displayName: null,
          deviceRole: 'workstation',
          deviceRoleSource: 'auto',
        });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('TST-LAPTOP-01');

    // PATCH succeeds with 200.
    answerNextSave(async () => makeJsonResponse({ ok: true }));

    const editRoleBtn = screen.getByTitle('Change role');
    fireEvent.click(editRoleBtn);
    // Find the role <select> and pick a non-current value.
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'server' } });
    fireEvent.click(screen.getByTitle('Save'));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'Device role saved' }),
      );
    });
  });
});

describe('DeviceInfoTab — Breeze Assist install issue (#6925)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it('explains a missing helper offer, with the since-date', async () => {
    load({
      helperInstallIssue: 'awaiting_server_offer',
      helperInstallIssueSince: '2026-10-01T00:00:00.000Z',
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('helper-install-issue');
    expect(notice.textContent).toMatch(/not installed/i);
    expect(notice.textContent).toMatch(/has not offered/i);
    expect(notice.textContent).toContain(new Date('2026-10-01T00:00:00.000Z').toLocaleDateString());
  });

  it('explains an abandoned install differently', async () => {
    load({ helperInstallIssue: 'install_abandoned', helperInstallIssueSince: '2026-10-01T00:00:00.000Z' });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('helper-install-issue');
    expect(notice.textContent).toMatch(/failed repeatedly/i);
  });

  it('shows no notice for a healthy device', async () => {
    load({ helperInstallIssue: null, helperInstallIssueSince: null });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('helper-install-issue')).toBeNull();
  });

  // #10183, #10185 (#10190 W01): Assist installed but not run by the agent.
  it.each([
    ['webview2_outdated', /WebView2 Runtime is older than Breeze Assist needs/, 'Unavailable: WebView2 Runtime too old'],
    ['crash_loop', /kept closing right after it started.*6 hours/, 'Unavailable: keeps closing'],
    ['unmanaged_install', /not installed by Breeze.*Deploy is off/, 'Unavailable: not installed by Breeze'],
  ])('explains %s and shows Assist unavailable', async (issue, notice, status) => {
    load({ helperVersion: '0.125.0', helperInstallIssue: issue, helperInstallIssueSince: '2026-10-01T00:00:00.000Z' });
    render(<DeviceInfoTab deviceId={deviceId} />);
    expect((await screen.findByTestId('helper-install-issue')).textContent).toMatch(notice);
    expect(screen.getByTestId('assist-status').textContent).toContain(status);
  });

  it.each([
    [{ helperVersion: '0.125.0', helperInstallIssue: null }, 'Installed'],
    [{ helperVersion: null, helperInstallIssue: null }, 'Not deployed'],
    [{ helperVersion: null, helperInstallIssue: 'awaiting_server_offer' }, 'Unavailable: not installed yet'],
  ])('derives the Breeze Assist row from %j', async (extra, status) => {
    load(extra);
    render(<DeviceInfoTab deviceId={deviceId} />);
    expect((await screen.findByTestId('assist-status')).textContent).toBe(`Breeze Assist${status}`);
  });
});

// #8620 — terminal watchdog-install failure banner. Read-only: the API only
// sends a `watchdogInstall` view for terminal states, and the banner never
// renders the raw error-class token.
describe('DeviceInfoTab — watchdog install banner (#8620)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  const SINCE = '2026-12-20T00:00:00.000Z';

  it('explains a gave_up install with a localized reason, the since-date and the remedy', async () => {
    load({ watchdogInstall: { state: 'gave_up', errorClass: 'signature', since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).toMatch(/could not be installed automatically/i);
    expect(notice.textContent).toMatch(/signature/i);
    expect(notice.textContent).toContain('service install --watchdog');
    expect(notice.textContent).toContain(new Date(SINCE).toLocaleDateString());
    // The raw class token is never rendered.
    expect(notice.textContent).not.toContain('install_cmd');
  });

  it('renders the retry command as inline code, not literal backticks (#8667)', async () => {
    load({ watchdogInstall: { state: 'gave_up', errorClass: 'signature', since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).not.toContain('`');
    const code = notice.querySelector('code');
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe('breeze-agent service install --watchdog');
    expect(notice.textContent).toMatch(/on the host to retry\.$/);
  });

  it('maps an error class through the fixed phrase table, never the raw token', async () => {
    load({ watchdogInstall: { state: 'gave_up', errorClass: 'install_cmd', since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).not.toContain('install_cmd');
    expect(notice.textContent).toMatch(/install command/i);
  });

  it.each([
    'network', 'server', 'policy', 'signature', 'checksum',
    'dev_build', 'unsupported_os', 'install_cmd', 'locked', 'unknown',
  ])('class %s resolves to a real localized phrase (no raw key, no raw token)', async (errorClass) => {
    load({ watchdogInstall: { state: 'gave_up', errorClass, since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).not.toContain('deviceInfoTab.');
    // Only snake_case tokens are distinguishable from the English phrases.
    if (errorClass.includes('_')) expect(notice.textContent).not.toContain(errorClass);
    expect(notice.textContent).toMatch(/\(since .+\): [a-z]/i);
  });

  it('renders a dash, not Invalid Date, when since is null', async () => {
    load({ watchdogInstall: { state: 'gave_up', errorClass: 'network', since: null } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).toContain('—');
    expect(notice.textContent).not.toMatch(/invalid date/i);
  });

  it('falls back to the generic reason for an unknown class', async () => {
    load({ watchdogInstall: { state: 'gave_up', errorClass: 'brand_new_class', since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).not.toContain('brand_new_class');
    expect(notice.textContent).toMatch(/could not be installed automatically/i);
  });

  it('shows a neutral notice for an unsupported host', async () => {
    load({ watchdogInstall: { state: 'unsupported', errorClass: 'unsupported_os', since: SINCE } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const notice = await screen.findByTestId('watchdog-install-issue');
    expect(notice.textContent).toMatch(/not supported/i);
    expect(notice.textContent).not.toContain('unsupported_os');
  });

  it.each([
    ['null', null],
    ['an in-progress state', { state: 'retrying', errorClass: 'network', since: SINCE }],
    ['a deliberate opt-out', { state: 'opted_out', errorClass: null, since: SINCE }],
  ])('renders nothing for %s', async (_label, watchdogInstall) => {
    load({ watchdogInstall });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('watchdog-install-issue')).toBeNull();
  });

  it('renders nothing when the payload has no watchdogInstall key (older API)', async () => {
    load({});
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('watchdog-install-issue')).toBeNull();
  });
});

describe('DeviceInfoTab — log shipping health line (#8609)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  async function renderLoaded() {
    const result = render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    return result;
  }

  it.each([
    ['absent', {}],
    ['null', { logShipping: null }],
    ['unknown', { logShipping: { state: 'unknown', failingSince: null, lastError: null } }],
  ])('renders nothing when logShipping is %s (dormant until agents report)', async (_n, extra) => {
    load(extra);
    await renderLoaded();
    expect(screen.queryByTestId('log-shipping-health')).toBeNull();
    expect(screen.queryByText('Log shipping')).toBeNull();
  });

  it('shows a healthy chip', async () => {
    load({ logShipping: { state: 'healthy', failingSince: null, lastError: null } });
    await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.textContent).toBe('Healthy');
    expect(chip.getAttribute('data-state')).toBe('healthy');
  });

  it('shows a quiet chip', async () => {
    load({ logShipping: { state: 'quiet', failingSince: null, lastError: null } });
    await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.textContent).toBe('Quiet');
    expect(chip.getAttribute('title')).toMatch(/no recent upload attempts/i);
  });

  it('shows failing with since-date and the localized reason in the tooltip', async () => {
    load({
      logShipping: { state: 'failing', failingSince: '2026-10-01T00:00:00.000Z', lastError: 'connection refused' },
    });
    await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.textContent).toBe('Failing');
    const title = chip.getAttribute('title') ?? '';
    expect(title).toContain(new Date('2026-10-01T00:00:00.000Z').toLocaleDateString());
    expect(title).toMatch(/connection was refused/i);
    expect(title).not.toContain('connection refused');
  });

  it('renders the status code for an http reason', async () => {
    load({ logShipping: { state: 'failing', failingSince: '2026-10-01T00:00:00.000Z', lastError: 'http 503' } });
    await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.getAttribute('title')).toContain('HTTP 503');
    expect(chip.getAttribute('title')).not.toContain('http 503');
  });

  it('never renders raw text for an unrecognized lastError', async () => {
    load({
      logShipping: {
        state: 'failing',
        failingSince: '2026-10-01T00:00:00.000Z',
        lastError: 'dial tcp 10.1.2.3:443: <script>boom</script>',
      },
    });
    const { container } = await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.getAttribute('title')).toMatch(/unspecified/i);
    expect(container.innerHTML).not.toContain('10.1.2.3');
    expect(container.innerHTML).not.toContain('boom');
  });

  it.each([
    ['timeout', /request timed out/i],
    ['dns', /could not be resolved/i],
    ['connection refused', /connection was refused/i],
    ['tls', /secure connection failed/i],
    ['auth rejected', /rejected the agent credentials/i],
    ['url unresolved', /address could not be determined/i],
    ['other', /another upload error/i],
  ])('maps lastError %s to its own localized reason', async (raw, expected) => {
    load({ logShipping: { state: 'failing', failingSince: '2026-10-01T00:00:00.000Z', lastError: raw } });
    await renderLoaded();
    const title = (await screen.findByTestId('log-shipping-health')).getAttribute('title') ?? '';
    expect(title).toMatch(expected);
    expect(title).not.toMatch(new RegExp(`Reason: ${raw}`, 'i'));
    expect(title).not.toMatch(/unspecified/i);
  });

  it.each(['http 5xx', 'http 99999', 'http 50', 'http 503 ', 'HTTP 503', 'http 503\nx'])(
    'falls back to unspecified for malformed http reason %j',
    async (raw) => {
      load({ logShipping: { state: 'failing', failingSince: '2026-10-01T00:00:00.000Z', lastError: raw } });
      await renderLoaded();
      const title = (await screen.findByTestId('log-shipping-health')).getAttribute('title') ?? '';
      expect(title).toMatch(/unspecified/i);
    },
  );

  it('shows a dash instead of "Invalid Date" for a malformed failingSince', async () => {
    load({ logShipping: { state: 'failing', failingSince: 'garbage', lastError: 'timeout' } });
    await renderLoaded();
    const title = (await screen.findByTestId('log-shipping-health')).getAttribute('title') ?? '';
    expect(title).not.toContain('Invalid Date');
    expect(title).toContain('since —');
  });

  it('falls back to unspecified when failing with no lastError', async () => {
    load({ logShipping: { state: 'failing', failingSince: null, lastError: null } });
    await renderLoaded();
    const chip = await screen.findByTestId('log-shipping-health');
    expect(chip.getAttribute('title')).toMatch(/unspecified/i);
  });
});

describe('DeviceInfoTab — logs not arriving after a level raise (#8612)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it.each([
    ['absent', {}],
    ['null', { logsNotArriving: null }],
  ])('renders nothing when logsNotArriving is %s', async (_n, extra) => {
    load({ logShipping: { state: 'healthy', failingSince: null, lastError: null }, ...extra });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('logs-not-arriving')).toBeNull();
  });

  it('shows a neutral observational line with the raise time', async () => {
    const since = '2026-10-13T11:50:00.000Z';
    load({
      logShipping: { state: 'healthy', failingSince: null, lastError: null },
      logsNotArriving: { since },
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const line = await screen.findByTestId('logs-not-arriving');
    expect(line.textContent).toMatch(/No logs received since the log level was raised/);
    expect(line.textContent).not.toMatch(/fail|error|broken/i);
    expect(line.textContent).toContain('2026');
  });
});

// #8868 — control-plane block notice. The API sends a derived
// `controlPlaneBlock` view; locationHost / certIssuer come from whatever
// answered on the device's network, so they render as escaped plain text only.
describe('DeviceInfoTab — control-plane block notice (#8868)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(controlPlaneBlock: Record<string, unknown> | null) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, controlPlaneBlock });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  const ACTIVE = {
    state: 'active',
    kind: 'web_filter',
    host: 'cp.example',
    firstSeenAt: '2026-10-18T09:00:00.000Z',
    lastSeenAt: '2026-10-18T09:03:00.000Z',
    httpStatus: 302,
    locationHost: 'warn.filter-a.example',
    reachableViaEch: false,
  };

  async function notice() {
    render(<DeviceInfoTab deviceId={deviceId} />);
    return screen.findByTestId('control-plane-block-notice');
  }

  function expectHowToFix(el: HTMLElement) {
    const link = el.querySelector('a');
    expect(link?.textContent).toBe('How to fix');
    expect(link?.getAttribute('href')).toBe(
      'https://docs.breezermm.com/agents/advanced-install/#blocked-by-a-network-filter',
    );
  }

  it('web_filter: title, the filter host as text, and the how-to-fix link', async () => {
    load(ACTIVE);
    const el = await notice();
    expect(el.textContent).toContain('Blocked by a network filter');
    expect(el.textContent).toContain('answering in place of the Breeze server (warn.filter-a.example)');
    expect(el.textContent).not.toContain('deviceInfoTab.');
    expectHowToFix(el);
    // The filter host is never a link.
    expect(el.querySelectorAll('a')).toHaveLength(1);
  });

  it('web_filter without a Location host interpolates "no detail"', async () => {
    load({ ...ACTIVE, locationHost: undefined });
    const el = await notice();
    expect(el.textContent).toContain('(no detail)');
  });

  it('captive_portal renders its own copy under the filter title', async () => {
    load({ ...ACTIVE, kind: 'captive_portal', httpStatus: 511, locationHost: undefined });
    const el = await notice();
    expect(el.textContent).toContain('sign-in (captive portal) page');
    expect(el.textContent).toContain('Blocked by a network filter');
    expectHowToFix(el);
  });

  it('plaintext_unknown renders its own copy', async () => {
    load({ ...ACTIVE, kind: 'plaintext_unknown', httpStatus: undefined, locationHost: undefined });
    const el = await notice();
    expect(el.textContent).toContain('answered the Breeze connection with plain HTTP instead of TLS');
  });

  it('untrusted_certificate uses its own title and names the issuer as text', async () => {
    load({ ...ACTIVE, kind: 'untrusted_certificate', httpStatus: undefined, locationHost: undefined, certIssuer: 'Example Inspect CA' });
    const el = await notice();
    expect(el.textContent).toContain('Server certificate not trusted');
    expect(el.textContent).not.toContain('Blocked by a network filter');
    expect(el.textContent).toContain('(issued by Example Inspect CA)');
    expect(el.textContent).toContain('Breeze will not bypass it.');
    expectHowToFix(el);
  });

  it('renders markup in the filter host as literal text', async () => {
    const payload = '<img src=x onerror=alert(1)>';
    load({ ...ACTIVE, locationHost: payload });
    const el = await notice();
    expect(el.textContent).toContain(payload);
    expect(el.querySelector('img')).toBeNull();
  });

  it('renders markup in the certificate issuer as literal text', async () => {
    load({ ...ACTIVE, kind: 'untrusted_certificate', locationHost: undefined, certIssuer: '<b>Evil</b> CA' });
    const cert = await notice();
    expect(cert.textContent).toContain('<b>Evil</b> CA');
    expect(cert.querySelector('b')).toBeNull();
  });

  it('active and reachable via ECH says so', async () => {
    load({ ...ACTIVE, reachableViaEch: true });
    const el = await notice();
    expect(el.textContent).toContain('Currently reachable via Encrypted Client Hello.');
  });

  it('active without ECH does not claim ECH', async () => {
    load(ACTIVE);
    const el = await notice();
    expect(el.textContent).not.toContain('Encrypted Client Hello');
  });

  it('cleared shows the blocked window and not the ECH line', async () => {
    load({ ...ACTIVE, state: 'cleared', clearedAt: '2026-10-18T11:00:00.000Z', reachableViaEch: true });
    const el = await notice();
    expect(el.textContent).toMatch(/Was blocked from .+ to .+\./);
    expect(el.textContent).not.toContain('Encrypted Client Hello');
    expect(el.textContent).not.toContain('answering in place of');
  });

  it('last_known (device stopped reporting) says when it was last reported, muted, without the ECH line', async () => {
    load({ ...ACTIVE, state: 'last_known', lastReportedAt: '2026-10-18T09:05:00.000Z', reachableViaEch: true });
    const el = await notice();
    expect(el.getAttribute('data-state')).toBe('last_known');
    expect(el.textContent).toContain('Blocked by a network filter');
    expect(el.textContent).toContain('answering in place of the Breeze server (warn.filter-a.example)');
    expect(el.textContent).toMatch(/Last reported .+\. The device has not reported since, so this may no longer apply\./);
    expect(el.textContent).not.toContain('Encrypted Client Hello');
    expect(el.textContent).not.toContain('deviceInfoTab.');
    expect(el.className).toContain('text-muted-foreground');
    expectHowToFix(el);
  });

  it('active carries data-state="active"', async () => {
    load(ACTIVE);
    const el = await notice();
    expect(el.getAttribute('data-state')).toBe('active');
    expect(el.textContent).not.toContain('has not reported since');
  });

  it('null renders nothing', async () => {
    load(null);
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('control-plane-block-notice')).toBeNull();
  });

  it('an unknown kind from a newer API renders nothing', async () => {
    load({ ...ACTIVE, kind: 'brand_new_kind' });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('control-plane-block-notice')).toBeNull();
  });
});

// #12729 — plaintext server connection notice. The API sends
// `plaintextServerConnection: { observedAt } | null`.
describe('DeviceInfoTab — plaintext server connection notice (#12729)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function load(extra: Record<string, unknown>) {
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `/devices/${deviceId}` && method === 'GET') {
        return makeJsonResponse({ ...baseDeviceInfoPayload, ...extra });
      }
      if (url === '/custom-fields') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  }

  it('renders the warning with title and a docs link when the field is set', async () => {
    load({ plaintextServerConnection: { observedAt: '2026-11-20T10:00:00Z' } });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const el = await screen.findByTestId('plaintext-server-connection-notice');
    expect(el.getAttribute('role')).toBe('status');
    expect(el.textContent).toContain('Agent connection is not encrypted');
    const link = el.querySelector('a');
    expect(link?.getAttribute('href')).toMatch(/\/agents\/installation\/#configuration-file$/);
  });

  it('renders nothing when the field is null', async () => {
    load({ plaintextServerConnection: null });
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('plaintext-server-connection-notice')).toBeNull();
  });

  it('renders nothing when the field is absent', async () => {
    load({});
    render(<DeviceInfoTab deviceId={deviceId} />);
    await screen.findByText('Operating System');
    expect(screen.queryByTestId('plaintext-server-connection-notice')).toBeNull();
  });
});

describe('DeviceInfoTab — a custom field value the definition refuses', () => {
  it('names the field and the rule that was broken', async () => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/custom-fields') {
        return makeJsonResponse({
          data: [{ id: 'f1', name: 'Asset Tag', fieldKey: 'asset_tag', type: 'text', options: { minLength: 5 }, required: false, defaultValue: null, deviceTypes: null }],
        });
      }
      if (url === `/devices/${deviceId}` && init?.method === 'PATCH') {
        return makeJsonResponse(
          { error: 'invalid', code: 'INVALID_CUSTOM_FIELD_VALUE', fields: [{ fieldKey: 'asset_tag', reason: 'too_short' }] },
          false,
          400,
        );
      }
      if (url === `/devices/${deviceId}`) return makeJsonResponse({ ...baseDeviceInfoPayload, customFields: { asset_tag: 'A-100' } });
      return makeJsonResponse({}, false, 404);
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    const value = await screen.findByTestId('device-custom-field-value-asset_tag');
    fireEvent.click(value.parentElement!.querySelector('button')!);
    fireEvent.change(screen.getByDisplayValue('A-100'), { target: { value: 'A' } });
    fireEvent.click(screen.getByTitle('Save'));
    const message = '“Asset Tag” is too short: the minimum length is 5.';
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message }));
  });
});

describe('DeviceInfoTab — custom fields of the device\'s organization', () => {
  const field = (id: string, name: string, orgId: string | null) => ({
    id, name, orgId, partnerId: orgId ? null : 'partner-1', fieldKey: id, type: 'text', options: null,
    required: false, defaultValue: null, deviceTypes: null,
  });
  let fieldsAnswer: () => Response;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/devices/${deviceId}`) return makeJsonResponse({ ...baseDeviceInfoPayload, orgId: 'org-device' });
      if (url === '/custom-fields') return fieldsAnswer();
      return makeJsonResponse({}, false, 404);
    });
  });

  it('offers the fields of all organizations and of its own, not those of another one', async () => {
    fieldsAnswer = () => makeJsonResponse({
      data: [field('shared', 'Asset owner', null), field('own', 'Door code', 'org-device'), field('other', 'Vault code', 'org-other')],
    });
    render(<DeviceInfoTab deviceId={deviceId} />);
    expect(await screen.findByText('Asset owner')).toBeInTheDocument();
    expect(screen.getByText('Door code')).toBeInTheDocument();
    expect(screen.queryByText('Vault code')).toBeNull();
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/custom-fields', { orgIdOverride: 'org-device' });
  });

  it('says that the fields could not be read and reads them again', async () => {
    fieldsAnswer = () => makeJsonResponse({}, false, 500);
    render(<DeviceInfoTab deviceId={deviceId} />);
    const failed = await screen.findByTestId('device-custom-fields-error');
    expect(failed).toHaveTextContent('The custom fields could not be loaded');
    fieldsAnswer = () => makeJsonResponse({ data: [field('shared', 'Asset owner', null)] });
    fireEvent.click(within(failed).getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Asset owner')).toBeInTheDocument();
    expect(screen.queryByTestId('device-custom-fields-error')).toBeNull();
  });
});
