import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { readDraftsOfContracts } from '../../lib/api/invoices';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { invoiceName } from './invoiceListFilter';
import { formatMoney, type InvoiceDetail, type InvoiceSummary } from './invoiceTypes';

interface Asked { ids: string[]; rows: InvoiceSummary[] }
/** `unknown`: of one draft or more it could not be read. */
interface QuoteDrafts { ids: string[]; unknown: boolean }

/** So many invoices are read at a time. */
const READ_TOGETHER = 4;

/** Whether a quote is behind this invoice; null when that is not known. */
async function readFromQuote(id: string): Promise<boolean | null> {
  try {
    const res = await fetchWithAuth(`/invoices/${id}`);
    const detail = res.ok ? ((await res.json()) as { data?: InvoiceDetail } | null)?.data : undefined;
    return detail?.source?.fromQuote ?? null;
  } catch {
    return null;
  }
}

/** Which of these replaced the invoice of an accepted quote, as the question of a single draft tells it. */
async function readDraftsOfQuotes(rows: readonly InvoiceSummary[]): Promise<QuoteDrafts> {
  const replacing = rows.filter((r) => r.status === 'draft' && r.replacesInvoiceId).map((r) => r.id);
  const found: QuoteDrafts = { ids: [], unknown: false };
  for (let i = 0; i < replacing.length; i += READ_TOGETHER) {
    const some = replacing.slice(i, i + READ_TOGETHER);
    const answers = await Promise.all(some.map(readFromQuote));
    found.ids.push(...some.filter((_, n) => answers[n]));
    found.unknown ||= answers.includes(null);
  }
  return found;
}

/**
 * The question before the ticked drafts are deleted. Deleting the draft of a
 * contract does not release a billing period it billed, and deleting one that
 * replaced the invoice of a quote leaves the lines of the quote unbilled. The
 * question says both, with the drafts concerned; where that cannot be read, it says that too.
 */
export function BulkDeleteQuestion({ asked, records, orgName, onClose, onDelete }: {
  /** The question, or null while none is open. */
  asked: Asked | null;
  records: ReactNode;
  orgName: (id: string) => string;
  onClose: () => void;
  onDelete: (ids: string[]) => void;
}) {
  const { t } = useTranslation('billing');
  /** `ids: null` = could not be read. Kept with the question it was read for. */
  const [read, setRead] = useState<{ of: Asked; ids: string[] | null; quotes: QuoteDrafts } | null>(null);
  useEffect(() => {
    if (!asked) return undefined;
    let current = true;
    void Promise.all([readDraftsOfContracts(asked.ids), readDraftsOfQuotes(asked.rows)])
      .then(([ids, quotes]) => { if (current) setRead({ of: asked, ids, quotes }); });
    return () => { current = false; };
  }, [asked]);
  const known = asked && read?.of === asked ? read : null;
  const namesOf = (ids: readonly string[] | null | undefined) => (ids ?? []).map((id) => {
    const row = asked?.rows.find((r) => r.id === id);
    // A draft has no number yet: whose it is and its amount tell two apart.
    return row ? `${invoiceName(t, row)} (${orgName(row.orgId)} · ${formatMoney(row.total, row.currencyCode)})` : id.slice(0, 8);
  }).join(', ');
  const names = namesOf(known?.ids);
  const quoteNames = namesOf(known?.quotes.ids);
  const reissue = t('invoiceDetail.void.reissue');
  return (
    <ConfirmDialog
      open={asked !== null}
      onClose={onClose}
      onConfirm={() => { const ids = asked?.ids ?? []; onClose(); onDelete(ids); }}
      title={t('invoicesPage.bulkDelete.title')}
      message={t('invoicesPage.bulkDelete.message', { count: asked?.ids.length ?? 0 })}
      confirmLabel={t('invoicesPage.bulk.deleteDrafts')}
      confirmTestId="invoices-bulk-delete-confirm"
      isLoading={asked !== null && known === null}
      closeWhileLoading
      scrollBody
    >
      {/* Drafts have no number: the whole name of the organization tells them apart, so here it wraps. */}
      <div className="max-sm:[&_li]:flex-wrap [&_li>span:first-child]:whitespace-normal [&_li>span:first-child]:[overflow-wrap:anywhere]">{records}</div>
      {/* Always there: a screen reader says what arrives in it, not a region that appears. */}
      <div role="status" className="text-sm" data-testid="invoices-bulk-delete-contract">
        {names && <p className="mt-3">{t('invoicesPage.bulkDelete.contractNote', { names })}</p>}
        {known?.ids === null && <p className="mt-3">{t('invoicesPage.bulkDelete.contractUnknown')}</p>}
        {quoteNames && <p className="mt-3">{t('invoicesPage.bulkDelete.quoteNote', { names: quoteNames, reissue })}</p>}
        {known?.quotes.unknown && <p className="mt-3">{t('invoicesPage.bulkDelete.quoteUnknown', { reissue })}</p>}
      </div>
    </ConfirmDialog>
  );
}
