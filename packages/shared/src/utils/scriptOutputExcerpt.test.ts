import { describe, expect, it } from 'vitest';
import { outputExcerpt } from './scriptOutputExcerpt';

describe('outputExcerpt (#7413)', () => {
  it('uses the last non-empty stdout line', () => {
    expect(outputExcerpt({ stdout: 'a\nb\n\n' })).toBe('b');
    expect(outputExcerpt({ stdout: 'a\r\nb\r\n \r\n' })).toBe('b');
  });

  it('handles double-serialized literal \\n sequences', () => {
    expect(outputExcerpt({ stdout: 'a\\nlast' })).toBe('last');
  });

  it('falls back to the error message, then stderr', () => {
    expect(outputExcerpt({ stdout: '', errorMessage: 'boom', stderr: 'x' })).toBe('boom');
    expect(outputExcerpt({ stderr: 'e1\ne2' })).toBe('e2');
    expect(outputExcerpt({})).toBe('');
    expect(outputExcerpt({ stdout: null, stderr: null, errorMessage: null })).toBe('');
  });

  it('truncates long lines with an ellipsis', () => {
    const out = outputExcerpt({ stdout: 'x'.repeat(500) });
    expect(out.length).toBe(140);
    expect(out.endsWith('…')).toBe(true);
  });

  it('shows the start of a last line longer than one scan', () => {
    const line = `{"start":"${'x'.repeat(50_000)}"}`;
    expect(outputExcerpt({ stdout: `a\n${line}` })).toBe(`${line.slice(0, 139)}…`);
    expect(outputExcerpt({ stdout: line })).toBe(`${line.slice(0, 139)}…`);
  });

  it.each(['\n', '\r\n', '\\n', '\\r\\n', ' '])('looks past trailing blanks longer than one scan (%j)', (blank) => {
    // Every offset of the blank against the scan start, so a cut never leaves half a line break.
    for (let extra = 0; extra < 5; extra++) {
      expect(outputExcerpt({ stdout: `a\nlast${blank.repeat(5000)}${' '.repeat(extra)}` })).toBe('last');
    }
  });
});
