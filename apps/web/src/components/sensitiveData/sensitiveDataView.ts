import { usePermissions } from '../../lib/permissions';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import type { Scan } from './ScanDrawer';

export const SENSITIVE_TABS = ['dashboard', 'findings', 'scans', 'policies'] as const;
export type SensitiveTab = (typeof SENSITIVE_TABS)[number];

/** The tab that an address names, or null: `#findings&risk=high` is the findings tab. */
export const tabOf = (hash: string) => parseHashGrammar(hash, SENSITIVE_TABS).tab as SensitiveTab | null;

/** The findings tab with these filters; the keys are those that `FindingsTab` reads. */
export const findingsHash = (filters: Partial<Record<'type' | 'risk' | 'status' | 'scan', string>> = {}) =>
  writeHashKeys('#findings', Object.fromEntries(Object.entries(filters).map(([key, value]) => [key, [value]])), SENSITIVE_TABS);

/** The scans tab with this scan open, over the page of the list that `list` names. */
export const scanHash = (scanId: string, list: { page?: string; size?: string } = {}) =>
  writeHashKeys('#scans', {
    ...Object.fromEntries(Object.entries(list).map(([key, value]) => [key, value ? [value] : null])),
    scan: [scanId],
  }, SENSITIVE_TABS);

/** What the lists call a scan. */
export const shortScanId = (scanId: string) => scanId.slice(0, 8);

/** The places that the device could not scan, each with what it was told there. */
export function placesOf({ summary }: Pick<Scan, 'summary'>) {
  const errors = summary?.agentSummary?.errors;
  return Array.isArray(errors) ? errors.filter((one) => one?.path || one?.error) : [];
}

/** The device says itself that it did not get through everything it was asked to scan. */
export const stoppedShort = (scan: Pick<Scan, 'summary'>): boolean =>
  Boolean(scan.summary?.agentSummary?.timedOut || scan.summary?.agentSummary?.partial) || placesOf(scan).length > 0;

export type ScanOutcome = 'nothing' | 'nothingSoFar' | 'readNothing';
/** What it means when a completed scan found nothing. An all-clear needs files that were read, and none that were passed over. */
export function outcomeOf(scan: Pick<Scan, 'summary'>): ScanOutcome {
  const { filesScanned, filesSkipped } = scan.summary?.agentSummary ?? {};
  if (filesScanned === 0) return 'readNothing';
  return filesScanned && filesSkipped === 0 && !stoppedShort(scan) ? 'nothing' : 'nothingSoFar';
}

/** Who may scan and change findings: what `POST /sensitive-data/scan` and `/remediate` ask for. */
export function useMayRunActions(): { mayRun: boolean; /** Known not to be allowed: not merely still being read. */ refused: boolean } {
  const { permissions, can } = usePermissions();
  const mayRun = can('devices', 'execute');
  return { mayRun, refused: permissions !== undefined && !mayRun };
}
