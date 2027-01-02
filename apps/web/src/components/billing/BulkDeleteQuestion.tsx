import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { readDraftsOfContracts } from '../../lib/api/invoices';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { invoiceName } from './invoiceListFilter';
import type { InvoiceSummary } from './invoiceTypes';

interface Asked { ids: string[]; rows: InvoiceSummary[] }

/**
 * The question before the ticked drafts are deleted. Deleting the draft of a
 * contract does not release a billing period it billed, so the question says that,
 * with the drafts that involve a contract; where that cannot be read, it says that too.
 */
export function BulkDeleteQuestion({ asked, records, onClose, onDelete }: {
  /** The question, or null while none is open. */
  asked: Asked | null;
  records: ReactNode;
  onClose: () => void;
  onDelete: (ids: string[]) => void;
}) {
  const { t } = useTranslation('billing');
  /** `ids: null` = could not be read. Kept with the question it was read for. */
  const [read, setRead] = useState<{ of: Asked; ids: string[] | null } | null>(null);
  useEffect(() => {
    if (!asked) return undefined;
    let current = true;
    void readDraftsOfContracts(asked.ids).then((ids) => { if (current) setRead({ of: asked, ids }); });
    return () => { current = false; };
  }, [asked]);
  const known = asked && read?.of === asked ? read : null;
  const names = (known?.ids ?? []).map((id) => {
    const row = asked?.rows.find((r) => r.id === id);
    return row ? invoiceName(t, row) : id.slice(0, 8);
  });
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
      {records}
      {/* Always there: a screen reader says what arrives in it, not a region that appears. */}
      <div role="status" className="text-sm" data-testid="invoices-bulk-delete-contract">
        {names.length > 0 && <p className="mt-3">{t('invoicesPage.bulkDelete.contractNote', { names: names.join(', ') })}</p>}
        {known?.ids === null && <p className="mt-3">{t('invoicesPage.bulkDelete.contractUnknown')}</p>}
      </div>
    </ConfirmDialog>
  );
}
