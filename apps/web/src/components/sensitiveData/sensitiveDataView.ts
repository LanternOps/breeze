import { usePermissions } from '../../lib/permissions';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';

export const SENSITIVE_TABS = ['dashboard', 'findings', 'scans', 'policies'] as const;
export type SensitiveTab = (typeof SENSITIVE_TABS)[number];

/** The tab that an address names, or null: `#findings&risk=high` is the findings tab. */
export const tabOf = (hash: string) => parseHashGrammar(hash, SENSITIVE_TABS).tab as SensitiveTab | null;

/** The findings tab with these filters; the keys are those that `FindingsTab` reads. */
export const findingsHash = (filters: Partial<Record<'type' | 'risk' | 'status' | 'scan', string>> = {}) =>
  writeHashKeys('#findings', Object.fromEntries(Object.entries(filters).map(([key, value]) => [key, [value]])), SENSITIVE_TABS);

/** The scans tab with this scan open. */
export const scanHash = (scanId: string) => writeHashKeys('#scans', { scan: [scanId] }, SENSITIVE_TABS);

/** What the lists call a scan. */
export const shortScanId = (scanId: string) => scanId.slice(0, 8);

/** Who may scan and change findings: what `POST /sensitive-data/scan` and `/remediate` ask for. */
export function useMayRunActions(): { mayRun: boolean; /** Known not to be allowed: not merely still being read. */ refused: boolean } {
  const { permissions, can } = usePermissions();
  const mayRun = can('devices', 'execute');
  return { mayRun, refused: permissions !== undefined && !mayRun };
}
