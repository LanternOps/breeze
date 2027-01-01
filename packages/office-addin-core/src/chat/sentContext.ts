/**
 * What went to Breeze with a question: kept in the thread and shown as a small
 * line under the question. Holds names only, never the content itself.
 */
import { stripSheet } from '../lib/address';
import type { WorkbookContext, WorkbookContextKind } from '../api/types';

export type SentContext = {
  /**
   * 'content': the cells or the text; 'address_only': the range was too large;
   * 'empty': there was no text in it; 'nothing': the person chose "(none)";
   * 'unreadable': reading it failed.
   */
  what: 'content' | 'address_only' | 'empty' | 'nothing' | 'unreadable';
  kind: WorkbookContextKind;
  address?: string;
  sheetName?: string;
  /** Which email it was. */
  title?: string;
  itemId?: string;
  /** Not the one that went with the first try of this question. */
  another?: boolean;
};

/** Notes what a captured context sends; undefined means that it could not be read. */
export function noteSent(kind: WorkbookContextKind, context: WorkbookContext | undefined): SentContext {
  if (!context) return { what: 'unreadable', kind };
  if (context.kind === 'none') return { what: 'nothing', kind: 'none' };
  const what = context.cells || context.text ? 'content' : context.address ? 'address_only' : 'empty';
  return {
    what,
    kind: context.kind,
    ...(context.address ? { address: context.address } : {}),
    ...(context.sheetName ? { sheetName: context.sheetName } : {}),
    ...(context.title ? { title: context.title } : {}),
    ...(context.itemId ? { itemId: context.itemId } : {}),
  };
}

/** Whether both notes name their item and it is not the same one (a pinned pane, another email). */
export function isAnotherItem(before: SentContext | undefined, now: SentContext): boolean {
  if (!before?.itemId || !now.itemId) return false;
  return before.itemId !== now.itemId;
}

/** The same note from a stored question; undefined when the history does not say. */
export function sentFromHistory(contentBlocks: unknown): SentContext | undefined {
  if (!Array.isArray(contentBlocks)) return undefined;
  const block = contentBlocks.find(
    (b): b is Record<string, unknown> => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'workbook_context',
  );
  if (!block || (block.kind !== 'selection' && block.kind !== 'sheet')) return undefined;
  return noteSent(block.kind, {
    kind: block.kind,
    ...(typeof block.address === 'string' ? { address: block.address } : {}),
    ...(typeof block.sheetName === 'string' ? { sheetName: block.sheetName } : {}),
    ...(Array.isArray(block.cells) ? { cells: block.cells } : {}),
    ...(typeof block.text === 'string' ? { text: block.text } : {}),
  });
}

/** "Sheet1 A1:C20" for a range, else the host's own label ("This email"). */
function placeOf(
  sent: SentContext,
  noun: string,
  labels: ReadonlyArray<{ value: WorkbookContextKind; label: string }>,
): string {
  if (sent.address) return [sent.sheetName, stripSheet(sent.address)].filter(Boolean).join(' ');
  const name = sent.title
    ? `the ${noun} "${sent.title}"`
    : (sent.sheetName ?? labels.find((l) => l.value === sent.kind)?.label ?? 'Selection');
  return sent.another ? `${name} (not the one from your first try)` : name;
}

export function sentLine(
  sent: SentContext,
  noun: string,
  labels: ReadonlyArray<{ value: WorkbookContextKind; label: string }>,
): string {
  switch (sent.what) {
    case 'content':
      return `Sent with: ${placeOf(sent, noun, labels)}`;
    case 'address_only':
      return `${placeOf(sent, noun, labels)} is too large, only the address was sent`;
    case 'empty':
      return `Sent with: ${placeOf(sent, noun, labels)} (nothing in it)`;
    case 'nothing':
      return `Sent with: ${labels.find((l) => l.value === 'none')?.label ?? '(none)'}`;
    case 'unreadable':
      return `The ${noun} could not be read, only your question was sent`;
  }
}
