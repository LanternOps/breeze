import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import type { WorkOnDrafts } from '../../../lib/api/invoices';
import { formatDate } from '../../../lib/dateTimeFormat';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { EntityLink, entityHref } from '../../shared/EntityLink';
import { invoiceName } from '../invoiceListFilter';
import { formatMoney } from './format';

/**
 * The question before work goes on a second draft invoice. Nothing was made
 * yet. "Make another one" sends the drafts shown here back, and the server asks
 * again when they are others by then.
 */
export function WorkOnDraftQuestion({ onDrafts, busy, onClose, onMakeAnother }: {
  /** The drafts that hold the work, or null while nothing is asked. */
  onDrafts: WorkOnDrafts | null;
  busy: boolean;
  onClose: () => void;
  onMakeAnother: () => void;
}) {
  const { t } = useTranslation('billing');
  const { drafts, hidden, shared, of: total } = onDrafts ?? { drafts: [], hidden: 0, shared: 0, of: 0 };
  const count = drafts.length + hidden;
  const only = count === 1 ? drafts[0] : undefined;
  // Whoever issues that draft must know that it does not bill everything.
  const part = shared < total;
  const sentence = part
    ? only ? t('workOnDraft.partOne', { shared, total, date: formatDate(only.createdAt) })
      : drafts.length === 0 ? t('workOnDraft.partHiddenOnly', { count, shared, total })
      : t('workOnDraft.partSeveral', { count, shared, total })
    : only ? t('workOnDraft.one', { date: formatDate(only.createdAt) })
      : drafts.length === 0 ? t('workOnDraft.hiddenOnly', { count })
      : t('workOnDraft.several', { count });
  return (
    <ConfirmDialog
      open={onDrafts !== null}
      onClose={onClose}
      onConfirm={onMakeAnother}
      title={part ? t('workOnDraft.partTitle') : t('workOnDraft.title')}
      message={<>{sentence} {t('workOnDraft.issuedOnce')}</>}
      confirmLabel={t('workOnDraft.makeAnother')}
      variant="warning"
      isLoading={busy}
      startOnCancel
      scrollBody
      confirmTestId="work-on-draft-make-another"
      dialogTestId="work-on-draft"
    >
      {only ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <a
            href={entityHref('invoice', only.id)}
            data-testid="work-on-draft-open"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t('workOnDraft.open')}
          </a>
          <span className="tabular-nums text-muted-foreground">{invoiceName(t, only)} · {formatMoney(only.total, only.currencyCode)}</span>
        </div>
      ) : drafts.length > 0 && (
        <ul className="space-y-1 text-sm" aria-label={t('workOnDraft.listLabel')}>
          {drafts.map((draft) => (
            <li key={draft.id} className="flex flex-wrap items-baseline gap-x-2">
              <EntityLink kind="invoice" id={draft.id} name={invoiceName(t, draft)} className="font-medium" testId={`work-on-draft-open-${draft.id}`} />
              <span className="tabular-nums text-muted-foreground">{formatDate(draft.createdAt)} · {formatMoney(draft.total, draft.currencyCode)}</span>
            </li>
          ))}
        </ul>
      )}
      {drafts.length > 0 && hidden > 0 && <p className="mt-2 text-sm text-muted-foreground">{t('workOnDraft.hiddenToo', { count: hidden })}</p>}
    </ConfirmDialog>
  );
}
