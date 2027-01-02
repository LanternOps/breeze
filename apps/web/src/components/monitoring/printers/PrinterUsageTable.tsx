import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { PageBreak, PrinterUsageOrg, PrinterUsageRow } from '@breeze/shared';
import { usePrinting } from '@/hooks/usePrinting';
import { ListPager } from '../../shared/list/ListPager';
import { ResponsiveTable, DataCard, CardField } from '../../shared/ResponsiveTable';
import { EntityLink, entityHref } from '../../shared/EntityLink';
import { MissingValue } from '../../shared/states/MissingValue';
import { formatNumber } from '@/lib/i18n/format';
import { formatDate } from '@/lib/dateTimeFormat';

const PAGE_SIZE = 50;
const PAGE_SIZES = [PAGE_SIZE] as const;
const noop = () => undefined;

const NOT_REPORTED = <MissingValue reason="notReported" />;
const BREAK_KEYS: Record<PageBreak['kind'], string> = {
  reset: 'printers.usage.break.reset',
  implausible_jump: 'printers.usage.break.implausibleJump',
};

const shortDate = (date: string) => formatDate(`${date}T00:00:00Z`, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const rowKey = (row: PrinterUsageRow) => `${row.assetId}-${row.serialNumber ?? 'none'}`;
const num = (value: number | null) => (value === null ? NOT_REPORTED : formatNumber(value));
const printerHref = (assetId: string) => entityHref('networkDevice', assetId);

/** The rows of one page. An organization that goes on over its end is on both, each time with the sum of all its rows. */
function rowsOfPage(orgs: readonly PrinterUsageOrg[], page: number): PrinterUsageOrg[] {
  const from = (page - 1) * PAGE_SIZE;
  let before = 0;
  return orgs.flatMap((org) => {
    const start = before;
    before += org.printers.length;
    const printers = org.printers.slice(Math.max(0, from - start), Math.max(0, from + PAGE_SIZE - start));
    return printers.length === 0 ? [] : [{ ...org, printers }];
  });
}

function LoadingLine() {
  const { t } = useTranslation('monitoring');
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t('printers.loading')}
    </div>
  );
}

/**
 * Pages printed per printer over the period, grouped by organization. A
 * printer that reported two serial numbers is two rows: each is a different
 * physical device whose counter must not be differenced against the other.
 * Fifty rows at a time, and all of them on paper.
 */
