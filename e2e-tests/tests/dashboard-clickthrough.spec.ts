import { test, expect } from '../fixtures';
import { DashboardPage } from '../pages/DashboardPage';
import { DevicesPage } from '../pages/DevicesPage';
import { AlertsPage } from '../pages/AlertsPage';
import { PatchesPage } from '../pages/PatchesPage';
import { VulnerabilitiesPage } from '../pages/VulnerabilitiesPage';
import { waitForAppReady } from '../pages/hydration';
import { skipProductTour } from '../helpers/productTour';
import type { Locator, Page } from '@playwright/test';

// Dashboard click-through journeys (#9791 wave E1). Read-only against the
// seeded fixtures (seed-fixtures.sql): two online agents, one critical + one
// medium active alert, two devices with pending patches, one open KEV CVE.

const WINDOWS_DEVICE = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';

/** First integer run in an element's text, thousands separators stripped. */
async function firstInt(el: Locator): Promise<number> {
  // innerText keeps the block boundaries ("Online\n3\n100%"); textContent would
  // glue the label, number and percentage into "Online3100%".
  const text = await el.innerText();
  const m = /\d[\d,]*/.exec(text);
  if (!m) throw new Error(`no number in "${text}"`);
  return parseInt(m[0].replace(/,/g, ''), 10);
}

const hash = (page: Page) => new URL(page.url()).hash;

type Row = { testId: string; href: RegExp; required: boolean };

const ALERT_LIST = /\/alerts#filters=[\w-]+$/;
const DEV_ONLINE = /\/devices#filters=.+&class=agent$/;
const DEV_OFFLINE = DEV_ONLINE;

/** Values of one field inside a `filters=<base64url JSON>` href (the lists' shared key, #13852 W3a4, #14888). */
function filterValues(href: string, field: string): string[] {
  const raw = /filters=([^&]+)/.exec(href)?.[1];
  if (!raw) return [];
  const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
    conditions?: Array<{ field: string; value: unknown }>;
  };
  return (parsed.conditions ?? []).filter((c) => c.field === field).flatMap((c) => c.value).map(String);
}

const EXPECTED_STATUS: Record<string, string> = {
  'dashboard-online-card': 'online',
  'dashboard-fleet-legend-online-link': 'online',
  'dashboard-fleet-legend-offline-link': 'offline',
  'dashboard-fleet-view-offline-link': 'offline',
};
/** The severity of each alerts link; every one of them opens the open alerts. */
const EXPECTED_SEVERITY: Record<string, string> = {
  'dashboard-critical-card': 'critical',
  'dashboard-high-card': 'high',
  'dashboard-medium-card': 'medium',
  'dashboard-alerts-critical-count-link': 'critical',
  'dashboard-alerts-high-count-link': 'high',
  'dashboard-alerts-medium-count-link': 'medium',
};
const DEV_ALL = /\/devices#class=agent$/;

