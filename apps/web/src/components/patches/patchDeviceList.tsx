/**
 * What the Patches compliance tab gives the shared device list: the `patch`
 * projection for the selected update ring, its columns, filter fields and
 * quick filters, and the hash keys a dashboard link uses.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b.
 */
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { RotateCcw } from 'lucide-react';
import type {
  DeviceListPatchProjection,
  DeviceListQuery,
  FilterCondition,
  FilterConditionGroup,
  FilterFieldDefinition,
  FilterOperator,
} from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { MissingValue } from '../shared/states/MissingValue';
import type { ListColumn } from '../shared/list/types';
import { encodeListFilter } from '../shared/list/useListHashState';
import type { ComplianceSummary } from './PatchComplianceSummaryBar';
import { formatLastActivity, formatPatchRelativeTime } from './patchActivity';
import { COMPLIANCE_LIST_HASH_PREFIX, PATCHES_TABS, heldFilterValue, parsePatchesHash, type ComplianceStatusFilter } from './patchesHash';
import { PATCH_CHIP } from './patchChips';
import { formatNumber } from '@/lib/i18n/format';

// Keys are namespace-qualified (`patches:`) so the key-usage guard resolves them;
// this module has no useTranslation() of its own.
type T = TFunction<'patches'>;

/** Preference key of the compliance list. */
export const PATCH_COMPLIANCE_LIST_ID = 'patches.compliance';

/** Most critical patches first, then most outstanding, then devices that are not compliant. */
export const PATCH_COMPLIANCE_DEFAULT_SORT = { key: 'patch.attention', dir: 'desc' } as const;

/** The projection request: every patch the device reports, or only those approved for one update ring. */
export function patchInclude(ringId: string | null | undefined): NonNullable<DeviceListQuery['include']> {
  return [{ name: 'patch', args: ringId ? { ringId } : {} }];
}

/** The row's patch counts; null for a network or manual row, which has none. */
export function patchProjection(row: DeviceRow): DeviceListPatchProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.patch as DeviceListPatchProjection | undefined) ?? null;
}

/**
 * Whether a patch install would take the device: the server's own rule
 * (`installable`, the rule of `POST /patches/install`), not the counts of the
 * ring shown, so ticked rows and "all matching" offer Install on the same
 * devices (#14586).
 */
