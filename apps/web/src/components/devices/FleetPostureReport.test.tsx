import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import FleetPostureReport from './FleetPostureReport';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) =>
    selector({
      organizations: [
        { id: 'org-1', name: 'Acme Corp' },
        { id: 'org-2', name: 'Globex' },
      ],
      currentOrgId: null,
    }),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const emptyTotals = {
  totalDevices: 0,
  neverScanned: 0,
  stale: 0,
  scannedNoneDetected: 0,
  detectedDevices: 0,
  freshDetectedDevices: 0,
};

function summaryPayload(overrides?: { orgs?: unknown[]; totals?: Partial<typeof emptyTotals> }) {
  return {
    data: {
      category: 'rmm',
      stalenessDays: 7,
      totals: { ...emptyTotals, ...(overrides?.totals ?? {}) },
      orgs: overrides?.orgs ?? [],
    },
  };
}

const raEmpty = {
  data: { category: 'remoteAccess', stalenessDays: 7, totals: { ...emptyTotals }, orgs: [] },
};

function mockSummaries(main: unknown, remoteAccess: unknown = raEmpty) {
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url.includes('category=remoteAccess')) return makeJsonResponse(remoteAccess);
    if (url.includes('/management-posture/summary')) return makeJsonResponse(main);
    throw new Error(`unexpected fetch ${url}`);
  });
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  window.location.hash = '';
});

describe('FleetPostureReport', () => {
  it('renders per-org detections with coverage denominators and fresh counts', async () => {
    mockSummaries(
      summaryPayload({
        totals: {
          totalDevices: 10, neverScanned: 2, stale: 1,
          scannedNoneDetected: 4, detectedDevices: 3, freshDetectedDevices: 2,
        },
        orgs: [
          {
            orgId: 'org-1', totalDevices: 10, neverScanned: 2, stale: 1,
            scannedNoneDetected: 4, detectedDevices: 3, freshDetectedDevices: 2,
            products: [
              { product: 'Datto RMM', status: 'active', deviceCount: 3, freshDeviceCount: 2 },
            ],
          },
        ],
      })
    );

    render(<FleetPostureReport />);

    await waitFor(() => {
      expect(screen.getByTestId('posture-org-section')).toBeTruthy();
    });

    // Org resolved to its name, product row present with the fresh-of-total
    // annotation (never a bare count).
    expect(screen.getByText('Acme Corp')).toBeTruthy();
    expect(screen.getByText('Datto RMM')).toBeTruthy();
    expect(screen.getAllByText(/2[^0-9]+3/).length).toBeGreaterThan(0);

    // Progress chips PARTITION the fleet from the fresh counts: stale-clean
    // devices must NOT read as "verified clean". both=freshDetected(2),
    // breezeOnly = 10 total - 2 never - 1 stale - 2 freshDetected = 5,
    // unknown = never+stale = 3; 2+5+3 == 10.
    expect(screen.getByTestId('posture-progress-both').textContent).toContain('2');
    expect(screen.getByTestId('posture-progress-breeze-only').textContent).toContain('5');
    expect(screen.getByTestId('posture-progress-unknown').textContent).toContain('3');

    // Both summary requests went to the new aggregate endpoint.
    const urls = fetchWithAuthMock.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.includes('/devices/management-posture/summary?category=rmm&stalenessDays=7'))).toBe(true);
    expect(urls.some((u) => u.includes('category=remoteAccess'))).toBe(true);
  });

  it('never renders a bare zero: shows the unknown-devices caveat when detections are 0 but scans are missing/stale', async () => {
    mockSummaries(
      summaryPayload({
        totals: {
          totalDevices: 12, neverScanned: 5, stale: 7,
          scannedNoneDetected: 0, detectedDevices: 0, freshDetectedDevices: 0,
        },
        orgs: [
          {
            orgId: 'org-1', totalDevices: 12, neverScanned: 5, stale: 7,
            scannedNoneDetected: 0, detectedDevices: 0, freshDetectedDevices: 0,
            products: [],
          },
        ],
      })
    );

    render(<FleetPostureReport />);

    await waitFor(() => {
      expect(screen.getByTestId('posture-zero-caveat')).toBeTruthy();
    });
    expect(screen.getByTestId('posture-zero-caveat').textContent).toContain('12');
  });

  it('calls out orphaned remote-access agents as a security finding', async () => {
    mockSummaries(
      summaryPayload(),
      {
        data: {
          category: 'remoteAccess',
          stalenessDays: 7,
          totals: { ...emptyTotals, totalDevices: 4, detectedDevices: 1, freshDetectedDevices: 1 },
          orgs: [
            {
              orgId: 'org-2', totalDevices: 4, neverScanned: 0, stale: 0,
              scannedNoneDetected: 3, detectedDevices: 1, freshDetectedDevices: 1,
              products: [
                { product: 'ScreenConnect', status: 'active', deviceCount: 1, freshDeviceCount: 1 },
              ],
            },
          ],
        },
      }
    );

    render(<FleetPostureReport />);

    await waitFor(() => {
      expect(screen.getByTestId('posture-orphan-callout')).toBeTruthy();
    });
    const callout = screen.getByTestId('posture-orphan-callout');
    expect(callout.textContent).toContain('ScreenConnect');
    expect(callout.textContent).toContain('Globex');
  });

  // The drill-down behind a count is the shared device list: FleetPostureReport.list.test.tsx.

  it('keeps the main report when the best-effort remote-access fetch rejects, with an explicit unavailable note', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.includes('category=remoteAccess')) throw new Error('network down');
      return makeJsonResponse(
        summaryPayload({
          totals: { totalDevices: 2 },
          orgs: [
            {
              orgId: 'org-1', totalDevices: 2, neverScanned: 0, stale: 0,
              scannedNoneDetected: 2, detectedDevices: 0, freshDetectedDevices: 0,
              products: [],
            },
          ],
        })
      );
    });

    render(<FleetPostureReport />);

    await waitFor(() => {
      expect(screen.getByTestId('posture-org-section')).toBeTruthy();
    });
    // Main report rendered; missing security findings surfaced, not silent.
    expect(screen.getByTestId('posture-orphan-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('posture-orphan-callout')).toBeNull();
  });

  it('shows a friendly error with retry when the summary request fails', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false));

    render(<FleetPostureReport />);

    await waitFor(() => {
      expect(screen.getByText(/retry/i)).toBeTruthy();
    });
  });
});

describe('FleetPostureReport across an organization switch (#14316)', () => {
  it('keeps the category tab and drops the drill-down keys of the old organization', () => {
    mockSummaries(summaryPayload());
    window.location.hash = '#backup&posture.sort=name&posture.page=3';
    const { unmount } = render(<FleetPostureReport />);
    expect(orgSwitchKeptHash()).toBe('backup');
    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('keeps nothing when the hash names no known category', () => {
    mockSummaries(summaryPayload());
    window.location.hash = '#posture.page=3';
    render(<FleetPostureReport />);
    expect(orgSwitchKeptHash()).toBeNull();
  });
});
