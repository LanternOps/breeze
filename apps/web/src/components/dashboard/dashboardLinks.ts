// The one producer of dashboard click-through links (spec 2026-10-18 §3.6) and
// the registry of every number the dashboard renders (§3.1). The analytics page
// takes its links from here too (#15505).
//
// - Every href is built from the destination's OWN encoder (the Devices list's
//   `devicesListHref`, C8 keys), never by concatenating a hash string by hand,
//   so producer and consumer cannot drift.
// - Links never carry an org (R3): the org scope is ambient.
// - Each entry names the nav destination it opens; `visible` is the Sidebar's
//   own gate for that destination (R4), so a viewer who cannot open the page
//   sees plain text.
// - Numbers whose destination does not exist yet are registered `section` or
//   `exempt` with a reason; the alert / vulnerability / security / patch waves
//   flip them.
import type { FilterCondition } from '@breeze/shared';
import { deviceGroupDevicesHref, devicesListHash, devicesListHref } from '../devices/list/devicesHref';
import { withRemovedInHash } from '../devices/list/removedDevices';
import { encodeAlertsHash } from '../alerts/alertsHash';
import type { AlertSeverity, AlertStatus } from '../alerts/alertConfig';
import { encodeVulnHash, type VulnHashInput } from '../vulnerabilities/vulnHash';
import { filterOf } from '../security/threats/findingFilters';
import { THREATS_PATH, findingsHref } from '../security/threats/findingLinks';
import { encodeListFilter } from '../shared/list/useListHashState';
import { PATCH_LIST_HASH_PREFIX, encodePatchesHash, type ComplianceStatusFilter } from '../patches/patchesHash';
import { canOpenDestination, type NavDestinationGate, type NavViewer } from '../../lib/navVisibility';
import type { DeviceStats } from './types';

export type MetricKind = 'count' | 'affected' | 'section' | 'exempt';

/** What an href builder may read. Only what the registry actually needs. */
export interface DashboardData {
  devices?: DeviceStats | null;
  /** The device group a Device groups card row counts. */
  groupId?: string;
  /** The operating system an analytics row counts, as the API stores it. */
  os?: { osType: string; osVersion: string } | null;
  /** The open threats of all sources. Without it, or with null, the card counts only Breeze's own. */
  openFindings?: number | null;
  /** The start (UTC) of the week an enrollment count covers. */
  week?: Date | null;
}

export interface MetricDef {
  kind: MetricKind;
  /** null ⇒ no destination for this data (renders as text). */
  href?: (d: DashboardData) => string | null;
  visible?: (v: NavViewer) => boolean;
  reason?: string;
  /** Default `data-testid` for the rendered link (spec §9.3). */
  testId?: string;
}

// ---------------------------------------------------------------------------
// Destination gates: must equal the Sidebar item's gate for the same path
// (asserted in dashboardLinks.test.ts against the real nav arrays).
// ---------------------------------------------------------------------------
export const DESTINATION_GATES = {
  '/devices': { requiredPermission: { resource: 'devices', action: 'read' } },
  '/alerts': { requiredPermission: { resource: 'alerts', action: 'read' } },
  '/patches': { requiredPermission: { resource: 'devices', action: 'read' } },
  '/vulnerabilities': { requiredPermission: { resource: 'devices', action: 'read' } },
  '/security': { requiredPermission: { resource: 'devices', action: 'read' } },
  '/tickets': {
    requiredPermission: { resource: 'tickets', action: 'read' },
    requiresModule: 'service_management',
  },
} as const satisfies Record<string, NavDestinationGate>;

const gatedBy =
  (path: keyof typeof DESTINATION_GATES) =>
  (v: NavViewer): boolean =>
    canOpenDestination(DESTINATION_GATES[path], v);

// ---------------------------------------------------------------------------
// Href builders
// ---------------------------------------------------------------------------

/** `/devices` scoped to agents (what `/devices/stats` counts), optionally
 *  narrowed by one status condition. */
function devicesHref(status?: FilterCondition): string {
  return devicesListHref({ cls: 'agent', filter: status ? { operator: 'AND', conditions: [status] } : null });
}

const statusEquals = (value: 'online' | 'offline'): FilterCondition => ({
  field: 'status',
  operator: 'equals',
  value,
});

/** byStatus keys that are neither online nor offline (the legend's "Other"). */
function otherStatuses(d: DashboardData): string[] {
  const byStatus = d.devices?.byStatus ?? {};
  return Object.entries(byStatus)
    .filter(([key, count]) => key !== 'online' && key !== 'offline' && count > 0)
    .map(([key]) => key)
    .sort();
}

const DEVICES_GATE = gatedBy('/devices');

