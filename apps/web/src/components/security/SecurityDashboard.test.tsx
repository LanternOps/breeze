import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';

const { fetchWithAuth } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn()
}));

vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ width }: { width?: number | string }) => <div data-testid="chart-box" data-width={width} />,
}));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn()
}));

vi.mock('../../lib/featureFlags', () => ({
  ENABLE_EDR_INTEGRATIONS: false
}));

import { act, fireEvent } from '@testing-library/react';
import { useOrgStore } from '@/stores/orgStore';
import SecurityDashboard from './SecurityDashboard';
import { ANTIVIRUS_TILES } from './antivirusDeviceList';
import { ENCRYPTION_TILES } from './EncryptionPage';
import { FIREWALL_TILES } from './FirewallPage';
import { PASSWORD_POLICY_TILES } from './PasswordPolicyPage';
import { RECOMMENDATIONS_LINK, recommendationFilterSupports, recommendationParams } from './recommendationFilter';
import { parseListHash } from '../shared/list/useListHashState';
import { MAX_LIST_COUNTS } from '@breeze/shared';

// fetchJson in the component reads response.text(), not json().
function ok(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(body),
    json: async () => body
  } as Response;
}

const overviewPayload = {
  securityScore: 62,
  antivirus: { protected: 40, unprotected: 3 },
  firewall: { enabled: 38, disabled: 5 },
  encryption: { bitlockerEnabled: 20, filevaultEnabled: 10, total: 43 },
  passwordPolicyCompliance: 53,
  passwordPolicy: { total: 48, compliant: 18, nonCompliant: 16, unknown: 2, notReported: 12, compliancePercent: 53 },
  adminAccountAudit: {
    defaultAccounts: 1,
    weakAccounts: 2,
    deviceCount: 5,
    devices: [
      { id: 'dev-1', name: 'FIN-WS-014', issue: 'default_account' },
      { id: 'dev-2', name: 'FIN-WS-015', issue: 'weak_password' },
      { id: 'dev-3', name: 'FIN-WS-016', issue: 'weak_password' },
      { id: 'dev-4', name: 'FIN-WS-017', issue: 'weak_password' },
      { id: 'dev-5', name: 'FIN-WS-018', issue: 'stale_account' }
    ]
  },
  recommendations: [],
  trend: []
};

// GET /vulnerabilities/stats — the CVE findings summary the linked page uses.
const threatsPayload = {
  openBySeverity: { critical: 2, high: 7, medium: 11, low: 3 },
  totalFindings: 40
};

const emptyOverviewPayload = {
  securityScore: 0,
  antivirus: { protected: 0, unprotected: 0 },
  firewall: { enabled: 0, disabled: 0 },
  encryption: { bitlockerEnabled: 0, filevaultEnabled: 0, total: 0 },
  passwordPolicyCompliance: null,
  passwordPolicy: { total: 0, compliant: 0, nonCompliant: 0, unknown: 0, notReported: 0, compliancePercent: null },
  adminAccountAudit: { defaultAccounts: 0, weakAccounts: 0, deviceCount: 0, devices: [] },
  recommendations: [],
  trend: []
};

const emptyThreatsPayload = {
  openBySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
  totalFindings: 0
};

function routeSecurity(overview: unknown, threats: unknown) {
  fetchWithAuth.mockImplementation((url: string, init?: { body?: string }) => {
    if (url.startsWith('/security/dashboard')) {
      return overview instanceof Error
        ? Promise.reject(overview)
        : Promise.resolve(ok(overview));
    }
    if (url.startsWith('/vulnerabilities/stats')) {
      return threats instanceof Error
        ? Promise.reject(threats)
        : Promise.resolve(ok(threats));
    }
    if (url === '/devices/query/counts') return Promise.resolve(ok({ counts: countsOf(init) }));
    return Promise.resolve(ok({}));
  });
}

// POST /devices/query/counts, by what each card counts. Ten devices have the agent
// and two of them never reported; the encryption card counts every method, Linux too.
const encryptionCounts = { encrypted: 31, partial: 4, unencrypted: 5, unknown: 0, notReported: 3 };
const antivirusCounts = { protected: 6, unprotected: 1, unknown: 1, notReported: 2 };
const firewallCounts = { enabled: 4, disabled: 4, unknown: 0, notReported: 2 };
type Counts = Record<string, number>;
let deviceCounts: { antivirus: Counts; firewall: Counts; encryption: Counts };
type Asked = { key: string; filter: { conditions: Array<{ field: string; value: unknown }> } };
const askedCounts = (init?: { body?: string }) => (JSON.parse(init?.body ?? '{"counts":[]}') as { counts: Asked[] }).counts;
/** As the server: each count by its condition, whatever the page calls it. */
const countsOf = (init?: { body?: string }) => {
  const asked = askedCounts(init);
  const ofEncryption = asked.some(({ filter }) => filter.conditions[0]!.field.endsWith('encryptionStatus'));
  return Object.fromEntries(asked.map(({ key, filter }) => {
    const { field, value } = filter.conditions[0]!;
    if (field.endsWith('antivirusStatus')) return [key, deviceCounts.antivirus[String(value)]];
    if (field.endsWith('encryptionStatus')) return [key, deviceCounts.encryption[String(value)]];
    if (field.endsWith('firewallEnabled')) return [key, deviceCounts.firewall[value === true ? 'enabled' : value === false ? 'disabled' : 'unknown']];
    return [key, (ofEncryption ? deviceCounts.encryption : deviceCounts.antivirus).notReported];
  }));
};
const COUNTS_URL = '/devices/query/counts';
const countsRequests = () => fetchWithAuth.mock.calls.filter(([url]) => url === COUNTS_URL).map(([, init]) => init as { body: string });

beforeEach(() => {
  fetchWithAuth.mockReset();
  deviceCounts = { antivirus: antivirusCounts, firewall: firewallCounts, encryption: encryptionCounts };
});

