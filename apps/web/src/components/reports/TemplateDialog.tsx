import { useEffect, useRef, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { ReportCreateLost } from './ReportCreateLost';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';

/**
 * The window in which a template asks its options. Escape, the backdrop and
 * Cancel (`children` gets it) close it, and ask first when `values` are no
 * longer what they were when it opened. So do a reload and the way to another page.
 */
export function TemplateDialog({
  title,
  values,
  busy,
  onClose,
  testId,
  lost = false,
  finished = false,
  cancelRef,
  onContinue,
  children,
}: {
  title: string;
  values: unknown;
  busy: boolean;
  onClose: () => void;
  testId: string;
  /** The request that makes the report got no answer. */
  lost?: boolean;
  onContinue: () => void;
  /** The report is made: the page that opens next does not cost the options. */
  finished?: boolean;
  /** Set to the window's Cancel, for a host that closes it from outside. */
  cancelRef?: MutableRefObject<(() => void) | null>;
  children: (cancel: () => void) => ReactNode;
}) {
  const now = JSON.stringify(values);
  const opened = useRef(now);
  const { t } = useTranslation('reports');
  const dirty = now !== opened.current && !finished;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy, onClose });
  useUnsavedGuard(dirty, t('reports.reportBuilder.unsaved.leave'));
  useEffect(() => {
    if (!cancelRef) return;
    cancelRef.current = requestClose;
    return () => {
      cancelRef.current = null;
    };
  });

  return (
    <>
      <Dialog open onClose={requestClose} title={title} className="max-h-[90vh] overflow-y-auto p-6">
        <div data-testid={testId}>
          <h2 className="text-lg font-semibold">{title}</h2>
          <fieldset disabled={busy || lost} className="mt-5 min-w-0 space-y-4">{children(requestClose)}</fieldset>
          {lost && <div className="mt-4"><ReportCreateLost onContinue={onContinue} /></div>}
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
