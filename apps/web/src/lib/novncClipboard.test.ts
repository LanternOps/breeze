import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { clipboardCarries } from './novncClipboard';

const extended = {
  _clipboardServerCapabilitiesFormats: { 1: true },
  _clipboardServerCapabilitiesActions: { [1 << 27]: true },
};

describe('clipboardCarries', () => {
  it.each([
    ['plain text', 'a\nb', true],
    ['the last Latin-1 character', 'ÿ', true],
    ['the first one above', 'Ā', false],
    ['one among many', 'only 5 €', false],
    ['a character of two units', '😀', false],
  ])('without the extended clipboard: %s', (_case, text, whole) => {
    expect(clipboardCarries({}, text)).toBe(whole);
  });

  it('with the extended clipboard everything goes over', () => {
    expect(clipboardCarries(extended, '日本 € 😀')).toBe(true);
  });

  it('needs both the text format and the notify action, as noVNC does', () => {
    expect(clipboardCarries({ ...extended, _clipboardServerCapabilitiesActions: {} }, '€')).toBe(false);
    expect(clipboardCarries({ ...extended, _clipboardServerCapabilitiesFormats: {} }, '€')).toBe(false);
  });

  it('noVNC still decides by these fields and numbers', () => {
    const source = readFileSync(createRequire(import.meta.url).resolve('@novnc/novnc'), 'utf8');
    expect(source).toMatch(/_clipboardServerCapabilitiesFormats\[extendedClipboardFormatText\] &&\s+this\._clipboardServerCapabilitiesActions\[extendedClipboardActionNotify\]/);
    expect(source).toMatch(/const extendedClipboardFormatText\s+= 1;/);
    expect(source).toMatch(/const extendedClipboardActionNotify\s+= 1 << 27;/);
  });
});
