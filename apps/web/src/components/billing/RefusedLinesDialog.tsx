import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { usePermissions } from '../../lib/permissions';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import type { InvoiceLine } from './invoiceTypes';

/** The lines that kept a draft from being issued, as they stood when it was refused. */
export interface RefusedLines { invoiceId: string; code: 'SOURCE_ALREADY_BILLED' | 'SOURCE_NOT_FOUND'; lines: InvoiceLine[] }

/** The lines that a refusal of the issue names; null for any other answer, and when none of them is on this page. */
export function refusedLines(invoiceId: string, lines: readonly InvoiceLine[], code: string | undefined, body: unknown): RefusedLines | null {
  if (code !== 'SOURCE_ALREADY_BILLED' && code !== 'SOURCE_NOT_FOUND') return null;
  const ids = (body as { details?: { lineIds?: unknown } } | null | undefined)?.details?.lineIds;
  const named = Array.isArray(ids) ? lines.filter((l) => ids.includes(l.id)) : [];
  return named.length > 0 ? { invoiceId, code, lines: named } : null;
}

/** Names the lines whose work cannot be billed here any more, with a way to their ticket. */
export function RefusedLinesDialog({ refused, onClose }: { refused: RefusedLines | null; onClose: () => void }) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  const ticketOf = (line: InvoiceLine) => {
    const name = [line.ticketNumber, line.ticketSubject].filter(Boolean).join(' · ');
    if (!name) return null;
    return line.ticketId && can('tickets', 'read') ? <EntityLink kind="ticket" id={line.ticketId} name={name} /> : name;
  };
  return (
    <Dialog open={refused !== null} onClose={onClose} title={t('invoiceActions.refused.title')} maxWidth="lg" className="p-6">
      <div data-testid="invoice-refused-lines">
        <h3 className="text-base font-semibold">{t('invoiceActions.refused.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {refused?.code === 'SOURCE_NOT_FOUND' ? t('invoiceActions.refused.notFound') : t('invoiceActions.refused.alreadyBilled')}
        </p>
        <ul className="mt-4 max-h-80 divide-y overflow-auto rounded-md border text-sm">
          {refused?.lines.map((line) => (
            <li key={line.id} className="px-3 py-2">
              <span className="block break-words">{line.name || line.description}</span>
              <span className="flex min-w-0 text-xs text-muted-foreground">{ticketOf(line)}</span>
            </li>
          ))}
        </ul>
        <div className="mt-6 flex justify-end">
          <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted" data-testid="invoice-refused-lines-close">
            {t('common:actions.close')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
