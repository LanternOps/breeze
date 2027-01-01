// Card-level links for dashboard A-2: alert counts, vulnerability CVE links and
// the active-threats link render the spec §9.3 test ids with hrefs built by the
// destination encoders, and fall back to plain text when the viewer cannot open
// the destination (R4).
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavViewer } from '../../lib/navVisibility';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, o?: { count?: number }) => (/^dashboard\.(vuln\.totalOpen|security\.(openT|t)hreatsCount)$/.test(key) ? `${key}:${o?.count}` : key), i18n: { language: 'en' } }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const viewerRef = vi.hoisted(() => ({ current: null as unknown as NavViewer }));
vi.mock('../../lib/navVisibility', async (orig) => ({
  ...(await orig<typeof import('../../lib/navVisibility')>()),
  useNavViewer: () => viewerRef.current,
}));

import AlertsFeed from './AlertsFeed';
import VulnerabilitiesCard from './VulnerabilitiesCard';
import SecurityPostureCard from './SecurityPostureCard';
import KpiStrip from './KpiStrip';
import { encodeAlertsHash, parseAlertsHash } from '../alerts/alertsHash';
import { parseVulnHash } from '../vulnerabilities/vulnHash';
import { findingsHref } from '../security/threats/findingLinks';
import { filterOf } from '../security/threats/findingFilters';
import { DASHBOARD_METRICS } from './dashboardLinks';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import type { AlertsSummary, DeviceStats, SecurityOverview, VulnerabilityStats } from './types';

const loaded = <T,>(data: T): DashboardQueryState<T> => ({
  data,
  error: null,
  isLoading: false,
  isFetching: false,
  unavailable: false,
  staleScope: false,
});

const fullViewer: NavViewer = {
  isPlatformAdmin: false,
  permissions: [{ resource: '*', action: '*' }],
  getScope: () => 'partner',
  toolSourcesEnabled: false,
  aiForOfficeEnabled: false,
  serviceManagementMode: 'native',
};
const noPermViewer: NavViewer = { ...fullViewer, permissions: [] };

const devices: DeviceStats = {
  total: 40,
  online: 25,
  offline: 15,
  byStatus: { online: 25, offline: 15 },
  migrationRequiredCount: 0,
  logShippingFailingCount: 0,
};
const summary: AlertsSummary = {
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  openBySeverity: { critical: 2, high: 13, medium: 4, low: 0, info: 0 },
  byStatus: { active: 19, acknowledged: 0, resolved: 0, suppressed: 0, dismissed: 0 },
  total: 19,
};
const vulns: VulnerabilityStats = {
  openFindings: 9,
  criticalOpen: 5,
  kevCveCount: 3,
  kevDeviceCount: 7,
  patchReadyFindingCount: 11,
  acceptedExpiringSoon: 0,
  totalFindings: 40,
  lastDetectedAt: null,
};
const security: SecurityOverview = {
  totalDevices: 10,
  atRiskDevices: 2,
  unprotectedDevices: 1,
  activeThreats: 4,
  securityScore: 81,
  trend: [],
};

const hrefOf = (id: string): string | null => screen.queryByTestId(id)?.getAttribute('href') ?? null;

beforeEach(() => {
  viewerRef.current = fullViewer;
});

describe('alert counts link to the open alerts of a severity', () => {
  const renderFeed = () =>
    render(
      <AlertsFeed alerts={loaded({ rows: [], total: 0 })} summary={loaded(summary)} devices={loaded(devices)} showOrg={false} onRetry={() => {}} />,
    );

  it('each header count opens the open alerts of its own severity', () => {
    renderFeed();
    const crit = hrefOf('dashboard-alerts-critical-count-link')!;
    expect(crit.startsWith('/alerts#filters=')).toBe(true);
    expect(parseAlertsHash(crit.slice(crit.indexOf('#') + 1))).toMatchObject({
      filter: { conditions: [
        { field: 'status', operator: 'in', value: ['active', 'acknowledged'] },
        { field: 'severity', operator: 'equals', value: 'critical' },
      ] },
    });
    expect(hrefOf('dashboard-alerts-high-count-link')).toBe(`/alerts${encodeAlertsHash({ status: ['active', 'acknowledged'], severity: ['high'] })}`);
    expect(hrefOf('dashboard-alerts-medium-count-link')).toBe(`/alerts${encodeAlertsHash({ status: ['active', 'acknowledged'], severity: ['medium'] })}`);
  });

  it('plain text without alerts:read (R4)', () => {
    viewerRef.current = noPermViewer;
    renderFeed();
    expect(screen.queryByTestId('dashboard-alerts-critical-count-link')).toBeNull();
    expect(screen.queryByTestId('dashboard-alerts-medium-count-link')).toBeNull();
  });
});