describe('SecurityDashboard', () => {
  it('uses singular forms when the count is 1', async () => {
    routeSecurity(
      { ...overviewPayload, encryption: { bitlockerEnabled: 1, filevaultEnabled: 0, total: 1 } },
      { openBySeverity: { critical: 1, high: 0, medium: 0, low: 0 }, totalFindings: 1 }
    );
    render(<SecurityDashboard />);

    expect(await screen.findByText('1 open item')).toBeInTheDocument();
    expect(screen.queryByText('1 open items')).toBeNull();
    expect(screen.queryByText('1 devices reviewed')).toBeNull();
  });

  it('says that no device was measured instead of 0/100 At risk', async () => {
    routeSecurity({ ...overviewPayload, securityScore: null }, threatsPayload);
    render(<SecurityDashboard />);

    expect(await screen.findByTestId('security-overview-score-not-measured')).toHaveTextContent('No device was measured yet');
    expect(screen.getByTestId('security-overview-trend-card')).toHaveTextContent('No device was measured yet');
    const score = screen.getByTestId('security-overview-score-card');
    expect(score).not.toHaveTextContent('100');
    expect(score).not.toHaveTextContent('At risk');
  });

  it('writes an administrator issue and a priority in words', async () => {
    routeSecurity({
      ...overviewPayload,
      recommendations: [{ id: 'r1', title: 'Turn on the firewall', description: '', priority: 'critical', category: 'firewall' }],
    }, threatsPayload);
    render(<SecurityDashboard />);

    expect(await screen.findByTestId('security-overview-admin-card')).toHaveTextContent('Password older than 180 days');
    expect(screen.queryByText(/default_account|weak_password/)).toBeNull();
    expect(screen.getByTestId('security-overview-recommendations-card')).toHaveTextContent('Critical');
  });

  it('names a flagged device by its display name with the hostname under it (#14760)', async () => {
    routeSecurity({
      ...overviewPayload,
      adminAccountAudit: {
        ...overviewPayload.adminAccountAudit,
        devices: [
          { id: 'dev-1', name: 'FIN-WS-014', displayName: 'Front desk', issue: 'default_account' },
          { id: 'dev-2', name: 'FIN-WS-015', displayName: null, issue: 'weak_password' },
        ],
      },
    }, threatsPayload);
    render(<SecurityDashboard />);
    const named = await screen.findByRole('link', { name: /Front desk/ });
    expect(named).toHaveAttribute('href', '/devices/dev-1');
    expect(within(named).getByText('FIN-WS-014')).toHaveAttribute('title', 'FIN-WS-014');
    expect(screen.getAllByText('FIN-WS-015')).toHaveLength(1);
  });

  it('renders score, interpolated captions, and deep links on the happy path', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    render(<SecurityDashboard />);

    expect(await screen.findByText('62')).toBeInTheDocument();
    expect(screen.getByText('Needs work')).toBeInTheDocument();

    // Regression for the #2340 glued-text bug: these must render with a space
    // ("5 open items", never "5open items").
    expect(screen.getByText('23 open items')).toBeInTheDocument();
    expect(await screen.findByText('8 devices tracked')).toBeInTheDocument();
    expect(await screen.findByText('8 devices audited')).toBeInTheDocument();
    expect(screen.getByText(/^Updated\s/)).toBeInTheDocument();

    // The card counts CVE findings, so its links open the CVE fleet page
    // (not the Threats page), pre-filtered to the open findings of that severity.
    const criticalRow = screen.getByRole('link', { name: /critical/i });
    expect(criticalRow).toHaveAttribute(
      'href',
      '/vulnerabilities#cves&status=open&severity=critical'
    );
    const card = screen.getByTestId('security-overview-vulnerabilities-card');
    expect(within(card).getByRole('link', { name: /view details/i })).toHaveAttribute(
      'href',
      '/vulnerabilities'
    );

    // Flagged devices link to the device, the number of the others to all of them.
    expect(screen.getByRole('link', { name: /FIN-WS-014/ })).toHaveAttribute(
      'href',
      '/devices/dev-1'
    );
    expect(screen.getByRole('link', { name: '+2 more' })).toHaveAttribute('href', '/security/admin-audit#accounts=any_issue');
  });

  it('says Refresh reloads the latest snapshot, and shows partial encryption separately (#9643)', async () => {
    routeSecurity(
      {
        ...overviewPayload,
        encryption: {
          bitlockerEnabled: 20,
          bitlockerPartial: 4,
          filevaultEnabled: 10,
          filevaultPartial: 0,
          total: 43
        }
      },
      threatsPayload
    );
    render(<SecurityDashboard />);
    await screen.findByText('62');

    expect(screen.getByRole('button', { name: /Refresh/ })).toHaveAttribute(
      'title',
      expect.stringMatching(/latest security snapshot/i)
    );
    const card = screen.getByTestId('security-overview-encryption-card');
    expect(await within(card).findByRole('link', { name: 'Partial 4' })).toBeInTheDocument();
    expect(screen.getByTestId('security-overview-score-card')).toBeInTheDocument();
    expect(screen.getByTestId('security-overview-recommendations-card')).toBeInTheDocument();
  });

  it('counts encryption over every method, and each number opens the devices it counts', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    render(<SecurityDashboard />);
    const card = await screen.findByTestId('security-overview-encryption-card');
    const encrypted = await within(card).findByRole('link', { name: 'Encrypted 31' });
    // 31 of the 40 devices that sent a report: the text and the share count the same devices.
    expect(card).toHaveTextContent('40 devices reviewed');
    expect(within(card).getByRole('progressbar', { name: '78% encrypted' })).toBeInTheDocument();
    // An empty bucket is no row.
    expect(card).not.toHaveTextContent('Unknown');

    const links = { encrypted, partial: within(card).getByRole('link', { name: 'Partial 4' }), unencrypted: within(card).getByRole('link', { name: 'Unencrypted 5' }), notReported: within(card).getByRole('link', { name: 'Not reported 3' }) };
    for (const [tile, link] of Object.entries(links)) {
      const [path, hash] = link.getAttribute('href')!.split('#');
      expect(path).toBe('/security/encryption');
      // The condition the Encryption page's tile of that name counts.
      expect(parseListHash(hash!).filter).toEqual({ operator: 'AND', conditions: [ENCRYPTION_TILES[tile as keyof typeof ENCRYPTION_TILES]] });
    }
  });

  describe('each card counts as the page it opens', () => {
    const open = async () => {
      routeSecurity(overviewPayload, threatsPayload);
      render(<SecurityDashboard />);
      await screen.findByText('62');
    };
    const card = (id: string) => screen.findByTestId(`security-overview-${id}-card`);

    /** Each link of the card opens the devices that the page's tile of that name counts. */
    function expectTileLinks(el: HTMLElement, path: string, tiles: Record<string, unknown>, names: Record<string, string>) {
      for (const [tile, name] of Object.entries(names)) {
        const [target, hash] = within(el).getByRole('link', { name }).getAttribute('href')!.split('#');
        expect(target).toBe(path);
        expect(parseListHash(hash!).filter, name).toEqual({ operator: 'AND', conditions: [tiles[tile]] });
      }
    }

    it('Antivirus: of ten devices of which two never reported, 6 are 75% and not 60%', async () => {
      await open();
      const el = await card('antivirus');
      await within(el).findByText('8 devices tracked');
      expectTileLinks(el, '/security/antivirus', ANTIVIRUS_TILES, {
        protected: 'Protected 6 (75%)', unprotected: 'Unprotected 1 (13%)', unknown: 'Unknown 1 (13%)', notReported: 'Not reported 2',
      });
    });

    it('Firewall: says On and Off like its page, and leaves an empty group out', async () => {
      deviceCounts.firewall = { enabled: 6, disabled: 2, unknown: 0, notReported: 2 };
      await open();
      const el = await card('firewall');
      await within(el).findByText('8 devices audited');
      expectTileLinks(el, '/security/firewall', FIREWALL_TILES, { enabled: 'On 6 (75%)', disabled: 'Off 2 (25%)', notReported: 'Not reported 2' });
      expect(el).not.toHaveTextContent(/Enabled|Disabled|Unknown/);
    });

    it('Password policy: each number opens its devices', async () => {
      await open();
      expectTileLinks(await card('password'), '/security/password-policy', PASSWORD_POLICY_TILES, {
        compliant: 'Compliant 18', nonCompliant: 'Non-compliant 16', unknown: 'Unknown 2', notReported: 'Not reported 12',
      });
    });

    it('asks for the devices of the organization in view, as the lists do', async () => {
      act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
      await open();
      const asked = fetchWithAuth.mock.calls.filter(([url]) => url === '/devices/query/counts').map(([, init]) => JSON.parse((init as { body: string }).body).query);
      expect(asked).toHaveLength(2);
      for (const query of asked) expect(query).toMatchObject({ scope: { orgIds: ['org-a'] }, class: 'agent' });
      act(() => useOrgStore.setState({ currentOrgId: null }));
    });

    it('a late answer about the former organization is not shown for the next one', async () => {
      act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
      await open();
      await within(await card('antivirus')).findByText('8 devices tracked');
      const route = fetchWithAuth.getMockImplementation()!;
      const late: Array<() => void> = [];
      fetchWithAuth.mockImplementation((url: string, init?: { body?: string }) => (url === '/devices/query/counts' && init?.body?.includes('antivirusStatus')
        ? new Promise((resolve) => { const protectedNow = late.length + 1; late.push(() => resolve(ok({ counts: Object.fromEntries(askedCounts(init).map(({ key, filter }) => [key, filter.conditions[0]!.value === 'protected' ? protectedNow : 0])) }))); }) : route(url, init)));
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      await waitFor(() => expect(late).toHaveLength(1));
      act(() => useOrgStore.setState({ currentOrgId: 'org-c' }));
      await waitFor(() => expect(late).toHaveLength(2));
      await act(async () => { late[0]!(); });
      expect(await card('antivirus')).not.toHaveTextContent('Protected');
      await act(async () => { late[1]!(); });
      expect(await card('antivirus')).toHaveTextContent('Protected 2 (100%)');
      act(() => useOrgStore.setState({ currentOrgId: null }));
    });

    it('with no device that reported there is no percentage', async () => {
      deviceCounts.antivirus = { protected: 0, unprotected: 0, unknown: 0, notReported: 3 };
      await open();
      const el = await card('antivirus');
      expect(await within(el).findByRole('link', { name: 'Not reported 3' })).toBeInTheDocument();
      expect(el).toHaveTextContent('0 devices tracked');
      expect(el).not.toHaveTextContent('%');
    });

    it('one device is a device, and a thousand have a separator', async () => {
      deviceCounts.antivirus = { protected: 1, unprotected: 0, unknown: 0, notReported: 0 };
      deviceCounts.firewall = { enabled: 1200, disabled: 0, unknown: 0, notReported: 0 };
      await open();
      await waitFor(async () => expect(await card('antivirus')).toHaveTextContent('1 device tracked'));
      await waitFor(async () => expect(await card('firewall')).toHaveTextContent('1,200 devices audited'));
      deviceCounts.firewall = { enabled: 1, disabled: 0, unknown: 0, notReported: 0 };
      fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
      await waitFor(async () => expect(await card('firewall')).toHaveTextContent('1 device audited'));
    });

    it('asks for the eleven numbers of the three cards in two requests, and for each card again on Refresh', async () => {
      await open();
      const el = await card('encryption');
      await within(el).findByText('31');
      const conditions = countsRequests().flatMap((init) => askedCounts(init)).map(({ filter }) => JSON.stringify(filter));
      expect(countsRequests()).toHaveLength(2);
      expect(new Set(conditions).size).toBe(11);
      for (const init of countsRequests()) expect(askedCounts(init).length).toBeLessThanOrEqual(MAX_LIST_COUNTS);

      deviceCounts.antivirus = { protected: 8, unprotected: 0, unknown: 0, notReported: 2 };
      deviceCounts.firewall = { enabled: 8, disabled: 0, unknown: 0, notReported: 2 };
      deviceCounts.encryption = { ...encryptionCounts, encrypted: 32 };
      fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }));
      await waitFor(async () => expect(await card('antivirus')).toHaveTextContent('Protected 8 (100%)'));
      await waitFor(async () => expect(await card('firewall')).toHaveTextContent('On 8 (100%)'));
      await within(el).findByText('32');
      expect(countsRequests()).toHaveLength(4);
    });

    describe('a request for counts that fails', () => {
      let down: string | null;
      beforeEach(() => {
        down = null;
        routeSecurity(overviewPayload, threatsPayload);
        const route = fetchWithAuth.getMockImplementation()!;
        fetchWithAuth.mockImplementation((url: string, init?: { body?: string }) =>
          (down && url === COUNTS_URL && init?.body?.includes(down) ? Promise.reject(new Error('down')) : route(url, init)));
      });

      it('leaves the cards of the other one alone, shows no zero, and Retry asks again for it alone', async () => {
        down = 'encryptionStatus';
        render(<SecurityDashboard />);
        const encryption = await card('encryption');
        expect(await within(encryption).findByRole('alert')).toHaveTextContent('Encryption Status: Data unavailable');
        expect(encryption).not.toHaveTextContent('0');
        expect(await within(await card('antivirus')).findByRole('link', { name: 'Protected 6 (75%)' })).toBeInTheDocument();
        expect(await within(await card('firewall')).findByRole('link', { name: 'On 4 (50%)' })).toBeInTheDocument();
        expect(screen.queryByTestId('security-dashboard-load-error')).toBeNull();

        down = null;
        fetchWithAuth.mockClear();
        const retry = within(encryption).getByRole('button', { name: 'Retry' });
        retry.focus();
        fireEvent.click(retry);
        expect(await within(encryption).findByText('31')).toBeInTheDocument();
        expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual([COUNTS_URL]);
        // The button is gone with the failure, and the keyboard stays in the card.
        expect(encryption).toContainElement(document.activeElement as HTMLElement);
      });

      it('the two cards that share one both say so, and one Retry brings both back', async () => {
        down = 'antivirusStatus';
        render(<SecurityDashboard />);
        const [antivirus, firewall, encryption] = [await card('antivirus'), await card('firewall'), await card('encryption')];
        for (const el of [antivirus, firewall]) {
          expect(await within(el).findByRole('alert')).toHaveTextContent('Data unavailable');
          expect(el).not.toHaveTextContent('0');
        }
        expect(await within(encryption).findByText('31')).toBeInTheDocument();
        down = null;
        fetchWithAuth.mockClear();
        fireEvent.click(within(firewall).getByRole('button', { name: 'Retry' }));
        expect(await within(firewall).findByRole('link', { name: 'On 4 (50%)' })).toBeInTheDocument();
        expect(within(antivirus).getByRole('link', { name: 'Protected 6 (75%)' })).toBeInTheDocument();
        expect(fetchWithAuth).toHaveBeenCalledTimes(1);
      });

      it('on a refresh keeps the numbers and says that they are older', async () => {
        render(<SecurityDashboard />);
        const firewall = await card('firewall');
        await within(firewall).findByRole('link', { name: 'On 4 (50%)' });
        down = 'firewallEnabled';
        fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }));
        expect(await within(firewall).findByRole('alert')).toHaveTextContent('may be out of date');
        expect(within(firewall).getByRole('link', { name: 'On 4 (50%)' })).toBeInTheDocument();
        expect(within(await card('encryption')).queryByRole('alert')).toBeNull();
      });

      it('offers no Retry for a refusal', async () => {
        const route = fetchWithAuth.getMockImplementation()!;
        fetchWithAuth.mockImplementation((url: string, init?: unknown) => (url === COUNTS_URL ? Promise.resolve({ ok: false, status: 403, statusText: 'Forbidden' } as Response) : route(url, init)));
        render(<SecurityDashboard />);
        for (const id of ['antivirus', 'firewall', 'encryption']) {
          const el = await card(id);
          expect(await within(el).findByText('Data unavailable')).toBeInTheDocument();
          expect(within(el).queryByRole('button')).toBeNull();
        }
      });
    });

    it('Recommendations: "View details" opens the open ones, which the card counts', async () => {
      await open();
      const link = within(await card('recommendations')).getByRole('link', { name: 'View details' });
      const [path, hash] = link.getAttribute('href')!.split('#');
      expect(path).toBe('/security/recommendations');
      // As the page reads its address, and what it then asks the server for.
      const { filter } = parseListHash(hash!, RECOMMENDATIONS_LINK);
      expect(recommendationFilterSupports(((key: string) => key) as never)(filter!)).toEqual({ ok: true });
      expect(recommendationParams(filter).toString()).toBe('status=open');
    });
  });

  it('shows no encryption numbers, and no zero, when their read fails', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    const route = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: unknown) => (url === '/devices/query/counts' ? Promise.reject(new Error('down')) : route(url, init)));
    render(<SecurityDashboard />);
    const card = await screen.findByTestId('security-overview-encryption-card');
    expect(await within(card).findByText('Data unavailable')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('0');
  });

  it('says that the encryption numbers are older when only their refresh fails', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    render(<SecurityDashboard />);
    const card = await screen.findByTestId('security-overview-encryption-card');
    expect(await within(card).findByText('31')).toBeInTheDocument();
    expect(within(card).queryByRole('alert')).toBeNull();
    const route = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: unknown) => (url === '/devices/query/counts' ? Promise.reject(new Error('down')) : route(url, init)));
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    expect(await within(card).findByRole('alert')).toHaveTextContent('may be out of date');
    expect(within(card).getByText('31')).toBeInTheDocument();
  });

  describe('the time after "Updated"', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('stays that of the data on screen when a refresh fails', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00') });
      routeSecurity(overviewPayload, threatsPayload);
      render(<SecurityDashboard />);
      const before = (await screen.findByText(/^Updated\s/)).textContent;

      vi.setSystemTime(new Date('2026-12-01T11:30:00'));
      routeSecurity(new Error('down'), new Error('down'));
      fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
      await screen.findByTestId('security-dashboard-load-error');
      expect(screen.getByText(/^Updated\s/).textContent).toBe(before);

      routeSecurity(overviewPayload, threatsPayload);
      fireEvent.click(screen.getByTestId('security-dashboard-retry'));
      await waitFor(() => expect(screen.getByText(/^Updated\s/).textContent).not.toBe(before));
    });

    it('is not there when nothing was ever read', async () => {
      routeSecurity(new Error('down'), new Error('down'));
      render(<SecurityDashboard />);
      await screen.findByTestId('security-dashboard-load-error');
      expect(screen.queryByText(/^Updated\s/)).toBeNull();
    });
  });

  it.each([[2000, true], [1999, false]])('with %i measured devices, says that the score stops at 2,000: %s', async (totalDevices, said) => {
    routeSecurity({ ...overviewPayload, totalDevices }, threatsPayload);
    render(<SecurityDashboard />);
    const card = await screen.findByTestId('security-overview-score-card');
    expect(/at most 2,000 devices/.test(card.textContent ?? '')).toBe(said);
  });

  it('feeds the Vulnerabilities card from CVE findings by severity, never /security/threats (#9640)', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    render(<SecurityDashboard />);

    expect(await screen.findByText('23 open items')).toBeInTheDocument();
    const row = (sev: string) =>
      screen.getByRole('link', { name: new RegExp(`^${sev}`, 'i') });
    expect(row('critical')).toHaveTextContent('2');
    expect(row('high')).toHaveTextContent('7');
    expect(row('medium')).toHaveTextContent('11');
    expect(row('low')).toHaveTextContent('3');
    const urls = fetchWithAuth.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.startsWith('/security/threats'))).toBe(false);
    expect(urls).toContain('/vulnerabilities/stats');
  });

  it('refetches the overview, the vulnerability summary, the admin summary and the device counts when the selected org changes (#9642)', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
    render(<SecurityDashboard />);
    await screen.findByText('62');
    const before = fetchWithAuth.mock.calls.length;

    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));

    await vi.waitFor(() =>
      expect(fetchWithAuth.mock.calls.length).toBe(before + 5)
    );
  });

  it('never fabricates an At risk 0/100 screen when both loads fail', async () => {
    routeSecurity(new Error('network'), new Error('network'));
    render(<SecurityDashboard />);

    expect(
      await screen.findByText(
        "Security data couldn't be loaded. Check your connection and retry."
      )
    ).toBeInTheDocument();

    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.getAllByText('Data unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByText('At risk')).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('shows a partial banner and per-card unavailable state when only threats fail', async () => {
    routeSecurity(overviewPayload, new Error('network'));
    render(<SecurityDashboard />);

    expect(
      await screen.findByText(
        "Some security data couldn't be loaded. Values shown may be incomplete."
      )
    ).toBeInTheDocument();

    // Overview data still renders...
    expect(screen.getByText('62')).toBeInTheDocument();
    // ...but the vulnerabilities card reports unavailable instead of zeros.
    expect(within(screen.getByTestId('security-overview-vulnerabilities-card')).getByText('Data unavailable')).toBeInTheDocument();
    expect(screen.queryByText('0 open items')).toBeNull();
  });

  it('renders a real empty state for a tenant with no devices reporting', async () => {
    routeSecurity(emptyOverviewPayload, emptyThreatsPayload);
    render(<SecurityDashboard />);

    expect(
      await screen.findByText('No devices reporting yet')
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /go to devices/i })).toHaveAttribute(
      'href',
      '/devices'
    );
    expect(screen.queryByText('At risk')).toBeNull();
    expect(screen.queryByText('Security Score')).toBeNull();
  });

  describe('the flagged devices say whose they are', () => {
    const scope = (state: object) => act(() => useOrgStore.setState(state as never));
    const queries = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/devices/query');
    const serveRows = (rows: unknown) => {
      routeSecurity({ ...overviewPayload, adminAccountAudit: { ...overviewPayload.adminAccountAudit, devices: [
        { id: 'dev-1', name: 'FIN-WS-014', displayName: 'Front desk', issue: 'default_account' },
        { id: 'dev-2', name: 'FIN-WS-015', issue: 'weak_password' },
      ] } }, threatsPayload);
      const served = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string) => (url !== '/devices/query' ? served(url)
        : rows instanceof Error ? Promise.reject(rows) : Promise.resolve(ok({ data: rows, pagination: { page: 1, pageSize: 100, total: 2 } }))));
    };
    afterEach(() => scope({ currentOrgId: null, allOrgs: false, organizations: [] }));

    it('names the organization with all in view, by the id of the device and not by its name alone', async () => {
      scope({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-a', name: 'Alpha Org' }] });
      serveRows([
        { id: 'dev-1', hostname: 'FIN-WS-014', orgId: 'org-a', orgName: 'Alpha Org' },
        { id: 'dev-9', hostname: 'FIN-WS-015', orgId: 'org-b', orgName: 'Beta Org' },
      ]);
      render(<SecurityDashboard />);
      expect(await screen.findByTestId('security-overview-admin-org-dev-1')).toHaveTextContent('Alpha Org');
      // Another device of the same name is not this one.
      expect(screen.getByTestId('security-overview-admin-org-dev-2')).not.toHaveTextContent('Beta Org');
      expect(JSON.parse((queries()[0]![1] as { body: string }).body)).toMatchObject({
        scope: {}, filter: { conditions: [{ field: 'hostname', operator: 'in', value: ['FIN-WS-014', 'FIN-WS-015'] }] },
      });
    });

    it('keeps the devices when their organizations cannot be read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      scope({ currentOrgId: null, allOrgs: true, organizations: [] });
      serveRows(new Error('network'));
      render(<SecurityDashboard />);
      expect(await screen.findByTestId('security-overview-admin-org-dev-1')).toHaveTextContent('Organization: Unknown');
      expect(screen.getByRole('link', { name: /Front desk/ })).toBeInTheDocument();
    });

    it('asks and says nothing with one organization in view', async () => {
      scope({ currentOrgId: 'org-a', allOrgs: false, organizations: [{ id: 'org-a', name: 'Alpha Org' }] });
      serveRows([]);
      render(<SecurityDashboard />);
      expect(await screen.findByText('Front desk')).toBeInTheDocument();
      expect(queries()).toHaveLength(0);
      expect(screen.queryByTestId('security-overview-admin-org-dev-1')).toBeNull();
    });
  });

  describe('the admin card says only what was reported (F1, F2)', () => {
    type Summary = { totalDevices: number; devicesWithIssues: number; notReported: number };
    const CAPPED = Array.from({ length: 10 }, (_, i) => ({ id: `d-${i}`, name: `WS-${i}`, issue: 'weak_password' }));
    function routeAdmin(devices: unknown[], summary: Summary | Error, accounts = { defaultAccounts: 1, weakAccounts: 2 }) {
      fetchWithAuth.mockImplementation((url: string) => {
        if (url === '/security/dashboard') {
          return Promise.resolve(ok({ ...overviewPayload, adminAccountAudit: undefined, adminAudit: { ...accounts, deviceCount: 43, devices } }));
        }
        if (url === '/vulnerabilities/stats') return Promise.resolve(ok(threatsPayload));
        if (url.startsWith('/security/admin-audit')) {
          return summary instanceof Error ? Promise.reject(summary) : Promise.resolve(ok({ data: [], summary }));
        }
        return Promise.resolve(ok({}));
      });
    }
    const card = async () => {
      render(<SecurityDashboard />);
      await screen.findByText('62');
      return screen.getByTestId('security-overview-admin-card');
    };

    it('counts the devices with an issue, not every device, and counts the rest of the list from it', async () => {
      routeAdmin(CAPPED, { totalDevices: 43, devicesWithIssues: 14, notReported: 0 });
      const el = await card();
      expect(el).toHaveTextContent('14 devices flagged');
      expect(el).not.toHaveTextContent('43 devices');
      expect(within(el).getByRole('link', { name: '+11 more' })).toHaveAttribute('href', '/security/admin-audit#accounts=any_issue');
    });

    it('uses the singular for one device', async () => {
      routeAdmin(CAPPED.slice(0, 1), { totalDevices: 43, devicesWithIssues: 1, notReported: 0 });
      expect(await card()).toHaveTextContent('1 device flagged');
    });

    it('says "at least" when only the shortened list is known', async () => {
      routeAdmin(CAPPED, new Error('network'));
      const el = await card();
      expect(el).toHaveTextContent('At least 10 devices flagged');
      expect(el).toHaveTextContent('It is not known how many devices have reported their admin accounts.');
      expect(el).not.toHaveTextContent('+7 more');
      expect(within(el).getByRole('link', { name: 'View all flagged devices' })).toHaveAttribute('href', '/security/admin-audit#accounts=any_issue');
    });

    it('all clear only when devices have reported', async () => {
      routeAdmin([], { totalDevices: 43, devicesWithIssues: 0, notReported: 0 }, { defaultAccounts: 0, weakAccounts: 0 });
      const el = await card();
      expect(el).toHaveTextContent('No weak admin accounts detected.');
      expect(el).not.toHaveTextContent('not reported');
    });

    it('all clear for the reported devices, with how many have not reported', async () => {
      routeAdmin([], { totalDevices: 43, devicesWithIssues: 0, notReported: 40 }, { defaultAccounts: 0, weakAccounts: 0 });
      const el = await card();
      expect(el).toHaveTextContent('No weak admin accounts detected.');
      expect(el).toHaveTextContent('40 devices have not reported their admin accounts.');
    });

    it('no all clear and no zeros when no device has reported', async () => {
      routeAdmin([], { totalDevices: 43, devicesWithIssues: 0, notReported: 43 }, { defaultAccounts: 0, weakAccounts: 0 });
      const el = await card();
      expect(el).not.toHaveTextContent('No weak admin accounts detected.');
      expect(el).toHaveTextContent('43 devices have not reported their admin accounts.');
      expect(el).not.toHaveTextContent('0 devices flagged');
      expect(within(el).queryByText('0')).toBeNull();
    });

    it('no all clear when the reported count could not be read', async () => {
      routeAdmin([], new Error('network'), { defaultAccounts: 0, weakAccounts: 0 });
      const el = await card();
      expect(el).not.toHaveTextContent('No weak admin accounts detected.');
      expect(el).toHaveTextContent('It is not known how many devices have reported their admin accounts.');
      expect(within(el).queryByText('0')).toBeNull();
      expect(el).not.toHaveTextContent('0 devices flagged');
    });

    it('a slow admin read holds back only its own card, which says that it loads', async () => {
      routeAdmin([], new Error('unused'), { defaultAccounts: 0, weakAccounts: 0 });
      const route = fetchWithAuth.getMockImplementation()!;
      let settle!: (r: Response) => void;
      fetchWithAuth.mockImplementation((url: string) =>
        url.startsWith('/security/admin-audit') ? new Promise<Response>((resolve) => { settle = resolve; }) : route(url));
      const el = await card();
      expect(screen.getByRole('button', { name: /refresh/i })).toBeEnabled();
      expect(within(el).getByTestId('security-overview-admin-loading')).toBeInTheDocument();
      expect(el).not.toHaveTextContent('It is not known');
      expect(el).not.toHaveTextContent('No weak admin accounts detected.');
      expect(el).not.toHaveTextContent('Unknown');

      settle(ok({ data: [], summary: { totalDevices: 43, devicesWithIssues: 0, notReported: 0 } }));
      await waitFor(() => expect(el).toHaveTextContent('No weak admin accounts detected.'));
      expect(within(el).queryByTestId('security-overview-admin-loading')).toBeNull();
    });

    it('does not say "not known" while the next organization loads and its admin answer comes first', async () => {
      act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
      routeAdmin([], { totalDevices: 43, devicesWithIssues: 0, notReported: 0 }, { defaultAccounts: 0, weakAccounts: 0 });
      await card();
      const route = fetchWithAuth.getMockImplementation()!;
      let settle!: () => void;
      fetchWithAuth.mockImplementation((url: string) =>
        url === '/security/dashboard' ? new Promise((resolve) => { settle = () => resolve(route(url)); }) : route(url));
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(screen.queryByText(/It is not known/)).toBeNull();
      expect(screen.queryByText('No weak admin accounts detected.')).toBeNull();
      settle();
      expect(await screen.findByText('No weak admin accounts detected.')).toBeInTheDocument();
    });

    it('a tenant with no devices reads "no devices", not "it is not known"', async () => {
      routeAdmin([], { totalDevices: 0, devicesWithIssues: 0, notReported: 0 }, { defaultAccounts: 0, weakAccounts: 0 });
      const el = await card();
      expect(el).toHaveTextContent('There are no devices.');
      expect(el).not.toHaveTextContent('It is not known');
      expect(el).not.toHaveTextContent('No weak admin accounts detected.');
      expect(el).not.toHaveTextContent('Unknown');
    });

    it('never puts the counts of one organization beside the devices of another', async () => {
      act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
      routeAdmin(CAPPED.slice(0, 1), { totalDevices: 43, devicesWithIssues: 1, notReported: 0 });
      const el = await card();
      expect(el).toHaveTextContent('1 device flagged');

      fetchWithAuth.mockImplementation((url: string) => {
        if (url === '/security/dashboard') return Promise.reject(new Error('network'));
        if (url.startsWith('/security/admin-audit')) {
          return Promise.resolve(ok({ data: [], summary: { totalDevices: 80, devicesWithIssues: 37, notReported: 22 } }));
        }
        return Promise.resolve(ok(threatsPayload));
      });
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      await screen.findByText(/couldn't be (loaded|refreshed)/i);
      expect(el).not.toHaveTextContent('37 devices flagged');
      expect(el).not.toHaveTextContent('22');
    });
  });

  describe('nothing of the former organization stays after a switch', () => {
    const former = () => {
      expect(screen.queryByText('82')).toBeNull();
      expect(screen.queryByText('2,345')).toBeNull();
      expect(document.body).not.toHaveTextContent('Non-compliant');
      expect(screen.queryByText(/^Updated/)).toBeNull();
    };
    const shown = async () => {
      act(() => useOrgStore.setState({ currentOrgId: 'org-a' }));
      routeSecurity({ ...overviewPayload, securityScore: 82 }, { ...threatsPayload, openBySeverity: { critical: 2345, high: 0, medium: 0, low: 0 } });
      render(<SecurityDashboard />);
      expect(await screen.findByText('82')).toBeInTheDocument();
      expect(screen.getByText('2,345')).toBeInTheDocument();
      expect(document.body).toHaveTextContent('Non-compliant');
      expect(screen.getByText(/^Updated/)).toBeInTheDocument();
    };
    afterEach(() => act(() => useOrgStore.setState({ currentOrgId: null })));

    it('while the next one is being read', async () => {
      await shown();
      fetchWithAuth.mockImplementation(() => new Promise(() => {}));
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      former();
    });

    it('and when the next one cannot be read', async () => {
      await shown();
      routeSecurity(new Error('network'), new Error('network'));
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      await screen.findByTestId('security-dashboard-load-error');
      former();
    });
  });

  it('shows the share of compliant devices among the measured ones, and names the devices that sent nothing', async () => {
    routeSecurity(overviewPayload, threatsPayload);
    render(<SecurityDashboard />);
    expect(await screen.findByTestId('security-overview-password-percent')).toHaveTextContent('53%');
    expect(screen.getByTestId('security-overview-password-measured')).toHaveTextContent('18 of 34 measured devices');
    const card = screen.getByTestId('security-overview-password-card');
    expect(card).not.toHaveTextContent(/average score|out of 100/i);
    expect(within(card).getByRole('link', { name: 'View details' })).toHaveAttribute('href', '/security/password-policy');
  });

  it('shows 0% when every measured device fails, and no row for devices that do not exist', async () => {
    routeSecurity({ ...overviewPayload, passwordPolicy: { total: 1, compliant: 0, nonCompliant: 1, unknown: 0, notReported: 0, compliancePercent: 0 } }, threatsPayload);
    render(<SecurityDashboard />);
    expect(await screen.findByTestId('security-overview-password-percent')).toHaveTextContent('0%');
    expect(screen.getByTestId('security-overview-password-measured')).toHaveTextContent('0 of 1 measured device');
    expect(within(screen.getByTestId('security-overview-password-card')).getAllByRole('link').map((link) => link.textContent)).toEqual(['Compliant 0', 'Non-compliant 1', 'View details']);
  });

  it('says that no device sent password data, without a percentage', async () => {
    routeSecurity({ ...overviewPayload, passwordPolicy: { total: 3, compliant: 0, nonCompliant: 0, unknown: 0, notReported: 3, compliancePercent: null } }, threatsPayload);
    render(<SecurityDashboard />);
    expect(await screen.findByTestId('security-overview-password-not-measured')).toHaveTextContent('No device has sent password policy data yet.');
    expect(within(screen.getByTestId('security-overview-password-card')).getAllByRole('link').map((link) => link.textContent)).toEqual(['Not reported 3', 'View details']);
    expect(screen.getByTestId('security-overview-password-card')).not.toHaveTextContent('%');
  });

  describe('403 is a permissions state, not a retryable error (#2429)', () => {
    /** A permission denial: resolves (not rejects) with a non-ok 403 Response. */
    const forbidden = () =>
      ({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        text: async () => ''
      }) as Response;

    /** Route each security endpoint to a Response, or reject for a transport error. */
    function route(
      overview: unknown | Error | Response,
      threats: unknown | Error | Response
    ) {
      const settle = (v: unknown | Error | Response) => {
        if (v instanceof Error) return Promise.reject(v);
        if (v && typeof v === 'object' && 'ok' in (v as Response)) {
          return Promise.resolve(v as Response);
        }
        return Promise.resolve(ok(v));
      };
      fetchWithAuth.mockImplementation((url: string) => {
        if (url === '/security/dashboard') return settle(overview);
        if (url === '/vulnerabilities/stats') return settle(threats);
        return Promise.resolve(ok({}));
      });
    }

    it('shows an access-denied panel with no Retry when both loads are forbidden', async () => {
      route(forbidden(), forbidden());
      render(<SecurityDashboard />);

      expect(
        await screen.findByTestId('security-dashboard-denied')
      ).toBeInTheDocument();

      // The bug: a 403 got the generic "couldn't be loaded — Retry" banner, and
      // that Retry could only ever 403 again.
      expect(screen.queryByTestId('security-dashboard-retry')).toBeNull();
      expect(
        screen.queryByText(
          "Security data couldn't be loaded. Check your connection and retry."
        )
      ).toBeNull();
      // The page-level Refresh is withheld too — it could only 403 again.
      expect(screen.queryByRole('button', { name: /refresh/i })).toBeNull();
    });

    it('renders NO dashboard body behind the denied panel — never fabricated zeros', async () => {
      route(forbidden(), forbidden());
      render(<SecurityDashboard />);

      await screen.findByTestId('security-dashboard-denied');

      // A denied user must not be told, authoritatively, that they have zero
      // vulnerabilities and zero AV coverage. `isEmptyTenant` cannot save us
      // here (it requires overview !== null, and a 403 leaves it null), so the
      // denied branch has to terminate the render.
      expect(screen.queryByText('Security Score')).toBeNull();
      expect(screen.queryByText(/open items/)).toBeNull();
      expect(screen.queryByText(/devices tracked/)).toBeNull();
      expect(screen.queryByText('No devices reporting yet')).toBeNull();
    });

    it('explains the denial without a Retry when only one axis is forbidden', async () => {
      route(overviewPayload, forbidden());
      render(<SecurityDashboard />);

      expect(
        await screen.findByText(
          "Some security data isn't visible to you. Ask an administrator if you need access."
        )
      ).toBeInTheDocument();
      expect(screen.queryByTestId('security-dashboard-retry')).toBeNull();
      // The readable axis still renders.
      expect(screen.getByText('62')).toBeInTheDocument();
    });

    it('still offers Retry when a transient failure accompanies the denial — and says so', async () => {
      route(new Error('network'), forbidden());
      render(<SecurityDashboard />);

      // One axis is genuinely retryable, so the button stays — it can fix that one.
      expect(
        await screen.findByTestId('security-dashboard-retry')
      ).toBeInTheDocument();
      expect(screen.queryByTestId('security-dashboard-denied')).toBeNull();

      // The copy must match the affordance: a Retry sitting under a pure
      // "you lack permission" message reads as unmotivated.
      expect(
        screen.getByText(
          "Some security data couldn't be loaded. Values shown may be incomplete."
        )
      ).toBeInTheDocument();
    });

    it('treats a malformed 200 body as a retryable failure, not an empty tenant', async () => {
      // A truncated/HTML (proxy error page) body used to JSON.parse-fail, get
      // swallowed into null, normalize to all-zeros, and render as a confident
      // "No devices reporting yet" — a clean bill of health for a broken load.
      const garbage = {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => '<html>502 Bad Gateway</html>'
      } as Response;
      route(garbage, garbage);
      render(<SecurityDashboard />);

      expect(
        await screen.findByTestId('security-dashboard-load-error')
      ).toBeInTheDocument();
      expect(screen.getByTestId('security-dashboard-retry')).toBeInTheDocument();
      expect(screen.queryByText('No devices reporting yet')).toBeNull();
    });

    it('keeps the plain retryable banner for a non-403 failure', async () => {
      route(new Error('network'), new Error('network'));
      render(<SecurityDashboard />);

      expect(
        await screen.findByText(
          "Security data couldn't be loaded. Check your connection and retry."
        )
      ).toBeInTheDocument();
      expect(screen.getByTestId('security-dashboard-retry')).toBeInTheDocument();
      expect(screen.queryByTestId('security-dashboard-denied')).toBeNull();
    });
  });
});

it('the trend is as wide as the sheet while the browser prints', async () => {
  routeSecurity({ ...overviewPayload, trend: [{ timestamp: '2026-12-01', score: 70 }, { timestamp: '2026-12-02', score: 72 }] }, threatsPayload);
  render(<SecurityDashboard />);
  expect((await screen.findByTestId('chart-box')).dataset.width).toBe('100%');
  fireEvent(window, new Event('beforeprint'));
  expect(screen.getByTestId('chart-box').dataset.width).toBe('620');
});
