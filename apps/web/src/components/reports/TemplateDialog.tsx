import { useRef, type ReactNode } from 'react';
import { Dialog } from '../shared/Dialog';
import { ReportCreateLost } from './ReportCreateLost';
import { useDiscardGuard } from '../settings/useDiscardGuard';

/**
 * The window in which a template asks its options. Escape, the backdrop and
 * Cancel (`children` gets it) close it, and ask first when `values` are no
 * longer what they were when it opened.
 */
export function TemplateDialog({
  title,
  values,
  busy,
  onClose,
  testId,
  lost = false,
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
  children: (cancel: () => void) => ReactNode;
}) {
  const now = JSON.stringify(values);
  const opened = useRef(now);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: now !== opened.current, busy, onClose });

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