export function PrinterUsageTable({ orgs, siteIds, days, truncated = false, loading = false, page = 1, onPageChange = noop }: {
  orgs: readonly PrinterUsageOrg[];
  /** The site of a printer by asset id: the report names the site only. */
  siteIds?: ReadonlyMap<string, string>;
  days: number;
  /**
   * The report was cut (`truncated` of the usage answer, which does not say
   * which part): replacements may be missing, so nothing claims all of them.
   */
  truncated?: boolean;
  loading?: boolean;
  page?: number;
  onPageChange?: (page: number) => void;
}) {
  const { t } = useTranslation('monitoring');
  const printing = usePrinting();
  const rowCount = orgs.reduce((sum, org) => sum + org.printers.length, 0);
  const paged = rowCount > PAGE_SIZE && !printing;
  const shownOrgs = paged ? rowsOfPage(orgs, page) : orgs;

  // Three counts, each with its own plural forms; i18next takes one `count` per key.
  const orgTotal = (org: Pick<PrinterUsageOrg, 'totalPages' | 'printerCount' | 'replacements'>) => [
    t('printers.usage.orgTotal.pages', { count: org.totalPages, formatted: formatNumber(org.totalPages) }),
    t('printers.usage.orgTotal.printers', { count: org.printerCount, formatted: formatNumber(org.printerCount) }),
    ...(truncated ? [] : [t('printers.usage.orgTotal.replaced', { count: org.replacements, formatted: formatNumber(org.replacements) })]),
  ].join(', ');

  const sumOf = (figure: 'totalPages' | 'printerCount' | 'replacements') => orgs.reduce((sum, org) => sum + org[figure], 0);

  const renderName = (row: PrinterUsageRow) => (
    <div className="space-y-0.5">
      <a href={printerHref(row.assetId)} className="font-medium text-foreground hover:underline">{row.name}</a>
      {row.breaks.map((b) => (
        <div key={`${b.kind}-${b.on}`} className="text-xs text-warning">
          {t(/* i18n-dynamic */ BREAK_KEYS[b.kind] ?? BREAK_KEYS.implausible_jump, { date: shortDate(b.on) })}
        </div>
      ))}
    </div>
  );

  const renderSite = (row: PrinterUsageRow) => (row.siteName
    ? <EntityLink kind="site" id={siteIds?.get(row.assetId) ?? ''} name={row.siteName} tone="muted" />
    // Every printer has a site, so only its name can be missing.
    : <MissingValue reason="unknown" />);

  const renderReplaced = (row: PrinterUsageRow) => (row.replaced.length === 0
    ? <MissingValue reason={truncated ? 'unknown' : 'none'} />
    : (
      <div className="space-y-0.5">
        {row.replaced.map((r) => (
          <div key={`${r.label}-${r.on}`}>{`${r.label} (${shortDate(r.on)})`}</div>
        ))}
      </div>
    ));

  const renderCoverage = (row: PrinterUsageRow) => (
    <div className="space-y-0.5">
      <div className="tabular-nums">{t('printers.usage.coverage', { covered: row.daysCovered, days })}</div>
      {row.partial && row.firstReadingOn && (
        <div className="text-xs text-warning">{t('printers.usage.partial', { date: shortDate(row.firstReadingOn) })}</div>
      )}
    </div>
  );

  const th = 'px-4 py-3 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground';
  const thNum = `${th} text-right`;
  const td = 'px-4 py-3 align-top';
  const tdNum = `${td} text-right tabular-nums`;

  return (
    <div className="space-y-3">
      {orgs.length > 1 && (
        <p className="text-sm font-medium" data-testid="printers-usage-total">
          {t('printers.usage.total', { figures: orgTotal({ totalPages: sumOf('totalPages'), printerCount: sumOf('printerCount'), replacements: sumOf('replacements') }) })}
        </p>
      )}
      <ResponsiveTable
        table={(
          <table className="min-w-full divide-y text-sm">
            <thead className="bg-muted/40">
              <tr>
                <th className={th}>{t('printers.columns.printer')}</th>
                <th className={th}>{t('printers.columns.site')}</th>
                <th className={th}>{t('printers.usage.columns.serial')}</th>
                <th className={thNum}>{t('printers.usage.columns.startCount')}</th>
                <th className={thNum}>{t('printers.usage.columns.endCount')}</th>
                <th className={thNum}>{t('printers.usage.columns.pages')}</th>
                <th className={thNum}>{t('printers.usage.columns.perDay')}</th>
                <th className={th}>{t('printers.usage.columns.replaced')}</th>
                <th className={th}>{t('printers.usage.columns.coverage')}</th>
              </tr>
            </thead>
            {loading && (
              <tbody>
                <tr>
                  <td colSpan={9} className="px-4 py-8"><LoadingLine /></td>
                </tr>
              </tbody>
            )}
            {shownOrgs.map((org) => (
              <tbody key={org.orgId} className="divide-y" data-testid={`printers-usage-org-${org.orgId}`}>
                <tr className="bg-muted/20">
                  <td colSpan={9} className="px-4 py-2">
                    <EntityLink kind="org" id={org.orgId} name={org.orgName} className="font-semibold" />
                    <span className="ml-3 text-xs text-muted-foreground">{orgTotal(org)}</span>
                  </td>
                </tr>
                {org.printers.map((row) => (
                  <tr key={rowKey(row)} data-testid={`printer-usage-row-${rowKey(row)}`}>
                    <td className={td}>{renderName(row)}</td>
                    <td className={`${td} text-muted-foreground`}>{renderSite(row)}</td>
                    <td className={`${td} font-mono text-xs`}>{row.serialNumber ?? NOT_REPORTED}</td>
                    <td className={tdNum}>{num(row.startCount)}</td>
                    <td className={tdNum}>{num(row.endCount)}</td>
                    <td className={`${tdNum} font-medium`}>{formatNumber(row.pages)}</td>
                    <td className={tdNum}>{num(row.pagesPerDay)}</td>
                    <td className={td}>{renderReplaced(row)}</td>
                    <td className={td}>{renderCoverage(row)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        )}
        cards={loading ? <LoadingLine /> : shownOrgs.map((org) => (
          <Fragment key={org.orgId}>
            <div className="px-1 pt-2">
              <EntityLink kind="org" id={org.orgId} name={org.orgName} className="font-semibold" />
              <div className="text-xs text-muted-foreground">{orgTotal(org)}</div>
            </div>
            {org.printers.map((row) => (
              <DataCard key={rowKey(row)}>
                <div data-testid={`printer-usage-row-${rowKey(row)}`} className="space-y-2">
                  {renderName(row)}
                  <CardField label={t('printers.columns.site')}>{renderSite(row)}</CardField>
                  <CardField label={t('printers.usage.columns.serial')}>{row.serialNumber ?? NOT_REPORTED}</CardField>
                  <CardField label={t('printers.usage.columns.startCount')}>{num(row.startCount)}</CardField>
                  <CardField label={t('printers.usage.columns.endCount')}>{num(row.endCount)}</CardField>
                  <CardField label={t('printers.usage.columns.pages')}>{formatNumber(row.pages)}</CardField>
                  <CardField label={t('printers.usage.columns.perDay')}>{num(row.pagesPerDay)}</CardField>
                  <CardField label={t('printers.usage.columns.replaced')}>{renderReplaced(row)}</CardField>
                  <CardField label={t('printers.usage.columns.coverage')}>{renderCoverage(row)}</CardField>
                </div>
              </DataCard>
            ))}
          </Fragment>
        ))}
      />
      {paged && (
        <ListPager
          page={page}
          pageSize={PAGE_SIZE}
          pageSizes={PAGE_SIZES}
          total={rowCount}
          pageRowCount={shownOrgs.reduce((sum, org) => sum + org.printers.length, 0)}
          onPageChange={onPageChange}
          onPageSizeChange={noop}
          testId="printers-usage-pager"
        />
      )}
    </div>
  );
}

export default PrinterUsageTable;