// The R2 drift guard: every dashboard link the registry promises, with the
// destination it must keep. `required` rows have seeded data behind them, so an
// unlinked <span> there is a regression, not "no data".
const INVENTORY: Row[] = [
  { testId: 'dashboard-total-devices-card', href: DEV_ALL, required: true },
  { testId: 'dashboard-online-card', href: DEV_ONLINE, required: true },
  { testId: 'dashboard-critical-card', href: ALERT_LIST, required: true },
  { testId: 'dashboard-high-card', href: ALERT_LIST, required: true },
  { testId: 'dashboard-medium-card', href: ALERT_LIST, required: true },
  { testId: 'dashboard-patch-card', href: /\/patches#compliance$/, required: true },
  { testId: 'dashboard-alerts-critical-count-link', href: ALERT_LIST, required: true },
  { testId: 'dashboard-alerts-high-count-link', href: ALERT_LIST, required: false },
  { testId: 'dashboard-alerts-medium-count-link', href: ALERT_LIST, required: true },
  { testId: 'dashboard-fleet-legend-online-link', href: DEV_ONLINE, required: true },
  { testId: 'dashboard-fleet-legend-offline-link', href: DEV_OFFLINE, required: false },
  { testId: 'dashboard-fleet-legend-other-link', href: DEV_ONLINE, required: false },
  { testId: 'dashboard-fleet-view-offline-link', href: DEV_OFFLINE, required: false },
  { testId: 'dashboard-fleet-title-link', href: DEV_ALL, required: false },
  { testId: 'dashboard-patch-compliant-link', href: /\/patches#compliance&status=compliant$/, required: true },
  { testId: 'dashboard-patch-noncompliant-link', href: /\/patches#compliance&status=needs-patches$/, required: true },
  { testId: 'dashboard-patch-pending-devices-link', href: /\/patches#compliance&status=needs-patches$/, required: false },
  { testId: 'dashboard-patch-failed-devices-link', href: /\/patches#compliance&status=failed$/, required: false },
  { testId: 'dashboard-patch-critical-devices-link', href: /\/patches#compliance&status=critical$/, required: false },
  { testId: 'dashboard-patch-title-link', href: /\/patches/, required: false },
  { testId: 'dashboard-vuln-open-link', href: /\/vulnerabilities#cves&status=open$/, required: true },
  { testId: 'dashboard-vuln-critical-link', href: /\/vulnerabilities#cves&status=open&severity=critical$/, required: false },
  { testId: 'dashboard-vuln-kev-link', href: /\/vulnerabilities#cves&status=open&kev=1$/, required: false },
  { testId: 'dashboard-vuln-patch-ready-link', href: /\/vulnerabilities#cves&status=open&patchAvailable=1$/, required: false },
  { testId: 'dashboard-vuln-title-link', href: /\/vulnerabilities/, required: false },
  { testId: 'dashboard-security-threats-link', href: /\/security\/vulnerabilities#status=active$/, required: false },
  { testId: 'dashboard-security-score-link', href: /\/security\/score$/, required: false },
  { testId: 'dashboard-security-trend-link', href: /\/security\/trends$/, required: false },
  { testId: 'dashboard-security-title-link', href: /\/security$/, required: false },
];

test.describe('Dashboard click-through', () => {
  test.beforeEach(({ authedPage }) => skipProductTour(authedPage));

  test('link inventory: every registry link keeps its destination', async ({ authedPage }) => {
    const dashboard = new DashboardPage(authedPage);
    await dashboard.goto();
    // Tiles render after the summary fetches; wait for the first required link.
    await expect(dashboard.link('dashboard-online-card')).toHaveAttribute('href', /.+/, { timeout: 15_000 });
    await expect(dashboard.noncompliantLink()).toBeVisible({ timeout: 15_000 });
    await expect(dashboard.vulnOpenLink()).toBeVisible({ timeout: 15_000 });

    for (const row of INVENTORY) {
      const el = dashboard.link(row.testId);
      if ((await el.count()) === 0) {
        expect(row.required, `${row.testId} is required but not rendered`).toBe(false);
        continue;
      }
      const href = await el.first().getAttribute('href');
      if (href === null) {
        expect(row.required, `${row.testId} rendered but not linked (no href)`).toBe(false);
        continue;
      }
      expect(href, `${row.testId} href`).toMatch(row.href);
      const want = EXPECTED_STATUS[row.testId];
      if (want) expect(filterValues(href, 'status'), `${row.testId} status filter`).toEqual([want]);
      const severity = EXPECTED_SEVERITY[row.testId];
      if (severity) {
        expect(filterValues(href, 'severity'), `${row.testId} severity filter`).toEqual([severity]);
        expect(filterValues(href, 'status'), `${row.testId} status filter`).toEqual(['active', 'acknowledged']);
      }
    }

    // The alerts feed and the KPI tiles read one openBySeverity source.
    const crit = await dashboard.link('dashboard-critical-card').getAttribute('href');
    const warn = await dashboard.link('dashboard-medium-card').getAttribute('href');
    const feedCrit = dashboard.link('dashboard-alerts-critical-count-link');
    const feedWarn = dashboard.link('dashboard-alerts-medium-count-link');
    if ((await feedCrit.count()) > 0) await expect(feedCrit).toHaveAttribute('href', crit!);
    if ((await feedWarn.count()) > 0) await expect(feedWarn).toHaveAttribute('href', warn!);
  });

  test('Online tile → devices list: filtered to online agents, count equals the tile', async ({ authedPage }) => {
    const dashboard = new DashboardPage(authedPage);
    const devices = new DevicesPage(authedPage);
    await dashboard.goto();
    const tile = dashboard.onlineCard();
    await expect(tile, 'Online tile href (missing or wrong destination)').toHaveAttribute('href', DEV_ONLINE, {
      timeout: 15_000,
    });
    const tileCount = await firstInt(tile);
    expect(tileCount).toBeGreaterThanOrEqual(1);

    await tile.click();
    await waitForAppReady(authedPage, 'devices-heading');

    // The new list is the default: it mirrors the link's keys into the old ones too, so assert the new keys.
    expect(hash(authedPage)).toContain('class=agent');
    expect(hash(authedPage)).toContain('filters=');
    expect(filterValues(hash(authedPage), 'status'), 'status filter in the landed hash').toEqual(['online']);
    await expect(devices.listTable()).toBeVisible({ timeout: 15_000 });
    // The class segment only renders when the org also has non-agent devices
    // (all-agent fleets hide it), so assert its state only when it is shown.
    if ((await devices.agentSegment().count()) > 0) {
      await expect(devices.agentSegment()).toHaveAttribute('aria-pressed', 'true');
    }
    await expect(devices.listPagerRange()).toHaveText(/of\s+\d/, { timeout: 15_000 });
    // The pager range reads "{from}–{to} of {total}": the total is the filtered match count.
    const total = await devices.listTotal();
    expect(total, 'devices list total vs Online tile').toBe(tileCount);
    // Parity cannot tell a dropped status filter from a kept one when every agent is online
    // (seed-sites-reachability.sql adds an offline agent that makes it discriminating), so
    // the whole-fleet total is not available here any more; the landed filter hash is the guard.

  });

  test('Critical tile → alerts list: open critical alerts only', async ({ authedPage }) => {
    const dashboard = new DashboardPage(authedPage);
    const alerts = new AlertsPage(authedPage);
    await dashboard.goto();
    const tile = dashboard.criticalCard();
    await expect(tile, 'Critical tile not linked (rendered without href)').toHaveAttribute('href', ALERT_LIST, {
      timeout: 15_000,
    });
    // Parity not asserted: the alerts list has no testid'd total (gap).
    expect(await firstInt(tile)).toBeGreaterThanOrEqual(1);

    await tile.click();
    await expect(alerts.subtitle()).toBeVisible({ timeout: 15_000 });

    expect(filterValues(hash(authedPage), 'severity')).toEqual(['critical']);
    expect(filterValues(hash(authedPage), 'status')).toEqual(['active', 'acknowledged']);
    await expect(alerts.filterChip('severity')).toBeVisible();
    await expect(alerts.filterChip('status')).toBeVisible();
  });

  test('Patch non-compliant link → compliance list filtered to needs-patches', async ({ authedPage }) => {
    const dashboard = new DashboardPage(authedPage);
    const patches = new PatchesPage(authedPage);
    await dashboard.goto();
    const link = dashboard.noncompliantLink();
    await expect(link).toBeVisible({ timeout: 15_000 });
    await expect(link).toHaveAttribute('href', /#compliance&status=needs-patches$/);
    const n = await firstInt(link);
    expect(n).toBeGreaterThanOrEqual(2);

    await link.click();
    await expect(patches.complianceTab()).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });

    expect(hash(authedPage)).toContain('compliance');
    await expect(patches.compliancePager()).toBeVisible({ timeout: 15_000 });
    // The link's status is the list's own filter (#13852): pager total + seeded row stand in for it.
    expect(await patches.pagerTotal(), 'compliance pager total vs dashboard link').toBe(n);
    await expect(patches.complianceRow(WINDOWS_DEVICE)).toBeVisible();
  });

  test('Vuln "open CVEs" link → CVE list filtered to open', async ({ authedPage }) => {
    const dashboard = new DashboardPage(authedPage);
    const vulns = new VulnerabilitiesPage(authedPage);
    await dashboard.goto();
    const link = dashboard.vulnOpenLink();
    await expect(link).toBeVisible({ timeout: 15_000 });
    await expect(link).toHaveAttribute('href', /#cves&status=open$/);

    await link.click();
    await expect(vulns.tabCves()).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });

    expect(hash(authedPage)).toBe('#cves&status=open');
    await expect(vulns.tabPanelCves()).toBeVisible();
    await expect(vulns.filterStatus()).toHaveValue('open');
    await expect(vulns.cveRows().first()).toBeVisible({ timeout: 15_000 });
    expect(await vulns.cveRows().count()).toBeGreaterThanOrEqual(1);
  });
});
