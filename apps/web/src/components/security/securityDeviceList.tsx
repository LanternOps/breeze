/**
 * What the Encryption, Firewall, Password policy and Antivirus pages give the
 * shared device list: the `securityStatus` projection, the operating system
 * quick filters, the projection's filter fields, a badge, and the list itself
 * mounted with the page's columns. Each page adds its own columns, quick
 * filters and row actions.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 3.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type {
  DeviceListQuery,
  DeviceListSecurityStatusProjection,
  FilterCondition,
  FilterFieldDefinition,
  FilterOperator,
} from '@breeze/shared';
import { errorKindOf, throwIfNotOk, type LoadErrorKind } from '@/lib/httpError';
import { friendlyFetchError } from '@/lib/utils';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { QuickFilter } from '../devices/DeviceFilterToolbar';
import { HostedDeviceList } from '../devices/DevicesPage';
import { EmptyState } from '../shared/EmptyState';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states';
import { STATE_BUTTON } from '../shared/states/stateButton';
import { usePermissions } from '../../lib/permissions';
import type { DeviceAction } from '../devices/list/deviceActions';
import type { ListColumn } from '../shared/list/types';

/** The projection request: it takes no args. */
export const SECURITY_STATUS_INCLUDE: NonNullable<DeviceListQuery['include']> = [{ name: 'securityStatus', args: {} }];

/**
 * The devices with no security report row (#13852): every page's "Not
 * reported" quick filter and tile. Such a device matches no other condition on
 * the projection's report values.
 */
export const NOT_REPORTED_CONDITION: FilterCondition = { field: 'securityStatus.reported', operator: 'equals', value: false };
export const NOT_REPORTED_QUICK_FILTER_ID = 'not-reported';

/** The row's security report; null for a network or manual row, which has none. */
export function securityStatusOf(row: DeviceRow): DeviceListSecurityStatusProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.securityStatus as DeviceListSecurityStatusProjection | undefined) ?? null;
}

// ---------------------------------------------------------------------------
// Summary tiles
// ---------------------------------------------------------------------------

export interface SecuritySummaryState<S> {
  /** Null until it loads, and after a failure: a tile then shows an em dash, never a 0. */
  summary: S | null;
  loading: boolean;
  /** `denied` (403) is terminal for the page; `other` is retryable. */
  errorKind: LoadErrorKind;
  /** The message for an `other` failure. */
  error?: string;
  reload(): void;
}

/**
 * The page's summary tiles, read from its own endpoint. They count every
 * device in the switcher's scope: the list's filters do not narrow them.
 * `parse` returns null for an answer without the summary, which is a failure,
 * not an empty fleet; it must be stable (a module-level function).
 */
export function useSecuritySummary<S>(path: string, parse: (body: unknown) => S | null, logTag: string): SecuritySummaryState<S> {
  // fetchWithAuth adds the switcher's organization to the request.
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const read = useCallback(async (signal: AbortSignal) => {
    const res = await fetchWithAuth(path, { signal });
    // HttpError (not a bare Error) so a 403 survives the throw (#2472).
    throwIfNotOk(res);
    return parse(await res.json());
  }, [path, parse]);
  return useSummaryRead(`${path}|${currentOrgId ?? ''}`, read, logTag);
}

/**
 * The summary tiles' read, whatever it asks: `read` returns the summary, null
 * for an answer without one (a failure, not an empty fleet), and throws an
 * `HttpError` so a 403 is told apart. It must be stable, and change only with
 * `scope`. A manual reload keeps the tiles while it reads; a new scope (the
 * switcher's organization) clears them, so one scope's counts never stand
 * beside another's list.
 */
export function useSummaryRead<S>(
  scope: string,
  read: (signal: AbortSignal) => Promise<S | null>,
  logTag: string,
): SecuritySummaryState<S> {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<Omit<SecuritySummaryState<S>, 'reload'>>({
    summary: null,
    loading: true,
    errorKind: 'none',
  });
  const lastScope = useRef(scope);
  useEffect(() => {
    const controller = new AbortController();
    const sameScope = lastScope.current === scope;
    lastScope.current = scope;
    setState((prev) => (sameScope ? { ...prev, loading: true } : { summary: null, loading: true, errorKind: 'none' }));
    void (async () => {
      try {
        const summary = await read(controller.signal);
        if (summary === null) throw new Error(`${logTag}: the answer carried no summary`);
        if (!controller.signal.aborted) setState({ summary, loading: false, errorKind: 'none' });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
        console.error(`[${logTag}] summary fetch error:`, err);
        const kind = errorKindOf(err);
        setState({ summary: null, loading: false, errorKind: kind, error: kind === 'other' ? friendlyFetchError(err) : undefined });
      }
    })();
    return () => controller.abort();
  }, [read, logTag, scope, reloadKey]);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  return { ...state, reload };
}

