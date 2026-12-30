import { useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import '@/lib/i18n';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from './useDiscardGuard';

interface Props {
  title: string;
  description: string;
  /** An import is on its way: the window stays. */
  busy: boolean;
  onClose: () => void;
  /** `<testId>-modal` for the content and `<testId>-close` for the X. */
  testId: string;
  children: ReactNode;
}

/**
 * The window in which a distributor's products are looked up and imported into
 * the catalog. It is rendered while it is open only, so each opening starts
 * with nothing typed. A typed price is asked about before it is lost; a search
 * is not, since it can be done again.
 */
export default function CatalogImportDialog({ title, description, busy, onClose, testId, children }: Props) {
  const { t } = useTranslation('common');
  const headingId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const typedPrices = useRef(new Set<string>());
  // A price is on screen while a price field still holds what was typed: a new
  // search, or another term, takes it away.
  const holdsTypedPrice = () =>
    [...(contentRef.current?.querySelectorAll<HTMLInputElement>('input[type="number"]') ?? [])]
      .some((field) => typedPrices.current.has(field.value));
  const { requestClose: askToClose, discardDialog } = useDiscardGuard({ dirty: true, busy, onClose });
  const requestClose = () => {
    if (busy) return;
    if (holdsTypedPrice()) askToClose();
    else onClose();
  };

  return (
    <>
      <Dialog open onClose={requestClose} title={title} labelledBy={headingId} maxWidth="2xl" alignTop>
        <div
          ref={contentRef}
          data-testid={`${testId}-modal`}
          onChange={(event) => {
            if (event.target instanceof HTMLInputElement && event.target.type === 'number' && event.target.value !== '') typedPrices.current.add(event.target.value);
          }}
        >
          <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
            <div className="min-w-0">
              <h2 id={headingId} className="text-base font-semibold">{title}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            </div>
            <button
              type="button"
              onClick={requestClose}
              className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t('actions.close')}
              data-testid={`${testId}-close`}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="p-5">{children}</div>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
