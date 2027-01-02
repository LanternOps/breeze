import { describe, expect, it } from 'vitest';
import { restoredDraft } from './restoredDraft';

describe('restoredDraft', () => {
  it.each([
    ['an empty box gets the refused text', 'first', '', 'first'],
    ['blanks count as empty', 'first', '  \n', 'first'],
    ['text typed meanwhile is kept under it', 'first', 'second', 'first\nsecond'],
    ['the same text is not doubled', 'first', 'first ', 'first'],
  ])('%s', (_name, refused, current, expected) => {
    expect(restoredDraft(refused, current)).toBe(expected);
  });
});