/** A page's tiles, under a notice with Retry when their counts could not be read. */
export function SummaryTiles({ label, read, testId, children }: {
  /** The page's title, for screen readers. */
  label: string;
  read: Pick<SecuritySummaryState<unknown>, 'errorKind' | 'loading' | 'reload'>;
  testId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation('security');
  return (
    <StateRegion label={label} className="space-y-6">
      {read.errorKind === 'other' && (
        <ReadFailed
          variant="warning"
          message={t('securityDeviceList.totalsFailed')}
          onRetry={read.reload}
          retrying={read.loading}
          testId={testId}
          retryTestId={`${testId}-retry`}
        />
      )}
      {children}
    </StateRegion>
  );
}

/**
 * Whether the list answered 403, for the organization the switcher was on
 * then. The page draws AccessDenied in place of the list, which unmounts it,
 * so the answer is kept per organization: switching to another one mounts the
 * list again and asks afresh.
 */
export function useListAccessDenied(): [denied: boolean, onAccessDenied: (denied: boolean) => void] {
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const orgRef = useRef(currentOrgId);
  orgRef.current = currentOrgId;
  const [deniedFor, setDeniedFor] = useState<{ orgId: string | null } | null>(null);
  const onAccessDenied = useCallback((denied: boolean) => {
    setDeniedFor(denied ? { orgId: orgRef.current } : null);
  }, []);
  return [deniedFor !== null && deniedFor.orgId === currentOrgId, onAccessDenied];
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** A one-click filter: `equals` presets on one field are single-select in the toolbar. */
export function quickFilter(
  id: string,
  label: string,
  condition: FilterCondition,
  requires?: readonly FilterCondition[],
): QuickFilter {
  return requires ? { id, label, condition, requires } : { id, label, condition };
}

/**
 * Whether a quick filter needs a security report to match: it selects on one of
 * the report's readings. The escrowed key is read from the key table and needs
 * no report, so a device with a key and no report can match it.
 */
const readsSecurityStatus = (filter: QuickFilter): boolean =>
  [filter.condition, ...(filter.requires ?? [])].some(
    (cond) => cond.field.startsWith('securityStatus.') && cond.field !== 'securityStatus.recoveryKeyEscrowed');

/** The operating system quick filters, on the catalog's `osType`. */
export function osQuickFilters(labels: { windows: string; macos: string; linux: string }): QuickFilter[] {
  return (['windows', 'macos', 'linux'] as const).map((os) =>
    quickFilter(`os-${os}`, labels[os], { field: 'osType', operator: 'equals', value: os }),
  );
}

const BOOLEAN_OPERATORS: FilterOperator[] = ['equals', 'notEquals'];
/** A reading a reported device can leave out: "is empty" selects those (a device with no report never matches). */
const NULLABLE_BOOLEAN_OPERATORS: FilterOperator[] = ['equals', 'notEquals', 'isNull', 'isNotNull'];
const ENUM_OPERATORS: FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];
const COUNT_OPERATORS: FilterOperator[] = [
  'greaterThan', 'greaterThanOrEquals', 'equals', 'notEquals', 'lessThan', 'lessThanOrEquals',
];

/**
 * One filter field of the projection (`deviceListQuery/projections/securityStatus.ts`
 * in the API), with the operators the server takes for it.
 */
export function securityFilterField(
  key: keyof DeviceListSecurityStatusProjection,
  label: string,
  kind: 'boolean' | 'nullableBoolean' | 'count' | { values: readonly string[]; labels: Record<string, string> },
): FilterFieldDefinition {
  const base = { key: `securityStatus.${key}`, label, category: 'computed' as const };
  if (kind === 'boolean') return { ...base, type: 'boolean', operators: BOOLEAN_OPERATORS };
  if (kind === 'nullableBoolean') return { ...base, type: 'boolean', operators: NULLABLE_BOOLEAN_OPERATORS };
  if (kind === 'count') return { ...base, type: 'number', operators: COUNT_OPERATORS };
  return { ...base, type: 'enum', operators: ENUM_OPERATORS, enumValues: [...kind.values], enumLabels: kind.labels };
}

/**
 * Whether the device sent a security report (#13852): the field of the "Not
 * reported" quick filter, last among every security page's filter fields.
 */
export function securityReportFilterField(t: TFunction<'security'>): FilterFieldDefinition {
  return securityFilterField('reported', t('security:securityDeviceList.securityReport'), 'boolean');
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

const TONES = {
  green: 'bg-success/15 text-success-ink border-success/30',
  amber: 'bg-warning/15 text-warning-ink border-warning/30',
  red: 'bg-destructive/15 text-destructive-ink border-destructive/30',
  slate: 'bg-muted text-foreground/70 dark:text-muted-foreground border-border',
} as const;

export type PillTone = keyof typeof TONES;

export function Pill({ tone, testId, children }: { tone: PillTone; testId?: string; children: ReactNode }) {
  return (
    <span
      data-testid={testId}
      className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

/** A value the device did not give, or a device with no report: left blank, as the server left it. */
export function Blank({ testId }: { testId?: string }) {
  return <span className="text-muted-foreground" data-testid={testId}>-</span>;
}

/** The page's own reading of a device that never sent a security report: said, not left blank. */
export function NotReported({ testId, t }: { testId?: string; t: TFunction<'security'> }) {
  return <span className="text-sm text-muted-foreground" data-testid={testId}>{t('security:securityDeviceList.notReported')}</span>;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export interface SecurityDeviceListProps {
  /** Preference key; matches `LIST_ID_PATTERN`. */
  listId: string;
  label: string;
  columns: ListColumn<DeviceRow>[];
  defaultColumns: readonly string[];
  defaultSort?: NonNullable<DeviceListQuery['sort']>;
  filterFields: readonly FilterFieldDefinition[];
  quickFilters: readonly QuickFilter[];
  pageActions?: DeviceAction[];
  /** Every page of rows the list shows, for the page's row actions. */
  onRowsLoaded?(rows: DeviceRow[]): void;
  /** Bumped by the page's refresh. */
  refreshKey: number;
  onAccessDenied(denied: boolean): void;
  /** After a bulk action changed devices: the page reloads its tiles (the list reads again itself). */
  onDevicesChanged(): void;
  emptyText: string;
  testId: string;
}

/**
 * One row per device in the organization switcher's scope (every organization
 * the user can read when it is on "All"), with the `securityStatus`
 * projection. Search, filters, sort and paging run on the server. Every page
 * gets the "Not reported" quick filter after its own; its field is
 * `securityReportFilterField`, which each page's filter fields end with.
 * Ticked rows (or "all matching", with this projection and the page's filter)
 * get the Devices list's bulk actions through the Devices page's own handlers
 * (`HostedDeviceList`, #13852).
 */
export function SecurityDeviceList({
  listId,
  label,
  columns,
  defaultColumns,
  defaultSort,
  filterFields,
  quickFilters,
  pageActions,
  onRowsLoaded,
  refreshKey,
  onAccessDenied,
  onDevicesChanged,
  emptyText,
  testId,
}: SecurityDeviceListProps) {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const canAddDevice = can('organizations', 'write');
  const allQuickFilters = useMemo(
    () => [
      ...quickFilters,
      {
        id: NOT_REPORTED_QUICK_FILTER_ID,
        label: t('security:securityDeviceList.notReported'),
        condition: NOT_REPORTED_CONDITION,
        // A device with a reading has sent a report: it is one choice with the
        // page's reading filters, whatever their field (#14436).
        excludes: quickFilters.filter(readsSecurityStatus).map((filter) => filter.id),
      },
    ],
    [quickFilters, t],
  );
  // The list draws this only without a filter or search; with one it says that nothing matches.
  const emptyState = useMemo(
    () => (
      <EmptyState
        variant="plain"
        title={emptyText}
        testId={`${testId}-none`}
        action={canAddDevice ? (
          <a href="/devices#add-device" className={STATE_BUTTON} data-testid={`${testId}-add-device`}>
            {t('common:dashboard.emptyDevices.add')}
          </a>
        ) : undefined}
      />
    ),
    [emptyText, testId, canAddDevice, t],
  );
  return (
    <DeviceListScopeGate empty={emptyState}>
      {(context) => (
    <HostedDeviceList
      context={context}
      onDevicesChanged={onDevicesChanged}
      list={{
        listId,
        label,
        include: SECURITY_STATUS_INCLUDE,
        // Manual and network assets have no security readings (#14434).
        agentOnly: true,
        defaultSort,
        extraColumns: columns,
        defaultColumns,
        filterFields,
        quickFilters: allQuickFilters,
        pageActions,
        onRowsLoaded,
        refreshKey,
        onAccessDenied,
        emptyState,
        testId,
      }}
    />
      )}
    </DeviceListScopeGate>
  );
}