describe('KPI alert tiles', () => {
  it('link to the same hashes', () => {
    render(
      <KpiStrip devices={loaded(devices)} alerts={loaded(summary)} tickets={loaded({ open: 0, unassigned: 0, mine: 0, breached: 0, atRisk: 0 })} patch={loaded(null as never)} onRetry={() => {}} />,
    );
    for (const severity of ['critical', 'high', 'medium'] as const) {
      expect(hrefOf(`dashboard-${severity}-card`)).toBe(`/alerts${encodeAlertsHash({ status: ['active', 'acknowledged'], severity: [severity] })}`);
    }
  });
});

describe('vulnerabilities card', () => {
  const renderCard = () => render(<VulnerabilitiesCard vulns={loaded(vulns)} devices={loaded(devices)} />);

  it('affected links + the KEV CVE count link; the device count stays text', () => {
    renderCard();
    expect(hrefOf('dashboard-vuln-critical-link')).toBe('/vulnerabilities#cves&status=open&severity=critical');
    expect(hrefOf('dashboard-vuln-patch-ready-link')).toBe('/vulnerabilities#cves&status=open&patchAvailable=1');
    const kev = hrefOf('dashboard-vuln-kev-link')!;
    expect(kev).toBe('/vulnerabilities#cves&status=open&kev=1');
    expect(parseVulnHash(kev.slice(kev.indexOf('#') + 1)).filters).toEqual({ status: 'open', kevOnly: true });
    // "Critical open" / "Patch ready" numbers and the device count are text.
    for (const metric of ['vuln.criticalOpen', 'vuln.patchReady', 'vuln.kevDevices']) {
      const el = document.querySelector(`[data-metric="${metric}"]`)!;
      expect(el.tagName).toBe('SPAN');
    }
  });

  it('header counts OPEN findings (not every status) and links "View open CVEs" (#9793)', () => {
    renderCard();
    expect(screen.getByText('dashboard.vuln.totalOpen:9')).toBeInTheDocument();
    expect(screen.queryByText('dashboard.vuln.totalOpen:40')).toBeNull();
    expect(hrefOf('dashboard-vuln-open-link')).toBe('/vulnerabilities#cves&status=open');
    // The header number itself stays text (findings grain vs the grouped CVE list).
    expect(document.querySelector('[data-metric="vuln.openFindings"]')!.tagName).toBe('SPAN');
  });

  it('links hide without devices:read (R4)', () => {
    viewerRef.current = noPermViewer;
    renderCard();
    expect(screen.queryByTestId('dashboard-vuln-critical-link')).toBeNull();
    expect(screen.queryByTestId('dashboard-vuln-kev-link')).toBeNull();
  });
});

