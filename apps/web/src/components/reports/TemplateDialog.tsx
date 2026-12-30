import { useRef, type ReactNode } from 'react';
import { Dialog } from '../shared/Dialog';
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
  children,
}: {
  title: string;
  values: unknown;
  busy: boolean;
  onClose: () => void;
  testId: string;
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
          <div className="mt-5 space-y-4">{children(requestClose)}</div>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
