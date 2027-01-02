import { useMemo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../lib/utils';
import { UnreadableFilterState } from '../../shared/filter/UnreadableFilterState';
import { ListPager, type ListSelectionApi } from '../../shared/list';
import { CardActions, CardField, DataCard, ResponsiveTable } from '../../shared/ResponsiveTable';
import { ReadRegion, StateRegion } from '../../shared/states';
import EdrFilterBar from './EdrFilterBar';
import type { EdrTab } from './edrFilter';
import { FindingDevice, SeverityChip, StatusChip, When, type Finding } from './finding';
import FindingDrawer from './FindingDrawer';
import { EDR_PAGE_SIZES, type EdrList, type EdrPage } from './useEdrList';

const CHECKBOX = 'h-4 w-4 rounded border-border disabled:cursor-not-allowed disabled:opacity-50';
/** The actions stay in view while the table scrolls beneath them. */
const STICKY_END = 'sticky right-0 bg-card shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';

export interface EdrFindingListProps<Row extends { id: string }, Page extends EdrPage<Row>> {
  /** Starts the test ids: `s1`, `huntress` or `other-edr`. */
  id: string;
  tab: EdrTab;
  list: EdrList<Row, Page>;
  title: string;
  /** How many there are, once that is known. */
  count: (total: number) => string;
  labels: { name: string; at: string; extra?: string };
  search?: string;
  providers?: ReadonlyMap<string, string>;
  describe: (row: Row) => Finding;
  /** What can be done with a finding; `details` in its drawer, else in its row. */
  renderActions: (row: Row, place: 'row' | 'details') => ReactNode;
  onRefresh: () => void;
  selection?: ListSelectionApi<Row, unknown>;
  /** The bar of the ticked rows. */
  bulkBar?: ReactNode;
  /** Between the filters and the rows. */
  notes?: ReactNode;
  empty: ReactNode;
  errorTitle: string;
}

/** One provider's findings: filters, rows, pages and the details of the open one. */
export default function EdrFindingList<Row extends { id: string }, Page extends EdrPage<Row>>({
  id, tab, list, title, count, labels, search, providers, describe, renderActions, onRefresh, selection, bulkBar, notes, empty, errorTitle,
}: EdrFindingListProps<Row, Page>) {
  const { t } = useTranslation(['security', 'common']);
  const { read, rows } = list;
  const denied = read.error?.kind === 'forbidden';
  const findings = useMemo(() => rows.map((row) => ({ row, finding: describe(row) })), [rows, describe]);

  const nameButton = ({ id: rowId, name }: Finding) => (
    <button
      type="button"
      data-testid={`${id}-open-${rowId}`}
      onClick={(event) => {
        event.stopPropagation();
        list.openRow(rowId);
      }}
      className="rounded-sm text-left font-medium text-primary hover:underline focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      {name}
    </button>
  );
  const box = (row: Row, { name }: Finding) => {
    if (!selection) return null;
    const reason = selection.selectableReason(row);
    return (
      <input
        type="checkbox"
        checked={reason === null && selection.isSelected(row.id)}
        disabled={reason !== null}
        title={reason ?? undefined}
        // The click handler owns the tick, for it knows of Shift.
        onChange={() => {}}
        onClick={(event) => {
          event.stopPropagation();
          selection.toggleRow(row, { shiftKey: event.shiftKey, pageRows: rows });
        }}
        aria-label={t('common:list.selection.selectRow', { name })}
        data-testid={`${id}-select-${row.id}`}
        className={CHECKBOX}
      />
    );
  };
  const pageState = selection?.pageState(rows);
  const headers = [t('securityOtherEdr.table.device'), labels.name, ...(labels.extra ? [labels.extra] : []), labels.at];

  const table = () => (
    <ResponsiveTable
      table={
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {selection && (
                <th scope="col" className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    ref={(el) => { if (el) el.indeterminate = pageState === 'some'; }}
                    checked={pageState === 'all'}
                    disabled={rows.every((row) => selection.selectableReason(row) !== null)}
                    onChange={() => selection.togglePage(rows)}
                    aria-label={t('common:list.selection.selectPage')}
                    data-testid={`${id}-select-page`}
                    className={CHECKBOX}
                  />
                </th>
              )}
              {headers.map((label) => <th key={label} scope="col" className="px-4 py-3">{label}</th>)}
              <th scope="col" className={cn('px-4 py-3', STICKY_END)}>{t('securityOtherEdr.table.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {findings.map(({ row, finding }) => (
              <tr
                key={row.id}
                data-testid={`${id}-row-${row.id}`}
                onClick={() => list.openRow(row.id)}
                className="cursor-pointer text-sm transition hover:bg-muted/40"
              >
                {selection && <td className="px-4 py-3" onClick={(event) => event.stopPropagation()}>{box(row, finding)}</td>}
                <td className="px-4 py-3 font-medium"><div className="max-w-48 wrap-break-word"><FindingDevice finding={finding} /></div></td>
                <td className="px-4 py-3">
                  <div className="min-w-40 max-w-80 wrap-anywhere">{nameButton(finding)}{finding.marker}</div>
                  {/* Under the name and not in columns of their own: those were the first to go below the actions. */}
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <div><span className="sr-only">{t('securityOtherEdr.table.severity')}: </span><SeverityChip value={finding.severity} /></div>
                    <div><span className="sr-only">{t('securityOtherEdr.table.status')}: </span><StatusChip value={finding.status} /></div>
                  </div>
                </td>
                {labels.extra && <td className="px-4 py-3">{finding.extra}</td>}
                <td className="px-4 py-3 text-xs text-muted-foreground"><When value={finding.at} /></td>
                <td className={cn('px-4 py-3', STICKY_END)} onClick={(event) => event.stopPropagation()}>{renderActions(row, 'row')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
      cards={findings.map(({ row, finding }) => {
        const actions = renderActions(row, 'row');
        return (
          <DataCard key={row.id} onClick={() => list.openRow(row.id)}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                {box(row, finding)}
                <div className="min-w-0">
                  <div className="wrap-break-word font-semibold">{nameButton(finding)}{finding.marker}</div>
                  <div className="text-xs text-muted-foreground"><FindingDevice finding={finding} className="[&_span]:text-xs [&_span]:font-normal" /></div>
                </div>
              </div>
              <div className="shrink-0"><SeverityChip value={finding.severity} /></div>
            </div>
            <div className="mt-3 space-y-2 border-t pt-3">
              {labels.extra && <CardField label={labels.extra}>{finding.extra}</CardField>}
              <CardField label={t('securityOtherEdr.table.status')}><StatusChip value={finding.status} /></CardField>
              <CardField label={labels.at}><span className="text-xs text-muted-foreground"><When value={finding.at} /></span></CardField>
            </div>
            {actions && <CardActions><div onClick={(event) => event.stopPropagation()}>{actions}</div></CardActions>}
          </DataCard>
        );
      })}
    />
  );

  return (
    <div className="space-y-4 rounded-lg border bg-card p-4 shadow-xs sm:p-6" data-testid={`${id}-list`}>
      {!denied && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">{title}</h2>
              {list.total !== null && !read.error && <p className="text-sm text-muted-foreground" data-testid={`${id}-count`}>{count(list.total)}</p>}
            </div>
            {!list.held && (
              <button
                type="button"
                data-testid={`${id}-refresh`}
                onClick={onRefresh}
                className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                {t('securityOtherEdr.refresh')}
              </button>
            )}
          </div>
          <EdrFilterBar tab={tab} state={list.bar} supports={list.supports} search={search} providers={providers} byOrganization={list.byOrganization} testId={`${id}-filter`} />
          {notes}
        </>
      )}
      {bulkBar}
      <StateRegion label={title}>
        {list.held ? (
          <UnreadableFilterState onClear={list.bar.clearFilters} testId={`${id}-held`} />
        ) : (
          <ReadRegion read={read} label={title} errorTitle={errorTitle} layout="rows" testId={id}>
            {() => (rows.length === 0 ? empty : table())}
          </ReadRegion>
        )}
      </StateRegion>
      {!denied && !list.held && (
        <ListPager
          page={list.page}
          pageSize={list.pageSize}
          pageSizes={EDR_PAGE_SIZES}
          total={list.total}
          pageRowCount={rows.length}
          onPageChange={list.goToPage}
          onPageSizeChange={list.setPageSize}
          testId={`${id}-pages`}
        />
      )}
      {list.open && !denied && !list.held && (
        <FindingDrawer
          open={list.open}
          onClose={list.closeRow}
          describe={describe}
          renderActions={(row) => renderActions(row, 'details')}
          atLabel={labels.at}
          testId={`${id}-details`}
        />
      )}
    </div>
  );
}
