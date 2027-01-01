/**
 * "Changes applied" log — the client-facing record of what the assistant did to
 * the open document, newest-first. Opened from the pane header (mirrors
 * HistoryPanel). Revertible writes (write_range / insert_formula, where a real
 * before-grid was captured) show an "Undo" button that puts back what was in the
 * cells, formulas included; summary-only mutations (create sheet/table/chart/pivot, format, clear,
 * sort) are listed as applied-but-not-revertible. A reverted change shows its
 * reverted state and can't be undone again.
 *
 * This is a governance/trust surface — it must only claim a change is revertible
 * when one truly is (ApprovalStore sets `revertible` only for captured grids).
 */
import type { RefObject } from 'react';
import type { AppliedChange } from '../approval/approvalStore';
import { toolLabel } from '../lib/toolLabel';
import { Panel } from './Panel';

function formatWhen(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function ChangesPanel({
  changes,
  documentNoun,
  onRevert,
  onClose,
  openerRef,
}: {
  changes: readonly AppliedChange[];
  /** What is open: "workbook", "document", "presentation", "email". */
  documentNoun: string;
  onRevert: (id: string) => void;
  onClose: () => void;
  openerRef?: RefObject<HTMLElement | null>;
}) {
  return (
    <Panel
      title="Changes applied"
      closeLabel="Close changes"
      testId="changes-panel"
      closeTestId="changes-close"
      onClose={onClose}
      openerRef={openerRef}
    >
      {changes.length === 0 ? (
        <div className="p-4 text-center text-sm text-gray-400" data-testid="changes-empty">
          No changes yet. When the assistant edits this {documentNoun}, you&apos;ll see it here.
        </div>
      ) : (
        <div className="space-y-1">
          {changes.map((c) => (
            <div
              key={c.id}
              className="rounded-md border border-gray-200 p-2"
              data-testid={`change-item-${c.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium text-gray-800">
                  {toolLabel(c.toolName)}
                </span>
                <span className="shrink-0 text-xs text-gray-500">{formatWhen(c.appliedAt)}</span>
              </div>
              <div className="mt-0.5 truncate font-mono text-xs text-gray-500">{c.target}</div>
              <div className="mt-1.5">
                {c.reverted ? (
                  <span
                    className="inline-flex items-center rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-600"
                    data-testid={`change-reverted-${c.id}`}
                  >
                    Reverted
                  </span>
                ) : c.revertible ? (
                  <button
                    type="button"
                    onClick={() => onRevert(c.id)}
                    className="inline-flex items-center rounded border border-blue-300 px-2 py-0.5 text-xs font-medium text-blue-700 hover:bg-blue-50"
                    data-testid={`change-undo-${c.id}`}
                  >
                    Undo
                  </button>
                ) : (
                  <span
                    className="inline-flex items-center rounded bg-gray-50 px-2 py-0.5 text-xs text-gray-400"
                    data-testid={`change-notrevertible-${c.id}`}
                    title="This kind of change can't be automatically undone."
                  >
                    Not revertible
                  </span>
                )}
                {!c.reverted && c.revertError && (
                  <div role="alert" className="mt-1 text-xs text-red-700" data-testid={`change-revert-error-${c.id}`}>
                    {c.revertError}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