export function hasInstallablePatches(row: DeviceRow): boolean {
  return patchProjection(row)?.installable === true;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** Each status of a `#compliance&status=…` link as a filter the list sends to the server. */
export const COMPLIANCE_STATUS_CONDITIONS: Readonly<Record<ComplianceStatusFilter, FilterCondition>> = {
  'needs-patches': { field: 'patch.compliant', operator: 'equals', value: false },
  critical: { field: 'patch.critical', operator: 'greaterThan', value: 0 },
  failed: { field: 'patch.failed', operator: 'greaterThan', value: 0 },
  reboot: { field: 'system.rebootRequired', operator: 'equals', value: true },
  'third-party': { field: 'patch.thirdParty', operator: 'greaterThan', value: 0 },
  compliant: { field: 'patch.compliant', operator: 'equals', value: true },
  // The value is null on a device that never sent a patch scan.
  'not-scanned': { field: 'patch.compliant', operator: 'isNull', value: '' },
};

/** The quick filters, with the device count of each once the summary has loaded. */
export function complianceQuickFilters(t: T, counts: ComplianceSummary['counts'] | null): QuickFilter[] {
  const entries: Array<[ComplianceStatusFilter, string, number | undefined]> = [
    ['needs-patches', t('patches:patchComplianceView.quickFilters.needsPatches'), counts?.needsPatches],
    ['critical', t('patches:patchComplianceView.quickFilters.critical'), counts?.critical],
    ['failed', t('patches:patchComplianceView.quickFilters.failed'), counts?.failed],
    ['reboot', t('patches:patchComplianceView.quickFilters.reboot'), counts?.reboot],
    ['third-party', t('patches:patchComplianceView.quickFilters.thirdParty'), counts?.thirdParty],
    ['compliant', t('patches:patchComplianceView.quickFilters.compliant'), counts?.compliant],
    ['not-scanned', t('patches:patchComplianceView.quickFilters.notScanned'), counts?.notScanned],
  ];
  return entries.map(([id, label, count]) => ({ id, label, count, condition: COMPLIANCE_STATUS_CONDITIONS[id] }));
}

const COUNT_OPERATORS: FilterOperator[] = [
  'greaterThan', 'greaterThanOrEquals', 'equals', 'notEquals', 'lessThan', 'lessThanOrEquals',
];
const TIME_OPERATORS: FilterOperator[] = ['withinLast', 'notWithinLast', 'before', 'after', 'isNull', 'isNotNull'];

/**
 * The devices that still need one patch: those behind the patch's number of
 * devices. The page sets it from the address; `patchFilterFields` does not
 * offer it, as nobody types a patch's id.
 */
export const missingPatchFilter = (patchId: string): FilterConditionGroup => ({
  operator: 'AND',
  conditions: [{ field: 'patch.missing', operator: 'equals', value: patchId }],
});

/** The projection's filter fields (`deviceListQuery/projections/patch.ts` in the API), in the order of the columns. */
export function patchFilterFields(t: T): FilterFieldDefinition[] {
  const field = (
    key: string,
    label: string,
    type: FilterFieldDefinition['type'],
    operators: FilterOperator[],
  ): FilterFieldDefinition => ({ key: `patch.${key}`, label, category: 'patches', type, operators });
  return [
    field('compliant', t('patches:patchComplianceView.fields.compliant'), 'boolean', ['equals', 'notEquals', 'isNull', 'isNotNull']),
    field('pending', t('patches:patchComplianceView.fields.pending'), 'number', COUNT_OPERATORS),
    field('approved', t('patches:patchComplianceView.fields.approved'), 'number', COUNT_OPERATORS),
    field('awaitingApproval', t('patches:patchComplianceView.fields.awaitingApproval'), 'number', COUNT_OPERATORS),
    field('failed', t('patches:patchComplianceView.fields.failed'), 'number', COUNT_OPERATORS),
    field('os', t('patches:patchComplianceView.fields.os'), 'number', COUNT_OPERATORS),
    field('thirdParty', t('patches:patchComplianceView.fields.thirdParty'), 'number', COUNT_OPERATORS),
    field('critical', t('patches:patchComplianceView.fields.critical'), 'number', COUNT_OPERATORS),
    field('important', t('patches:patchComplianceView.fields.important'), 'number', COUNT_OPERATORS),
    field('staleImages', t('patches:patchComplianceView.fields.staleImages'), 'number', COUNT_OPERATORS),
    field('lastActivity', t('patches:patchComplianceView.fields.lastActivity'), 'datetime', TIME_OPERATORS),
    field('lastInstalledAt', t('patches:patchComplianceView.fields.lastInstalledAt'), 'datetime', TIME_OPERATORS),
    field('lastScannedAt', t('patches:patchComplianceView.fields.lastScannedAt'), 'datetime', TIME_OPERATORS),
  ];
}

/**
 * The hash with a link's `status=` turned into the list's own filter, or null
 * when the hash names no status (or `all`). The link's filter replaces one the
 * list had (and its page); every other key stays. A status it does not know,
 * and a list filter that cannot be read, stay unreadable: the list holds.
 */
export function adoptStatusLink(hash: string): string | null {
  const { tab, params } = parseHashGrammar(hash, PATCHES_TABS);
  // Only a link into this tab: a hash change towards another tab is that tab's.
  if (tab !== null && tab !== 'compliance') return null;
  if (params.status === undefined || params.status.every((value) => value === 'all')) return null;
  const { status } = parsePatchesHash(hash);
  const held = heldFilterValue(hash, COMPLIANCE_LIST_HASH_PREFIX);
  const filters =
    params.status.length === 1 && status !== null
      ? encodeListFilter({ operator: 'AND', conditions: [COMPLIANCE_STATUS_CONDITIONS[status]] })
      : // `old:` is no filter value, so the list reads it as one it cannot read (`legacyFilterKeys.ts`).
        `old:status=${params.status.join(',')}`;
  return writeHashKeys(
    hash,
    {
      status: null,
      [`${COMPLIANCE_LIST_HASH_PREFIX}.filters`]: [held ?? filters],
      [`${COMPLIANCE_LIST_HASH_PREFIX}.page`]: null,
    },
    PATCHES_TABS,
  );
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

const TONES = {
  green: PATCH_CHIP.good,
  orange: PATCH_CHIP.warn,
  red: PATCH_CHIP.bad,
  violet: PATCH_CHIP.late,
} as const;

function Pill({ tone, testId, children }: { tone: keyof typeof TONES; testId?: string; children: ReactNode }) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

/** A network or manual row takes no patches. */
const NOT_APPLICABLE = <MissingValue reason="notApplicable" />;
const NOT_REPORTED = <MissingValue reason="notReported" />;
const UNKNOWN = <MissingValue reason="unknown" />;

const isReadable = (iso: string) => !Number.isNaN(Date.parse(iso));

function statusCell(row: DeviceRow, t: T): ReactNode {
  const patch = patchProjection(row);
  if (!patch) return NOT_APPLICABLE;
  const testId = `compliance-${row.id}-status`;
  if (patch.compliant === null) {
    return <span className="text-xs text-muted-foreground" data-testid={testId}>{t('patches:patchComplianceView.status.notScanned')}</span>;
  }
  if (patch.compliant) return <Pill tone="green" testId={testId}>{t('patches:patchComplianceView.status.ok')}</Pill>;
  return (
    <Pill tone={patch.critical > 0 ? 'red' : 'orange'} testId={testId}>
      {/* A device can be non-compliant for a container image alone, with no patch outstanding. */}
      {patch.pending > 0
        ? t('patches:patchComplianceView.status.outstanding', { count: patch.pending, formatted: formatNumber(patch.pending) })
        : t('patches:patchComplianceView.status.imagesBehind', { count: patch.staleImages, formatted: formatNumber(patch.staleImages) })}
    </Pill>
  );
}

function rebootCell(row: DeviceRow, t: T): ReactNode {
  if (row.class !== 'agent') return NOT_APPLICABLE;
  if (!row.pendingReboot) {
    // The agent has no signal on a Mac and sends false (`reboot_detect_other.go`).
    return row.pendingReboot === false && row.os !== 'macos' ? <MissingValue reason="none" /> : NOT_REPORTED;
  }
  if (row.status !== 'offline') {
    return (
      <Pill tone="orange" testId={`compliance-${row.id}-pending-reboot`}>
        <RotateCcw className="h-3 w-3" aria-hidden="true" />
        {t('patches:patchComplianceView.reboot.yes')}
      </Pill>
    );
  }
  // Offline: the flag is as old as the last check-in, so it stays visible but
  // muted, with its age (#2219).
  return (
    <span
      data-testid={`compliance-${row.id}-pending-reboot-stale`}
      title={t('patches:patchComplianceView.reboot.offlineTitle')}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
    >
      <RotateCcw className="h-3 w-3" aria-hidden="true" />
      {row.lastSeenAt && isReadable(row.lastSeenAt)
        ? t('patches:patchComplianceView.reboot.yesAsOf', { time: formatPatchRelativeTime(row.lastSeenAt, t) })
        : t('patches:patchComplianceView.reboot.yes')}
    </span>
  );
}

/**
 * No patch data at all: never scanned, or known only for a stale container
 * image, which makes a device non-compliant without a patch scan.
 */
function hasNoPatchData(patch: DeviceListPatchProjection): boolean {
  if (patch.lastInstalledAt !== null || patch.lastScannedAt !== null || patch.pending > 0) return false;
  return patch.compliant !== true;
}

function lastInstalledCell(row: DeviceRow, t: T): ReactNode {
  const patch = patchProjection(row);
  if (!patch) return NOT_APPLICABLE;
  if (hasNoPatchData(patch)) return NOT_REPORTED;
  const installed = patch.lastInstalledAt;
  if (installed !== null && !isReadable(installed)) return UNKNOWN;
  return (
    <span
      className="whitespace-nowrap text-xs text-muted-foreground"
      // The value covers dated installs only: not every source records a date.
      title={installed === null ? t('patches:patchComplianceView.activity.neverHint') : formatDateTime(installed)}
      data-testid={`compliance-${row.id}-last-installed`}
    >
      {installed === null ? t('patches:patchComplianceView.activity.never') : formatPatchRelativeTime(installed, t)}
    </span>
  );
}

type CountKey = 'approved' | 'awaitingApproval' | 'failed' | 'os' | 'thirdParty' | 'critical';

/**
 * `patchLastInstalled` is offered in the column picker only: these columns are
 * already wider than the list on a 1280 px screen, and a new default column
 * would also appear for users who saved their own choice (`useListPreferences`).
 */
export const PATCH_COMPLIANCE_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'os',
  'patchStatus',
  'patchApproved',
  'patchAwaitingApproval',
  'patchFailed',
  'patchOs',
  'patchThirdParty',
  'patchCritical',
  'patchLastActivity',
  'pendingReboot',
  'lastSeen',
];

/** The patch columns, sorted on the server by the projection's keys, and the tab's own Reboot cell. */
export function patchComplianceColumns(t: T): ListColumn<DeviceRow>[] {
  const count = (id: string, key: CountKey, label: string, tone?: keyof typeof TONES): ListColumn<DeviceRow> => ({
    id,
    label,
    sortKey: `patch.${key}`,
    card: 'field',
    testId: `device-col-${id}`,
    exportProjection: { projection: 'patch', field: key },
    exportValue: (row) => patchProjection(row)?.[key] ?? null,
    cell: (row) => {
      const patch = patchProjection(row);
      if (!patch) return NOT_APPLICABLE;
      const value = patch[key] ?? 0;
      if (value === 0 && patch.compliant === null) return NOT_REPORTED;
      // Open for an old container image alone: the answer does not say whether a patch scan measured this 0.
      if (value === 0 && hasNoPatchData(patch)) return UNKNOWN;
      const testId = `compliance-${row.id}-${key}`;
      if (value === 0) return <span className="tabular-nums text-muted-foreground" data-testid={testId}>{value}</span>;
      return tone
        ? <Pill tone={tone} testId={testId}><span className="tabular-nums">{value}</span></Pill>
        : <span className="tabular-nums" data-testid={testId}>{value}</span>;
    },
  });
  return [
    {
      id: 'patchStatus',
      label: t('patches:patchComplianceView.table.status'),
      // Worst first when sorted down: the tab's default order.
      sortKey: PATCH_COMPLIANCE_DEFAULT_SORT.key,
      card: 'subtitle',
      testId: 'device-col-patchStatus',
      cell: (row) => statusCell(row, t),
      exportProjection: { projection: 'patch', field: 'pending' },
      // A device that was never scanned has no count, as in the cell.
      exportValue: (row) => {
        const patch = patchProjection(row);
        return !patch || patch.compliant === null ? null : patch.pending;
      },
    },
    count('patchApproved', 'approved', t('patches:patchComplianceView.table.approved'), 'green'),
    count('patchAwaitingApproval', 'awaitingApproval', t('patches:patchComplianceView.table.pendingApproval'), 'orange'),
    count('patchFailed', 'failed', t('patches:patchComplianceView.table.failed'), 'red'),
    count('patchOs', 'os', t('patches:patchComplianceView.table.osPatches')),
    count('patchThirdParty', 'thirdParty', t('patches:patchComplianceView.table.thirdParty'), 'violet'),
    count('patchCritical', 'critical', t('patches:patchComplianceView.table.critical'), 'red'),
    {
      id: 'patchLastActivity',
      label: t('patches:patchComplianceView.table.lastActivity'),
      sortKey: 'patch.lastActivity',
      card: 'field',
      testId: 'device-col-patchLastActivity',
      exportProjection: { projection: 'patch', field: 'lastActivity' },
      exportValue: (row) => patchProjection(row)?.lastActivity ?? null,
      cell: (row) => {
        const patch = patchProjection(row);
        if (!patch) return NOT_APPLICABLE;
        const times = [patch.lastInstalledAt, patch.lastScannedAt].filter((at): at is string => Boolean(at));
        if (times.length === 0) {
          return <MissingValue reason="notReported" hint={t('patches:patchComplianceView.activity.noActivity')} />;
        }
        // One time it cannot read leaves the order of the two unknown.
        if (!times.every(isReadable)) return UNKNOWN;
        const activity = formatLastActivity(patch.lastInstalledAt, patch.lastScannedAt, t);
        return (
          <span className="whitespace-nowrap text-xs text-muted-foreground" title={activity.tooltip} data-testid={`compliance-${row.id}-activity`}>
            {activity.label}
          </span>
        );
      },
    },
    {
      id: 'patchLastInstalled',
      label: t('patches:patchComplianceView.table.lastInstalled'),
      sortKey: 'patch.lastInstalledAt',
      card: 'field',
      testId: 'device-col-patchLastInstalled',
      exportProjection: { projection: 'patch', field: 'lastInstalledAt' },
      exportValue: (row) => patchProjection(row)?.lastInstalledAt ?? null,
      cell: (row) => lastInstalledCell(row, t),
    },
    {
      // Takes the place of the standard Pending Reboot column.
      id: 'pendingReboot',
      label: t('patches:patchComplianceView.table.reboot'),
      sortKey: 'pendingReboot',
      card: 'field',
      testId: 'device-col-pendingReboot',
      exportValue: (row) => (row.pendingReboot === null ? null : String(row.pendingReboot)),
      cell: (row) => rebootCell(row, t),
    },
  ];
}
