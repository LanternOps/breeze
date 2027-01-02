import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { AccountingFoundInvoice, AccountingPushAnswer, AccountingPushQuestion } from '@breeze/shared';
import '../../lib/i18n';
import { Dialog } from '../shared/Dialog';
import { formatDate, formatMoney } from './invoiceTypes';

/** The invoice in Breeze, to compare with what was found. */
export interface AccountingQuestionInvoice { number: string | null; total: string | null; currency: string | null; date: string | null }

/** It carries this invoice's own reference (Xero), but another customer. */
const ownOnAnotherCustomer = (question: AccountingPushQuestion) => question.kind === 'differs' && !question.found.some((f) => f.role === 'candidate');

/** What Breeze cannot decide about an invoice in the accounting system, as one sentence. */
export function useAccountingQuestionText(question: AccountingPushQuestion | null | undefined, provider: string): string {
  const { t } = useTranslation('billing');
  if (!question) return '';
  const values = { provider, number: question.number };
  switch (question.kind) {
    case 'differs': return ownOnAnotherCustomer(question)
      ? t('invoiceDetail.accountingSync.question.ownOtherCustomer', values) : t('invoiceDetail.accountingSync.question.differs', values);
    case 'several': return t('invoiceDetail.accountingSync.question.several', values);
    case 'taken': return question.found.some((f) => f.role === 'other_customer')
      ? t('invoiceDetail.accountingSync.question.takenByCustomer', values) : t('invoiceDetail.accountingSync.question.takenByInvoice', values);
    case 'other_number': return t('invoiceDetail.accountingSync.question.otherNumber', values);
    default: return t('invoiceDetail.accountingSync.question.absent', values);
  }
}

const button = 'inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium disabled:opacity-50';
const PRIMARY = 'bg-primary text-primary-foreground hover:bg-primary/90';
// A second invoice is the costlier mistake, so "create" stands back while there is one to link.
const SECONDARY = 'border hover:bg-muted';

interface Props {
  /** Null closes the dialog. */
  question: AccountingPushQuestion | null;
  provider: string;
  invoice: AccountingQuestionInvoice;
  /** The answer that is being sent, or a new look. */
  busy: AccountingPushAnswer | 'look' | null;
  onAnswer: (answer: AccountingPushAnswer) => void;
  /** Look into the books again, without an answer: staff may have corrected something there. */
  onLookAgain: () => void;
  onClose: () => void;
}

/**
 * The one place where a person decides about an invoice that may be in the
 * accounting system already (#15344). It shows what was found next to the invoice
 * in Breeze. An answer names the question, so an old dialog cannot answer a new one.
 */
export default function AccountingPushQuestionDialog({ question, provider, invoice, busy, onAnswer, onLookAgain, onClose }: Props) {
  const { t } = useTranslation('billing');
  const text = useAccountingQuestionText(question, provider);
  const title = t('invoiceDetail.accountingSync.question.title', { provider });
  const answering = busy === 'look' ? null : busy;
  const canLink = question?.found.some((f) => f.canLink) ?? false;
  return (
    <Dialog open={question !== null} onClose={onClose} title={title} maxWidth="xl" className="p-6">
      {question && (
        <div className="space-y-4" data-testid="accounting-question-dialog">
          <div>
            <h3 className="text-base font-semibold">{title}</h3>
            <p className="mt-1 text-sm text-muted-foreground" data-testid="accounting-question-text">
              {text} {t('invoiceDetail.accountingSync.question.nothingSent')}
            </p>
          </div>

          <ul className="divide-y rounded-md border text-sm">
            <li className="flex flex-wrap items-center justify-between gap-3 bg-muted/40 p-3" data-testid="accounting-question-breeze">
              <Facts number={invoice.number} total={invoice.total} currency={invoice.currency} date={invoice.date} />
              <span className="text-xs text-muted-foreground">{t('invoiceDetail.accountingSync.question.inBreeze')}</span>
            </li>
            {question.found.map((found) => (
              <li key={found.remoteId} className="flex flex-wrap items-center justify-between gap-3 p-3" data-testid={`accounting-question-found-${found.remoteId}`}>
                <div>
                  <Facts number={found.number} total={found.total} currency={found.currency} date={found.date} />
                  <p className="text-xs text-muted-foreground">
                    <Note found={found} /> {t('invoiceDetail.accountingSync.question.remoteId', { id: found.remoteId })}
                  </p>
                </div>
                {found.canLink && (
                  <button
                    type="button"
                    data-testid={`accounting-question-link-${found.remoteId}`}
                    disabled={busy !== null}
                    onClick={() => onAnswer({ questionId: question.id, choice: 'link', remoteId: found.remoteId })}
                    className={`${button} ${PRIMARY}`}
                  >
                    {answering?.choice === 'link' && answering.remoteId === found.remoteId && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t('invoiceDetail.accountingSync.question.link')}
                  </button>
                )}
              </li>
            ))}
          </ul>

          <ul className="space-y-1 text-sm text-muted-foreground">
            {canLink && <li>{t('invoiceDetail.accountingSync.question.linkHint', { provider })}</li>}
            {question.canCreate && <li>{t('invoiceDetail.accountingSync.question.createHint', { provider })}</li>}
            {!question.canCreate && (
              <li data-testid="accounting-question-no-create">
                {ownOnAnotherCustomer(question)
                  ? t('invoiceDetail.accountingSync.question.fixCustomerHint', { provider })
                  : t('invoiceDetail.accountingSync.question.noCreateHint', { provider, number: question.number })}
              </li>
            )}
          </ul>

          <div className="flex flex-wrap justify-end gap-3">
            <button
              type="button" data-testid="accounting-question-later" onClick={onClose}
              className={`${button} ${SECONDARY}`}
            >
              {t('invoiceDetail.accountingSync.question.later')}
            </button>
            <button
              type="button"
              data-testid="accounting-question-look-again"
              disabled={busy !== null}
              onClick={onLookAgain}
              className={`${button} ${SECONDARY}`}
            >
              {busy === 'look' && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('invoiceDetail.accountingSync.question.lookAgain')}
            </button>
            {question.canCreate && (
              <button
                type="button"
                data-testid="accounting-question-create"
                disabled={busy !== null}
                onClick={() => onAnswer({ questionId: question.id, choice: 'create' })}
                className={`${button} ${canLink ? SECONDARY : PRIMARY}`}
              >
                {answering?.choice === 'create' && <Loader2 className="h-4 w-4 animate-spin" />}
                {t('invoiceDetail.accountingSync.question.create')}
              </button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function Facts({ number, total, currency, date }: { number: string | null; total: string | null; currency: string | null; date: string | null }) {
  return (
    <p className="flex flex-wrap gap-x-3 font-medium">
      <span>{number ?? '—'}</span>
      <span className="tabular-nums">{total === null ? '—' : currency ? formatMoney(total, currency) : total}</span>
      {currency && <span>{currency}</span>}
      <span className="font-normal text-muted-foreground">{date ? formatDate(date) : '—'}</span>
    </p>
  );
}

function Note({ found }: { found: AccountingFoundInvoice }) {
  const { t } = useTranslation('billing');
  if (found.role === 'other_customer') return <>{t('invoiceDetail.accountingSync.question.roleOtherCustomer')}</>;
  if (found.role === 'other_invoice') return <>{t('invoiceDetail.accountingSync.question.roleOtherInvoice')}</>;
  return <>{found.canLink ? t('invoiceDetail.accountingSync.question.roleSameCustomer') : t('invoiceDetail.accountingSync.question.roleOtherCurrency')}</>;
}