describe('security posture card', () => {
  const threats = () => screen.getByTestId('dashboard-security-threats-link');

  it('counts the open threats of all sources and opens the threat list as it starts', () => {
    render(<SecurityPostureCard security={loaded({ ...security, openFindings: 7 })} />);
    expect(threats()).toHaveTextContent('dashboard.security.openThreatsCount:7');
    expect(threats()).toHaveAttribute('href', '/security/threats');
  });

  it("without the number it shows Breeze's own threats, and opens those", () => {
    render(<SecurityPostureCard security={loaded(security)} />);
    expect(threats()).toHaveTextContent('dashboard.security.threatsCount:4');
    expect(threats()).toHaveAttribute('href', findingsHref(filterOf({ source: ['breeze'] })));
  });

  it('with null for it the number is text: that person has no organization to open the list for', () => {
    render(<SecurityPostureCard security={loaded({ ...security, openFindings: null })} />);
    expect(screen.getByText('dashboard.security.threatsCount:4').tagName).toBe('SPAN');
    expect(screen.queryByTestId('dashboard-security-threats-link')).toBeNull();
  });

  it('no device is measured, but a product reports threats: the number and its link stand beside "no data yet"', () => {
    const none = { ...security, totalDevices: 0, atRiskDevices: 0, activeThreats: 0, securityScore: null };
    const { rerender } = render(<SecurityPostureCard security={loaded({ ...none, openFindings: 3 })} />);
    expect(screen.getByText('dashboard.security.empty')).toBeInTheDocument();
    expect(threats()).toHaveTextContent('dashboard.security.openThreatsCount:3');
    expect(threats()).toHaveAttribute('href', '/security/threats');
    // Without a threat there is nothing to add: no device was looked at.
    for (const openFindings of [0, null, undefined]) {
      rerender(<SecurityPostureCard security={loaded({ ...none, openFindings })} />);
      expect(screen.getByText('dashboard.security.empty')).toBeInTheDocument();
      expect(document.querySelector('[data-metric="security.threats"]')).toBeNull();
    }
  });

  describe('while the numbers are of the organization just left', () => {
    const left = { ...loaded({ ...security, openFindings: 7 }), staleScope: true };
    const noNumber = () => {
      expect(screen.getByTestId('dashboard-security-card')).toBeInTheDocument();
      expect(document.querySelector('[data-metric="security.threats"]')).toBeNull();
      expect(document.querySelector('[data-metric="security.score"]')).toBeNull();
    };

    it('the card waits, and then shows the new ones', () => {
      const { rerender } = render(<SecurityPostureCard security={{ ...left, isFetching: true }} />);
      noNumber();
      expect(screen.getByTestId('dashboard-security-card').querySelector('.skeleton')).not.toBeNull();
      // An error of the former organization is not one of this.
      rerender(<SecurityPostureCard security={{ ...left, isFetching: true, error: new Error('boom') }} />);
      noNumber();
      expect(screen.queryByText('boom')).toBeNull();
      rerender(<SecurityPostureCard security={loaded({ ...security, openFindings: 2 })} />);
      expect(threats()).toHaveTextContent('dashboard.security.openThreatsCount:2');
    });

    it('a read that failed says so instead of them', () => {
      render(<SecurityPostureCard security={{ ...left, error: new Error('boom') }} />);
      noNumber();
      expect(screen.getByTestId('dashboard-security-card').querySelector('.skeleton')).toBeNull();
      expect(screen.getByTestId('dashboard-security-card').querySelector('p')).not.toBeEmptyDOMElement();
    });
  });

  it('a later read that failed keeps the numbers of this organization', () => {
    render(<SecurityPostureCard security={{ ...loaded({ ...security, openFindings: 7 }), error: new Error('boom') }} />);
    expect(threats()).toHaveTextContent('dashboard.security.openThreatsCount:7');
  });

  it('0 is a number, not a missing one', () => {
    render(<SecurityPostureCard security={loaded({ ...security, openFindings: 0 })} />);
    expect(threats()).toHaveTextContent('dashboard.security.openThreatsCount:0');
    expect(threats()).toHaveAttribute('href', '/security/threats');
    expect(threats().parentElement).not.toHaveClass('text-destructive');
  });

  it('plain text without devices:read (R4)', () => {
    viewerRef.current = noPermViewer;
    render(<SecurityPostureCard security={loaded(security)} />);
    expect(screen.queryByTestId('dashboard-security-threats-link')).toBeNull();
    expect(screen.queryByTestId('dashboard-security-score-link')).toBeNull();
  });

  it('says that no device was measured instead of "At risk 0/100"', () => {
    render(<SecurityPostureCard security={loaded({ ...security, securityScore: null, atRiskDevices: 0 })} />);
    expect(screen.getByTestId('dashboard-security-not-measured')).toHaveTextContent('security:securityScoreDetailPage.notMeasuredTitle');
    expect(screen.queryByText('/100')).toBeNull();
    for (const word of ['good', 'fair', 'poor']) expect(screen.queryByText(`dashboard.security.${word}`)).toBeNull();
    expect(document.querySelector('[data-metric="security.atRisk"]')).toBeNull();
  });

  it('score and trend caption are section links; the sparkline and at-risk count stay text', () => {
    const withTrend = {
      ...security,
      trend: [
        { timestamp: '2026-10-01T00:00:00.000Z', score: 70 },
        { timestamp: '2026-10-02T00:00:00.000Z', score: 75 },
      ],
    };
    render(<SecurityPostureCard security={loaded(withTrend)} />);
    expect(hrefOf('dashboard-security-score-link')).toBe('/security/score');
    expect(hrefOf('dashboard-security-trend-link')).toBe('/security/trends');
    expect(DASHBOARD_METRICS['security.score'].kind).toBe('section');
    expect(DASHBOARD_METRICS['security.trendCaption'].kind).toBe('section');
    // Gate B #6: no list matches "N at risk" (dashboard.atRisk.test.ts in the API).
    expect(DASHBOARD_METRICS['security.atRisk'].kind).toBe('exempt');
    expect(screen.queryByTestId('dashboard-security-at-risk-link')).toBeNull();
    expect(document.querySelector('[data-metric="security.atRisk"]')!.tagName).toBe('SPAN');
  });
});
