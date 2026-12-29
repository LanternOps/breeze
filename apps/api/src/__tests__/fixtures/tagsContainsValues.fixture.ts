/**
 * The values of `tags contains` (#14329), shared by its unit test
 * (`services/filterEngine.tagsContains.test.ts`) and its integration test
 * (`__tests__/integration/tagsContainsFilter.integration.test.ts`), so the
 * validation and compilation paths are checked over one table.
 *
 * The value is one text: a string, or a list of exactly one string. The
 * explicit empty string is a text (it matches every row with at least one tag).
 */

/** Values read as one text, with the text each reads as. */
export const TAGS_CONTAINS_ACCEPTED: ReadonlyArray<{ label: string; value: unknown; text: string }> = [
  { label: 'a string', value: 'Pos', text: 'Pos' },
  { label: 'a list of one string', value: ['Pos'], text: 'Pos' },
  { label: 'the empty string', value: '', text: '' },
  { label: 'a list of the empty string', value: [''], text: '' },
];

/** Values that are not one text: refused by validation, never compiled. */
export const TAGS_CONTAINS_REFUSED: ReadonlyArray<{ label: string; value: unknown }> = [
  { label: 'a list holding an empty list', value: [[]] },
  { label: 'a list holding a list of one string', value: [['pos']] },
  { label: 'a list holding a list of two strings', value: [['pos', 'lab']] },
  { label: 'a list holding null', value: [null] },
  { label: 'a list holding an object', value: [{ a: 1 }] },
  { label: 'a list holding a number', value: [7] },
  { label: 'a list holding a boolean', value: [true] },
  { label: 'null', value: null },
  { label: 'an object', value: { a: 1 } },
  { label: 'a number', value: 7 },
  { label: 'a boolean', value: true },
  { label: 'an empty list', value: [] },
  { label: 'a list of two strings', value: ['pos', 'lab'] },
];
