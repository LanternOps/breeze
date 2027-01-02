import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { i18n, loadLocale } from '../../lib/i18n';
import { downloadBlob } from '../../lib/downloadBlob';
import FleetPostureReport from './FleetPostureReport';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';

const session = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: session.scope }))}.x` } }),
}));

vi.mock('../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));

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
  session.scope = 'partner';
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

  it('says that remote-access agents were found, never that they are orphaned: no check of the parent tool is made (F2)', async () => {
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
    fireEvent.click(screen.getByTestId('posture-orphan-product'));
    expect(callout.textContent).toContain('Globex');
    expect(callout.textContent).toContain('Remote-access agents found');
    expect(callout.textContent).toContain('does not check whether the RMM');
    expect(callout.textContent).not.toMatch(/orphan/i);
  });

  it('keeps the opened products of the remote-access box over a Refresh', async () => {
    const org = (product: string) => ({
      orgId: 'org-1', totalDevices: 1, neverScanned: 0, stale: 0, scannedNoneDetected: 0, detectedDevices: 1, freshDetectedDevices: 1,
      products: [{ product, status: 'active', deviceCount: 1, freshDeviceCount: 1 }],
    });
    mockSummaries(summaryPayload({ orgs: [org('ScreenConnect')] }), { data: { ...raEmpty.data, orgs: [org('Splashtop')] } });
    render(<FleetPostureReport />);
    const open = () => screen.getAllByTestId('posture-orphan-product').map((button) => button.getAttribute('aria-expanded'));
    fireEvent.click((await screen.findAllByTestId('posture-orphan-product'))[1]!);
    expect(open()).toEqual(['false', 'true']);

    const reads = fetchWithAuthMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('posture-refresh'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(reads));
    await screen.findByTestId('posture-orphan-callout');
    expect(open()).toEqual(['false', 'true']);
  });

  // The agent files ScreenConnect under RMM (agent/internal/mgmtdetect/signatures.go),
  // Splashtop under remote access: the box reads both.
  const found = (category: string, product: string) => ({
    data: {
      category, stalenessDays: 7, totals: { ...emptyTotals, totalDevices: 4, detectedDevices: 1, freshDetectedDevices: 1 },
      orgs: [{
        orgId: 'org-2', totalDevices: 4, neverScanned: 0, stale: 0, scannedNoneDetected: 3, detectedDevices: 1, freshDetectedDevices: 1,
        products: [{ product, status: 'active', deviceCount: 1, freshDeviceCount: 1 }],
      }],
    },
  });
  const byCategory = (answers: Record<string, unknown>) => fetchWithAuthMock.mockImplementation(async (url: string) => {
    const answer = answers[new URL(url, 'https://x.example.com').searchParams.get('category')!];
    if (answer === undefined) throw new Error('network down');
    return makeJsonResponse(answer);
  });

  it.each([['rmm', 2], ['mdm', 3]])('finds ScreenConnect, which the agent reports as an RMM, on the %s view', async (category, requests) => {
    window.location.hash = `#${category}`;
    byCategory({ mdm: summaryPayload(), rmm: found('rmm', 'ScreenConnect'), remoteAccess: found('remoteAccess', 'Splashtop') });
    render(<FleetPostureReport />);
    const callout = await screen.findByTestId('posture-orphan-callout');
    expect(callout).toHaveTextContent('ScreenConnect');
    expect(callout).toHaveTextContent('Splashtop');
    // The page starts on the RMM view and then reads the address: count from the view asked for.
    const urls = fetchWithAuthMock.mock.calls.map(([url]) => String(url));
    const first = urls.findIndex((url) => url.includes(`category=${category}`));
    expect(urls.slice(first)).toHaveLength(requests as number);
  });

  it('shows what one answer holds and says that the other is missing', async () => {
    window.location.hash = '#mdm';
    byCategory({ mdm: summaryPayload(), remoteAccess: found('remoteAccess', 'Splashtop') });
    render(<FleetPostureReport />);
    expect(await screen.findByTestId('posture-orphan-callout')).toHaveTextContent('Splashtop');
    expect(screen.getByText('Remote-access security findings could not be loaded for this view.')).toBeInTheDocument();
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

  it('says in the language of the page that the report could not be loaded', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      fetchWithAuthMock.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<FleetPostureReport />);
      const error = await screen.findByTestId('posture-error');
      expect(error).toHaveTextContent('Der Statusbericht konnte nicht geladen werden');
      expect(error).toHaveTextContent('Erneut versuchen');
      expect(error).not.toHaveTextContent(/fetch|connect|server/i);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('offers no retry to a person who may not read it', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 403));
    render(<FleetPostureReport />);
    expect(await screen.findByTestId('posture-error')).toHaveTextContent('Access denied');
    expect(within(screen.getByTestId('posture-error')).queryByRole('button')).toBeNull();
  });
});

