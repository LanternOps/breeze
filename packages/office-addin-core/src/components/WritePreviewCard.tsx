import type { PendingApproval } from '../approval/approvalStore';
import type { CellValue } from '../api/types';
import { toolLabel } from '../lib/toolLabel';

function cellText(value: CellValue | undefined): string {
  return value === null || value === undefined || value === '' ? '' : String(value);
}

/** Cells of the grid that hold a formula now and will hold something else. */
function overwrittenFormulas(before: CellValue[][], after: CellValue[][]): number {
  return after
    .flatMap((row, r) => row.map((cell, c) => ({ cell, old: before[r]?.[c] })))
    .filter(({ cell, old }) => typeof old === 'string' && old.startsWith('=') && old !== cell).length;
}

/** One text of the card, in full, in a box that scrolls (also with the keyboard). */
function TextBox({ label, showLabel, text, className }: { label: string; showLabel: boolean; text: string; className: string }) {
  return (
    <div data-testid={`write-preview-text-${label.toLowerCase()}`}>
      {showLabel ? (
        <div className="mb-0.5 text-xs font-medium uppercase tracking-wide text-amber-700">{label}</div>
      ) : null}
      <div
        role="region"
        aria-label={label}
        tabIndex={0}
        className={`overflow-auto whitespace-pre-wrap break-words rounded border border-amber-200 p-2 ${className}`}
      >
        {text === '' ? <em>(nothing)</em> : text}
      </div>
    </div>
  );
}

export function WritePreviewCard({
  approval,
  onApply,
  onReject,
  busy,
}: {
  approval: PendingApproval;
  onApply: () => void;
  onReject: () => void;
  busy?: boolean;
}) {
  const { preview } = approval;
  const formulas = preview.kind === 'grid' ? overwrittenFormulas(preview.before, preview.after) : 0;
  return (
    <div
      className="my-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm"
      data-testid="write-preview-card"
    >
      <div className="mb-1 break-words font-semibold text-amber-900">
        {toolLabel(approval.toolName)} → {preview.target}
      </div>
      {preview.kind === 'summary' ? (
        <p className="mb-2 break-words text-amber-900">{preview.description}</p>
      ) : preview.kind === 'text' ? (
        <div className="mb-2 space-y-2" data-testid="write-preview-text">
          {preview.before !== undefined ? (
            <TextBox label="Before" showLabel text={preview.before} className="max-h-32 bg-white/60 text-xs text-gray-600" />
          ) : null}
          <TextBox
            label="After"
            showLabel={preview.before !== undefined}
            text={preview.after}
            className="max-h-48 bg-white text-amber-900"
          />
        </div>
      ) : (
        <div className="mb-2">
          <div role="region" aria-label="Cells" tabIndex={0} className="max-h-48 overflow-auto">
            <table className="w-full border-collapse text-xs">
              <tbody>
                {preview.after.map((row, r) => (
                  <tr key={r}>
                    {row.map((after, c) => {
                      const before = preview.before[r]?.[c];
                      const changed = (before ?? '') !== after;
                      return (
                        <td
                          key={c}
                          className={`border border-amber-200 px-1 py-0.5 ${changed ? 'bg-amber-100' : ''}`}
                        >
                          {changed && cellText(before) !== '' ? (
                            <>
                              <del className="text-gray-500">{cellText(before)}</del>{' '}
                            </>
                          ) : null}
                          <span className={changed ? 'font-medium text-amber-900' : 'text-gray-600'}>
                            {cellText(after)}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-1 text-xs text-amber-700">{preview.changedCount} cell(s) will change</div>
          {formulas > 0 ? (
            <div className="mt-1 text-xs font-semibold text-amber-900" data-testid="write-preview-formulas">
              {formulas === 1 ? '1 formula' : `${formulas} formulas`} will be overwritten
            </div>
          ) : null}
        </div>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onApply}
          className="rounded bg-emerald-600 px-3 py-1 text-white disabled:opacity-50"
          data-testid="approval-apply"
        >
          Apply
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onReject}
          className="rounded border border-gray-300 px-3 py-1 text-gray-700 disabled:opacity-50"
          data-testid="approval-reject"
        >
          Reject
        </button>
      </div>
    </div>
  );
}
