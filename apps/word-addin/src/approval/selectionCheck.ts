/**
 * Binds a Word approval card to the selection the user saw when the change was
 * proposed. insert_text and format_text act on whatever is selected when they
 * run, so without this a card applied after the user clicked elsewhere would
 * write at the new spot.
 *
 * Two signals, either of which refuses the write:
 *  - a selection-change counter, fed by Office's DocumentSelectionChanged
 *    event, which also catches a moved cursor (an empty selection reads the
 *    same text everywhere);
 *  - the selected text, read again at apply time, which catches an edit to the
 *    selection.
 *
 * On a host where the event subscription failed, only the text is left. That
 * cannot tell one occurrence of the same text (or a moved empty cursor) from
 * another, so a selection-dependent write is refused there.
 */
import type { TargetCheck } from '@breeze/office-addin-core';

const SELECTION_MOVED =
  'The selection changed after this change was proposed, so nothing was written.';
const SELECTION_UNTRACKED =
  'The selection changed or cannot be tracked in this version of Word, so nothing was written.';

let selectionChanges = 0;
/** The Office document object the handler is registered on (re-registered if it changes). */
let watchedDocument: unknown = null;
let watching = false;

function ensureWatching(): void {
  const officeGlobal = (globalThis as { Office?: typeof Office }).Office;
  const doc = officeGlobal?.context?.document;
  if (!doc || doc === watchedDocument) return;
  watchedDocument = doc;
  watching = true;
  try {
    doc.addHandlerAsync(
      officeGlobal.EventType.DocumentSelectionChanged,
      () => {
        selectionChanges += 1;
      },
      (result) => {
        if (String(result.status) !== 'succeeded') watching = false;
      },
    );
  } catch {
    watching = false;
  }
}

async function readSelectionText(): Promise<string> {
  return Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.load('text');
    await context.sync();
    return selection.text;
  });
}

/** Capture the current selection; the returned check refuses once it moved. */
export async function captureSelectionCheck(): Promise<TargetCheck> {
  ensureWatching();
  const changesAtProposal = selectionChanges;
  const textAtProposal = await readSelectionText();
  return async () => {
    // Without the event, the text alone cannot tell where the selection is.
    if (!watching) return SELECTION_UNTRACKED;
    if (selectionChanges !== changesAtProposal) return SELECTION_MOVED;
    const textNow = await readSelectionText();
    return textNow === textAtProposal ? null : SELECTION_MOVED;
  };
}