describe('words per category (F1)', () => {
  const ORG = {
    orgId: 'org-1', totalDevices: 10, neverScanned: 0, stale: 0,
    scannedNoneDetected: 7, detectedDevices: 3, freshDetectedDevices: 3, products: [],
  };
  const open = async (category: string, org = ORG) => {
    window.location.hash = `#${category}`;
    const main = summaryPayload({ totals: org, orgs: [org] });
    mockSummaries({ data: { ...main.data, category } }, category === 'remoteAccess' ? { data: { ...main.data, category } } : raEmpty);
    render(<FleetPostureReport />);
    await screen.findByTestId('posture-org-section');
  };

  it.each(['rmm', 'remoteAccess', 'patchManagement'])('%s, where Breeze does the same job, speaks of a competing product and a move', async (category) => {
    await open(category);
    expect(screen.getByTestId('posture-total-detected')).toHaveTextContent('Competing product detected');
    expect(screen.getByTestId('posture-progress-both')).toHaveTextContent('3 running both');
    expect(screen.getByTestId('posture-progress-breeze-only')).toHaveTextContent('7 Breeze-only');
    expect(screen.getByTestId('posture-total-none-detected').className).not.toContain('amber');
  });

  it.each(['mdm', 'policyEngine', 'identityMfa', 'siem', 'dnsFiltering', 'zeroTrustVpn'])('%s speaks of detected and none detected', async (category) => {
    await open(category);
    const report = screen.getByTestId('fleet-posture-report');
    expect(screen.getByTestId('posture-total-detected')).toHaveTextContent('Product detected');
    expect(screen.getByTestId('posture-progress-both')).toHaveTextContent('3 with a product detected');
    expect(screen.getByTestId('posture-progress-breeze-only')).toHaveTextContent('7 with none detected');
    expect(report.textContent).not.toMatch(/compet|migration|verified clean/i);
    expect(screen.getByTestId('posture-total-none-detected').className).not.toContain('amber');
  });

  it.each([
    ['rmm', 'before uninstalling anything'],
    ['backup', 'Breeze does not know yet what these devices run'],
    ['siem', 'Breeze does not know yet what these devices run'],
  ])('%s: never scanned speaks of uninstalling only where a move is meant', async (category, words) => {
    await open(category, { ...ORG, neverScanned: 4 });
    const card = screen.getByTestId('posture-total-never-scanned');
    expect(card).toHaveTextContent(words);
    expect(/uninstall/.test(card.textContent!)).toBe(category === 'rmm');
  });

  it.each(['endpointSecurity', 'backup'])('%s: none detected is a warning, not good news', async (category) => {
    await open(category);
    const report = screen.getByTestId('fleet-posture-report');
    expect(report.textContent).not.toMatch(/compet|migration|verified clean/i);
    expect(screen.getByTestId('posture-total-none-detected').className).toContain('amber');
    expect(screen.getByTestId('posture-total-none-detected')).toHaveTextContent('Check that these devices are covered');
    expect(screen.getByTestId('posture-progress-breeze-only').className).toContain('amber');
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

  it('keeps the window too, never the opened product of the old organization', () => {
    mockSummaries(summaryPayload());
    window.location.hash = '#backup&window=30&open=org-1,Datto%20RMM,active&posture.page=3';
    render(<FleetPostureReport />);
    expect(orgSwitchKeptHash()).toBe('backup&window=30');
  });

  it('keeps nothing when the hash names no known category', () => {
    mockSummaries(summaryPayload());
    window.location.hash = '#posture.page=3';
    render(<FleetPostureReport />);
    expect(orgSwitchKeptHash()).toBeNull();
  });
});

describe('FleetPostureReport names, export and language', () => {
  it('links the organization of each section and of each remote-access finding', async () => {
    const org = (products: unknown[]) => ({ orgId: 'org-1', ...emptyTotals, totalDevices: 3, detectedDevices: 1, products });
    mockSummaries(
      summaryPayload({ orgs: [org([])] }),
      { data: { ...raEmpty.data, orgs: [org([{ product: 'Splashtop', status: 'active', deviceCount: 1, freshDeviceCount: 1 }])] } },
    );
    render(<FleetPostureReport />);
    const section = await screen.findByTestId('posture-org-section');
    expect(within(section).getByRole('link', { name: 'Acme Corp' })).toHaveAttribute('href', '/organizations/org-1');
    fireEvent.click(screen.getByTestId('posture-orphan-product'));
    expect(within(screen.getByTestId('posture-orphan-callout')).getByRole('link', { name: 'Acme Corp' }))
      .toHaveAttribute('href', '/organizations/org-1');
  });

  it('names the organization without a link for an organization user, who may not open its record', async () => {
    session.scope = 'organization';
    mockSummaries(summaryPayload({ orgs: [{ orgId: 'org-1', ...emptyTotals, totalDevices: 3, products: [] }] }));
    render(<FleetPostureReport />);
    const section = await screen.findByTestId('posture-org-section');
    expect(within(section).getByText('Acme Corp')).toBeInTheDocument();
    expect(within(section).queryByRole('link', { name: 'Acme Corp' })).toBeNull();
  });

  it('says why Export cannot be used while there is no report', async () => {
    let fail!: (reason: Error) => void;
    fetchWithAuthMock.mockImplementation((url: string) => (url.includes('category=remoteAccess')
      ? Promise.resolve(makeJsonResponse(raEmpty))
      : new Promise<Response>((_resolve, reject) => { fail = reject; })));
    render(<FleetPostureReport />);
    const button = screen.getByTestId('posture-export-csv');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'The report is still loading.');
    fail(new Error('boom'));
    await waitFor(() => expect(button).toHaveAttribute('title', 'There is no report to export. Load it again first.'));
    expect(button).toBeDisabled();
  });

  describe('in German', () => {
    beforeEach(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
    afterEach(async () => { await i18n.changeLanguage('en'); });

    it('names the categories and writes the file in the language of the page', async () => {
      const blobs: Blob[] = [];
      vi.mocked(downloadBlob).mockImplementation((blob) => { blobs.push(blob); });
      mockSummaries(summaryPayload({
        orgs: [{ orgId: 'org-1', ...emptyTotals, totalDevices: 3, products: [{ product: 'NinjaOne', status: 'installed', deviceCount: 2, freshDeviceCount: 1 }] }],
      }));
      render(<FleetPostureReport />);
      await screen.findByTestId('posture-org-section');
      expect(screen.getByRole('option', { name: 'Fernzugriff' })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Remote Access' })).toBeNull();
      fireEvent.click(screen.getByTestId('posture-export-csv'));
      const csv = await blobs[0]!.text();
      expect(csv).toContain('Organisation');
      expect(csv).toContain('Erkennungsstatus');
      expect(csv).toContain('Installiert');
      expect(csv).not.toMatch(/Organization|Detection status|Total devices|Never scanned|installed/);
    });
  });
});
