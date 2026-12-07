import { describe, expect, it } from 'vitest';
import { subjectFromText } from '../index';

describe('subjectFromText', () => {
  it.each([
    ['Printer is offline\nIt started this morning', 'Printer is offline'],
    ['\n\n  Hi  \n', 'Hi'],
    ['A'.repeat(70) + ' ' + 'b'.repeat(29), 'A'.repeat(70) + '…'],
    ['🐈'.repeat(80), '🐈'.repeat(80)],
    ['🐈'.repeat(81), '🐈'.repeat(79) + '…'],
  ])('uses the first non-empty line and fits 80 code points (case %#)', (text, subject) => {
    expect(subjectFromText(text)).toBe(subject);
  });
});
