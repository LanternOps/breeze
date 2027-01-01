/**
 * Word write-preview builder. Word edits are linear text, not a grid: cards for
 * insert_text and find_replace use the `text` WritePreview variant, with the
 * full text that goes and the full text that comes; format_text is a `summary`
 * with the values that will be set.
 *
 * insert_text and format_text act on the current selection, so their cards
 * carry a targetCheck captured here, at proposal time: Apply is refused if the
 * selection has moved since (selectionCheck.ts). find_replace is document-wide;
 * its card says how many places there are, and Apply is refused when that
 * number is no longer true.
 */
import type { WritePreview } from '@breeze/office-addin-core';
import {
  INSERT_LOCATIONS,
  optionalString,
  requireString,
  ToolInputError,
  type InsertLocationName,
} from '../tools/helpers';
import { captureSelectionCheck } from './selectionCheck';

const WHERE: Record<InsertLocationName, string> = {
  Replace: 'At the cursor',
  Start: 'At the start of the selection',
  End: 'At the end of the selection',
  Before: 'Before the selection',
  After: 'After the selection',
};

/** The selected text as the card can show it (Word ends a paragraph with \r). */
async function readSelected(): Promise<{ text: string; isEmpty: boolean }> {
  return Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.load(['text', 'isEmpty']);
    await context.sync();
    return { text: selection.text.replace(/\r\n?|\v/g, '\n'), isEmpty: selection.isEmpty };
  });
}

/** How often find_replace will replace: the same search as the tool does. */
async function countPlaces(query: string, options: { matchCase: boolean; matchWholeWord: boolean }): Promise<number> {
  return Word.run(async (context) => {
    const results = context.document.body.search(query, options);
    results.load('items');
    await context.sync();
    return results.items.length;
  });
}

const places = (count: number): string => (count === 1 ? '1 place' : `${count} places`);

/** The formatting format_text will apply, as values: "bold, font color #FF0000". */
function describeFormat(raw: unknown): string {
  const format = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const parts: string[] = [];
  if (typeof format.bold === 'boolean') parts.push(format.bold ? 'bold' : 'not bold');
  if (typeof format.italic === 'boolean') parts.push(format.italic ? 'italic' : 'not italic');
  if (typeof format.underline === 'boolean') parts.push(format.underline ? 'underlined' : 'not underlined');
  if (typeof format.fontColor === 'string') parts.push(`font color ${format.fontColor}`);
  if (typeof format.fontSize === 'number') parts.push(`font size ${format.fontSize}`);
  if (parts.length === 0) throw new ToolInputError('format contained nothing that can be applied');
  return parts.join(', ');
}

export async function buildWordPreview(
  toolName: string,
  input: Record<string, unknown>,
): Promise<WritePreview> {
  switch (toolName) {
    case 'insert_text': {
      const text = requireString(input, 'text');
      const location = requireString(input, 'location') as InsertLocationName;
      if (!INSERT_LOCATIONS.includes(location))
        throw new ToolInputError(`location must be one of ${INSERT_LOCATIONS.join(', ')} (got "${location}")`);
      // The check first: a selection that moves while its text is read is refused.
      const targetCheck = await captureSelectionCheck();
      const goes = location === 'Replace' ? await readSelected() : { text: '', isEmpty: true };
      const target = goes.text
        ? 'Replaces the selected text'
        : goes.isEmpty
          ? WHERE[location]
          : 'Replaces the selected picture or object'; // selected, but no text in it
      return {
        kind: 'text',
        toolName,
        target,
        ...(goes.text ? { before: goes.text } : {}),
        after: text,
        targetCheck,
      };
    }
    case 'format_text':
      return {
        kind: 'summary',
        toolName,
        target: 'selection',
        description: `Format the selected text: ${describeFormat(input.format)}`,
        targetCheck: await captureSelectionCheck(),
      };
    case 'find_replace': {
      const query = requireString(input, 'query');
      const options = { matchCase: input.matchCase === true, matchWholeWord: input.matchWholeWord === true };
      const count = await countPlaces(query, options);
      const only = [
        ...(options.matchCase ? ['same upper and lower case'] : []),
        ...(options.matchWholeWord ? ['whole words only'] : []),
      ];
      return {
        kind: 'text',
        toolName,
        target: `${count === 0 ? 'No place' : places(count)} in the document${only.length ? ` (${only.join(', ')})` : ''}`,
        before: query,
        after: optionalString(input, 'replace') ?? '',
        targetCheck: async () => {
          const now = await countPlaces(query, options);
          return now === count
            ? null
            : `The text was in ${places(count)} when this change was proposed and is in ${places(now)} now.`;
        },
      };
    }
    default:
      return { kind: 'summary', toolName, target: '', description: `Run ${toolName}` };
  }
}