/** Agents of exactly one operating system type and version. */
function osVersionHref({ os }: DashboardData): string | null {
  // A blank value is none the list's filter can show or edit, so such a row opens no list.
  if (!os || os.osType.trim() === '' || os.osVersion.trim() === '') return null;
  return devicesListHref({
    cls: 'agent',
    filter: {
      operator: 'AND',
      conditions: [
        { field: 'osType', operator: 'equals', value: os.osType },
        { field: 'osVersion', operator: 'equals', value: os.osVersion },
      ],
    },
  });
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Agents enrolled in one UTC week. `between` takes in both its ends, so the
 * range ends at the last microsecond of the week (the resolution of the
 * column): a device enrolled as the next week starts is in that week alone.
 * The count keeps devices removed since, so the list shows them too.
 */
function weekEnrollmentsHref({ week }: DashboardData): string | null {
  if (!week || Number.isNaN(week.getTime())) return null;
  const lastMillisecond = new Date(week.getTime() + WEEK_MS - 1).toISOString();
  const value = { from: week.toISOString(), to: lastMillisecond.replace('.999Z', '.999999Z') };
  const hash = devicesListHash({
    cls: 'agent',
    filter: { operator: 'AND', conditions: [{ field: 'enrolledAt', operator: 'between', value }] },
  });
  return `/devices${withRemovedInHash(hash, true)}`;
}

/** An open alert: nobody has closed it, whether or not someone acknowledged it.
 *  Every alert number on the dashboard and in analytics counts this set
 *  (`/alerts/summary` openBySeverity), and so do the feed's rows. */
export const OPEN_ALERT_STATUSES = ['active', 'acknowledged'] as const satisfies readonly AlertStatus[];

/** Alerts page over the open alerts, optionally of one severity. */
const openAlertsHref = (severity?: AlertSeverity) => (): string =>
  `/alerts${encodeAlertsHash({ status: [...OPEN_ALERT_STATUSES], severity: severity ? [severity] : [] })}`;

/** Vulnerabilities page, CVE tab, over open findings. */
const vulnCvesHref = (filters: Omit<VulnHashInput, 'tab' | 'status'>): string =>
  `/vulnerabilities${encodeVulnHash({ tab: 'cves', status: 'open', ...filters })}`;

const alertsGate = gatedBy('/alerts');
const vulnGate = gatedBy('/vulnerabilities');

/** Patches page, compliance tab, optionally filtered to one device status. */
const patchesHref = (status?: ComplianceStatusFilter): string => `/patches${encodePatchesHash({ status })}`;
const patchesGate = gatedBy('/patches');

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------
export const DASHBOARD_METRICS = {
  // --- KPI strip -----------------------------------------------------------
  'kpi.totalDevices': {
    kind: 'count',
    href: () => devicesHref(),
    visible: DEVICES_GATE,
  },
  'kpi.online': {
    kind: 'count',
    href: () => devicesHref(statusEquals('online')),
    visible: DEVICES_GATE,
  },
  'kpi.critical': {
    kind: 'count',
    href: openAlertsHref('critical'),
    visible: alertsGate,
  },
  'kpi.high': {
    kind: 'count',
    href: openAlertsHref('high'),
    visible: alertsGate,
  },
  'kpi.medium': {
    kind: 'count',
    href: openAlertsHref('medium'),
    visible: alertsGate,
  },
  'kpi.tickets': {
    kind: 'count',
    href: () => '/tickets',
    visible: gatedBy('/tickets'),
  },
  'kpi.ticketsUnassigned': {
    kind: 'exempt',
    reason: 'Sub-line inside a whole-tile link; a tile never contains a second interactive element.',
  },
  'kpi.patchCompliance': {
    // The tile and the /patches headline are the same devicePercent from the
    // same GET /patches/compliance (#9791 C, Decision 4).
    kind: 'count',
    href: () => patchesHref(),
    visible: patchesGate,
  },

  // --- Alerts feed header --------------------------------------------------
  'alerts.criticalCount': {
    kind: 'count',
    href: openAlertsHref('critical'),
    visible: alertsGate,
    testId: 'dashboard-alerts-critical-count-link',
  },
  'alerts.highCount': {
    kind: 'count',
    href: openAlertsHref('high'),
    visible: alertsGate,
    testId: 'dashboard-alerts-high-count-link',
  },
  'alerts.mediumCount': {
    kind: 'count',
    href: openAlertsHref('medium'),
    visible: alertsGate,
    testId: 'dashboard-alerts-medium-count-link',
  },
  'alerts.shownOfTotal': {
    // The total of the read the rows come from.
    kind: 'count',
    href: openAlertsHref(),
    visible: alertsGate,
    testId: 'dashboard-alerts-shown-link',
  },

  // --- Fleet card ----------------------------------------------------------
  'fleet.title': {
    kind: 'section',
    href: () => devicesHref(),
    visible: DEVICES_GATE,
    testId: 'dashboard-fleet-title-link',
  },
  'fleet.headerOnline': {
    kind: 'exempt',
    reason: 'The legend below carries the same numbers as links.',
  },
  'fleet.legend.online': {
    kind: 'count',
    href: () => devicesHref(statusEquals('online')),
    visible: DEVICES_GATE,
    testId: 'dashboard-fleet-legend-online-link',
  },
  'fleet.legend.offline': {
    kind: 'count',
    href: () => devicesHref(statusEquals('offline')),
    visible: DEVICES_GATE,
    testId: 'dashboard-fleet-legend-offline-link',
  },
  'fleet.legend.other': {
    kind: 'count',
    href: (d) => {
      const rest = otherStatuses(d);
      return rest.length === 0 ? null : devicesHref({ field: 'status', operator: 'in', value: rest });
    },
    visible: DEVICES_GATE,
    testId: 'dashboard-fleet-legend-other-link',
  },
  'fleet.viewOffline': {
    kind: 'count',
    href: () => devicesHref(statusEquals('offline')),
    visible: DEVICES_GATE,
    testId: 'dashboard-fleet-view-offline-link',
  },

  // --- Security card -------------------------------------------------------
  'security.title': {
    kind: 'section',
    href: () => '/security',
    visible: gatedBy('/security'),
    testId: 'dashboard-security-title-link',
  },
  'security.score': {
    kind: 'section',
    href: () => '/security/score',
    visible: gatedBy('/security'),
    testId: 'dashboard-security-score-link',
    reason: 'A score is not an entity count; opens the score breakdown page.',
  },
  'security.trendCaption': {
    kind: 'section',
    href: () => '/security/trends',
    visible: gatedBy('/security'),
    testId: 'dashboard-security-trend-link',
    reason: 'Sparkline samples are not entities; the caption opens the trends page. The sparkline itself stays plain.',
  },
  'security.atRisk': {
    kind: 'exempt',
    reason:
      'Gate B #6: "at risk" is posture riskLevel medium|high; no web list reproduces it (the /devices/posture report partitions by management-product freshness). Pinned by apps/api security/dashboard.atRisk.test.ts.',
  },
  'security.threats': {
    kind: 'count',
    // The list as it opens is what `openFindings` counts. `activeThreats` counts Breeze's own.
    // Null: the person names no organization and has none, and the list refuses a request without one.
    href: ({ openFindings }) => {
      if (openFindings === null) return null;
      return openFindings === undefined ? findingsHref(filterOf({ source: ['breeze'] })) : THREATS_PATH;
    },
    visible: gatedBy('/security'),
    testId: 'dashboard-security-threats-link',
  },

  // --- Patch card ----------------------------------------------------------
  'patch.title': {
    kind: 'section',
    href: () => '/patches',
    visible: patchesGate,
    testId: 'dashboard-patch-title-link',
  },
  'patch.headline': {
    kind: 'exempt',
    reason: 'Same devicePercent as the KPI tile, which carries the count link to /patches.',
  },
  'patch.devicesCompliant': {
    kind: 'count',
    href: () => patchesHref('compliant'),
    visible: patchesGate,
    testId: 'dashboard-patch-compliant-link',
  },
  'patch.devicesNonCompliant': {
    kind: 'count',
    href: () => patchesHref('needs-patches'),
    visible: patchesGate,
    testId: 'dashboard-patch-noncompliant-link',
  },
  'patch.devicesNotScanned': {
    kind: 'count',
    href: () => patchesHref('not-scanned'),
    visible: patchesGate,
    testId: 'dashboard-patch-not-scanned-link',
  },
  'patch.installed': {
    kind: 'exempt',
    reason: 'Counts device×patch rows; no list shows that grain.',
  },
  'patch.pending': {
    kind: 'exempt',
    reason: 'Counts device×patch rows; the affected link "View devices with pending patches" carries the destination.',
  },
  'patch.viewPendingDevices': {
    kind: 'affected',
    href: () => patchesHref('needs-patches'),
    visible: patchesGate,
    testId: 'dashboard-patch-pending-devices-link',
  },
  'patch.failed': {
    kind: 'exempt',
    reason: 'Counts device×patch rows; the affected link "View devices with failed patches" carries the destination.',
  },
  'patch.viewFailedDevices': {
    kind: 'affected',
    href: () => patchesHref('failed'),
    visible: patchesGate,
    testId: 'dashboard-patch-failed-devices-link',
  },
  'patch.criticalPending': {
    kind: 'exempt',
    reason: 'Counts pending critical patches; the affected link "View devices with critical patches" carries the destination.',
  },
  'patch.viewCriticalDevices': {
    kind: 'affected',
    href: () => patchesHref('critical'),
    visible: patchesGate,
    testId: 'dashboard-patch-critical-devices-link',
  },
  'patch.unratedPending': {
    kind: 'exempt',
    reason: 'Counts device×patch rows; the affected link "View the patches without a rating" carries the destination.',
  },
  'patch.viewUnratedPatches': {
    kind: 'affected',
    href: () => `/patches#patches&${PATCH_LIST_HASH_PREFIX}.filters=${encodeURIComponent(encodeListFilter({
      operator: 'AND',
      conditions: [{ field: 'severity', operator: 'equals', value: 'unrated' }],
    }))}`,
    visible: patchesGate,
    testId: 'dashboard-patch-unrated-patches-link',
  },
  'patch.imagesNotChecked': {
    kind: 'exempt',
    reason: 'Container-image freshness has no list.',
  },

  // --- Vulnerabilities card ------------------------------------------------
  'vuln.title': {
    kind: 'section',
    href: () => '/vulnerabilities',
    visible: gatedBy('/vulnerabilities'),
    testId: 'dashboard-vuln-title-link',
  },
  'vuln.openFindings': {
    kind: 'exempt',
    reason: 'Counts findings, but the CVE list groups them; the affected link "View open CVEs" carries the destination.',
  },
  'vuln.viewOpen': {
    kind: 'affected',
    href: () => vulnCvesHref({}),
    visible: vulnGate,
    testId: 'dashboard-vuln-open-link',
  },
  'vuln.criticalOpen': {
    kind: 'exempt',
    reason: 'Counts findings, but the CVE list groups them; the affected link "View critical CVEs" carries the destination.',
  },
  'vuln.viewCritical': {
    kind: 'affected',
    href: () => vulnCvesHref({ severity: 'critical' }),
    visible: vulnGate,
    testId: 'dashboard-vuln-critical-link',
  },
  'vuln.kevCves': {
    kind: 'count',
    href: () => vulnCvesHref({ kev: true }),
    visible: vulnGate,
    testId: 'dashboard-vuln-kev-link',
  },
  'vuln.kevDevices': {
    kind: 'exempt',
    reason: 'Device count has no matching list.',
  },
  'vuln.patchReady': {
    kind: 'exempt',
    reason: 'Counts findings, but the CVE list groups them; the affected link "View patch-ready CVEs" carries the destination.',
  },
  // PENDING #9576 (unifies "is there a patch?"): `patchAvailable=1` resolves against today's main
  // definition. Re-run the `vuln.viewPatchReady` parity case in countParity.alertsVulns.test.tsx when it lands.
  'vuln.viewPatchReady': {
    kind: 'affected',
    href: () => vulnCvesHref({ patchAvailable: true }),
    visible: vulnGate,
    testId: 'dashboard-vuln-patch-ready-link',
  },

  // --- Device groups card (#13139) -----------------------------------------
  'dashboardGroups.count': {
    // The count is POST /devices/query/counts over the state this link opens
    // (dashboardGroupCounts.ts), so it equals the list's rows.
    kind: 'count',
    href: (d) => (d.groupId ? deviceGroupDevicesHref(d.groupId) : null),
    visible: DEVICES_GATE,
  },
  'dashboardGroups.otherOrgs': {
    kind: 'exempt',
    reason: "Counts the user's own dashboard settings (groups of other organizations), not devices.",
  },

  // --- Analytics page (#15505) ---------------------------------------------
  // Its other numbers are the dashboard's own: kpi.*, fleet.legend.offline.
  'analytics.lowAlerts': {
    kind: 'count',
    href: openAlertsHref('low'),
    visible: alertsGate,
  },
  'analytics.osVersion': {
    kind: 'count',
    href: osVersionHref,
    visible: DEVICES_GATE,
  },
  'analytics.weekEnrollments': {
    kind: 'count',
    href: weekEnrollmentsHref,
    visible: DEVICES_GATE,
  },
} as const satisfies Record<string, MetricDef>;

export type MetricKey = keyof typeof DASHBOARD_METRICS;

/** The registered href for a key given the data on screen, or null. */
export function metricHref(key: MetricKey, data: DashboardData = {}): string | null {
  const def: MetricDef = DASHBOARD_METRICS[key];
  return def.href ? def.href(data) : null;
}

/** The same href, or null for a viewer who cannot open its destination (R4). */
export function visibleMetricHref(key: MetricKey, viewer: NavViewer, data: DashboardData = {}): string | null {
  const def: MetricDef = DASHBOARD_METRICS[key];
  return def.visible && !def.visible(viewer) ? null : metricHref(key, data);
}
