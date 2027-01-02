import { useId, useLayoutEffect, useRef, type RefObject } from 'react';
import { useSelectionAddress } from '../hooks/useSelectionAddress';
import { parseAddress, stripSheet } from '../lib/address';
import type { WorkbookContextKind } from '../api/types';

// Excel-flavored defaults. Hosts that don't fit the workbook vocabulary
// (Outlook: mail) override these via the optional `contextOptions` /
// `composerPlaceholder` props below; Excel/Word/PowerPoint inherit them.
export const DEFAULT_CONTEXT_OPTIONS: Array<{ value: WorkbookContextKind; label: string }> = [
  { value: 'selection', label: 'Selection' },
  { value: 'sheet', label: 'Whole sheet' },
  { value: 'none', label: '(none)' },
];
const DEFAULT_COMPOSER_PLACEHOLDER = 'Ask anything about this workbook…';

// Tooltip on the context picker and the chip. The read tools of every host work
// whatever is chosen here, so it must not promise that "(none)" hides anything.
const contextPickerHint = (noun: string): string =>
  `Choose what goes with your question. With "(none)" nothing of this ${noun} is added to it. The assistant can still read the open ${noun} when it needs it.`;

// Excel-flavored chip: the selection label is a sheet-qualified range, so we
// strip the sheet for the selection chip (`Selection B2`) and surface the sheet
// name for the whole-sheet kind (`Sheet: Budget`). Hosts whose selection label
// isn't an Excel address (Word snippet, Outlook subject) override this via the
// adapter's `formatContextChip` so the address parser never runs on their text.
function excelContextChip(kind: WorkbookContextKind, selection: string | undefined): string {
  // parseAddress THROWS on anything that isn't an A1 range. A host that wrongly
  // inherits this default (its selection label isn't an address) would otherwise
  // crash the whole pane to blank on the first selection change — so never let a
  // bad label propagate; degrade to no sheet name.
  let sheetName: string | null = null;
  if (selection) {
    try {
      sheetName = parseAddress(selection).sheet;
    } catch {
      sheetName = null;
    }
  }
  return kind === 'none'
    ? '(none)'
    : kind === 'sheet'
      ? sheetName
        ? `Sheet: ${sheetName}`
        : 'Whole sheet'
      : selection
        ? `Selection ${stripSheet(selection)}`
        : 'Selection';
}

/** Send and Stop stand in the same place: the same size, so that nothing moves when one replaces the other. */
const BUTTON = 'w-16 self-end rounded py-2 text-sm text-white disabled:opacity-50';

export function Composer({
  draft,
  busy,
  contextKind,
  captureSelectionAddress,
  subscribeSelectionChanged,
  onDraftChange,
  onContextKindChange,
  onSend,
  canStop = false,
  stopping = false,
  onStop,
  contextOptions = DEFAULT_CONTEXT_OPTIONS,
  composerPlaceholder = DEFAULT_COMPOSER_PLACEHOLDER,
  formatContextChip,
  documentNoun = 'document',
  inputRef: givenRef,
}: {
  draft: string;
  busy: boolean;
  contextKind: WorkbookContextKind;
  // Selection fns are threaded from ChatPane (the Excel adapter today) so the
  // composer stays host-neutral and never imports `Excel.*` or the concrete host.
  captureSelectionAddress: () => Promise<string | undefined>;
  subscribeSelectionChanged: (cb: () => void) => () => void;
  onDraftChange: (text: string) => void;
  onContextKindChange: (kind: WorkbookContextKind) => void;
  onSend: () => void;
  /** An answer runs: Stop stands in the place of Send. */
  canStop?: boolean;
  /** Stop waits for its own request. */
  stopping?: boolean;
  onStop?: () => void;
  // OPTIONAL host vocabulary (Outlook supplies mail-flavored strings); when
  // omitted the Excel defaults above are used so Excel/Word/PPT are untouched.
  contextOptions?: Array<{ value: WorkbookContextKind; label: string }>;
  composerPlaceholder?: string;
  // OPTIONAL host-specific chip formatter (Word/Outlook supply one); when omitted
  // the Excel address-aware default is used so Excel is untouched.
  formatContextChip?: (kind: WorkbookContextKind, selectionLabel: string | undefined) => string;
  // OPTIONAL: what is open ("workbook", "email"), for the tooltip.
  documentNoun?: string;
  // OPTIONAL: the text field, for a caller that moves the focus there.
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const selection = useSelectionAddress({
    captureSelectionAddress,
    subscribeSelectionChanged,
  });
  const inputId = useId();
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = givenRef ?? ownRef;
  const showStop = canStop || stopping;
  /** The person was at Stop last: it drops the focus to the page when it goes off, and when it goes away. */
  const atStop = useRef(false);
  const stopRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (stopping || !atStop.current) return;
    if (!showStop) atStop.current = false;
    // Not while the person works in the document or went to something else in the pane.
    const nowhere = !document.activeElement || document.activeElement === document.body;
    if (nowhere && document.hasFocus()) (showStop ? stopRef : inputRef).current?.focus();
  }, [showStop, stopping, inputRef]);
  const hint = contextPickerHint(documentNoun);
  const chip = (formatContextChip ?? excelContextChip)(contextKind, selection ?? undefined);
  return (
    <div className="border-t border-gray-200 p-2">
      <div className="mb-1 flex items-center gap-2">
        <span
          className="min-w-0 truncate rounded-full bg-blue-50 px-2 py-0.5 text-xs text-blue-700"
          data-testid="context-chip"
          title={hint}
        >
          {chip}
        </span>
        <select
          className="ml-auto shrink-0 rounded border border-gray-200 text-xs"
          value={contextKind}
          onChange={(e) => onContextKindChange(e.target.value as WorkbookContextKind)}
          data-testid="context-select"
          title={hint}
          aria-label="Send with your question"
        >
          {contextOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <label htmlFor={inputId} className="mb-0.5 block text-xs font-medium text-gray-600">
        Your question
      </label>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          // The button goes off with the press and would drop the focus to the page.
          inputRef.current?.focus();
          onSend();
        }}
      >
        <textarea
          id={inputId}
          ref={inputRef}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          rows={2}
          placeholder={composerPlaceholder}
          className="flex-1 resize-none rounded border border-gray-300 p-2 text-sm"
          data-testid="composer-input"
        />
        {showStop ? (
          <button
            key="stop"
            ref={stopRef}
            type="button"
            aria-label="Stop answer"
            title="Stop answer"
            disabled={stopping}
            onFocus={() => {
              atStop.current = true;
            }}
            onClick={(e) => {
              // The second click of a double click on Send lands here.
              if (e.detail > 1) return;
              atStop.current = true;
              onStop?.();
            }}
            className={`${BUTTON} bg-gray-700`}
            data-testid="composer-stop"
          >
            Stop
          </button>
        ) : (
          <button
            key="send"
            type="submit"
            disabled={busy || !draft.trim()}
            className={`${BUTTON} bg-blue-600`}
            data-testid="composer-send"
          >
            Send
          </button>
        )}
      </form>
    </div>
  );
}
