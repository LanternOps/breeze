import type { MobileSummary } from '../../../services/systems';
import type { FleetSegments } from '../../../components/FleetBar';
import { deriveFleetBarSegments } from '../../../components/fleetBarSegments';

/** What the strip knows about alerts, counted by `countIssues` (systems/issueRule.ts). */
export interface StripIssues {
  critical: number;
  warning: number;
}

/**
 * The Home fleet strip's line (#5141): "{online} online · {offline} offline ·
 * {issues}".
 *
 * `issues` is the two terms the Systems headline adds up: alerts that count as
 * issues, and open fleet-hygiene findings (#5364). `/mobile/summary` cannot
 * give the first one: its `active` counts every severity, so three low alerts
 * read "3 issues" here and "all healthy" one tap later. The strip counts the
 * alerts themselves instead, the same list the pill above it counts.
 *
 * `issues: null` means the alerts could not be read. The line then says
 * nothing about issues: "no issues" would be a guess.
 */
export function formatFleetStripCopy(
  summary: MobileSummary,
  issues: StripIssues | null,
  findingsCount = 0,
): string {
  const { online, offline } = summary.devices;
  const devices = `${online} online · ${offline} offline`;
  if (!issues) return devices;
  const count = issues.critical + issues.warning + findingsCount;
  const issuesPart = count === 0 ? 'no issues' : `${count} ${count === 1 ? 'issue' : 'issues'}`;
  return `${devices} · ${issuesPart}`;
}

/**
 * The strip's bar, through the mapping the Systems hero uses (#5364): offline
 * devices are amber on both. Findings are absent on both: they carry no
 * severity, only a count. `null`: the alerts are not known. Left out, every active
 * alert of the summary counts, as it has no severities; the strip always passes it.
 */
export function deriveStripFleetSegments(
  summary: MobileSummary,
  issues: StripIssues | null = { critical: 0, warning: summary.alerts.active },
): FleetSegments {
  const { total, offline, maintenance } = summary.devices;
  return deriveFleetBarSegments({
    total,
    offline,
    maintenance,
    criticalAlerts: issues?.critical ?? 0,
    warningAlerts: issues?.warning ?? 0,
  });
}
