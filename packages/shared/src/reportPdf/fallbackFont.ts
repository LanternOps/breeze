// The built-in PDF fonts write Western European letters only. A text with another
// Latin letter (Polish, Turkish, Czech, Vietnamese...) or a Cyrillic one is set in a
// bundled font (fallbackFontData.ts); every other text keeps the built-in one, so a
// document without such a text stays the same bytes.
//
// The font is not part of this module. The web app loads it with `loadReportFonts`
// before it builds a report that needs it; the API hands it over at start
// (`setFallbackFont`, documentThemes.ts). Without it a report is still built.
import type { jsPDF } from 'jspdf';

/** The two weights as base64 TrueType files. */
export interface FallbackFontData { regular: string; bold: string }

// The letters beyond Latin-1 that the font was cut down to, and the signs ₴ ₺ ₽ №.
// Combining accents count: "S" + cedilla is the same letter as "Ş".
const BUNDLED_LETTER =
  /[\u0100-\u017f\u018f\u01a0\u01a1\u01af\u01b0\u01cd-\u01dc\u01e6\u01e7\u01ea\u01eb\u0218-\u021b\u0259\u0300-\u0304\u0306-\u030c\u031b\u0323\u0326-\u0328\u0400-\u045f\u0490-\u04ff\u1e80-\u1e85\u1e9e\u1ea0-\u1ef9\u20b4\u20ba\u20bd\u2116]/;

/** The ones of them that the built-in PDF fonts have too (Windows-1252). */
const BUILT_IN_LETTERS = /[\u0152\u0153\u0160\u0161\u0178\u017d\u017e]/g;

/** True for a text with a letter beyond Latin-1 that the bundled font has. */
export const hasBundledLetter = (text: string): boolean => BUNDLED_LETTER.test(text);

/** True for a text with a letter that the built-in PDF fonts cannot write and the bundled one can. */
export const needsFallbackFont = (text: string): boolean =>
  hasBundledLetter(text) && hasBundledLetter(text.replace(BUILT_IN_LETTERS, ''));

let font: FallbackFontData | null = null;
let warned = false;

/** One warning in the log however many documents it concerns. */
export function warnFallbackFontMissing(reason?: unknown): void {
  if (warned) return;
  warned = true;
  console.warn('[pdf] The font for letters outside Western Europe is not available; such names print with wrong letters', ...(reason === undefined ? [] : [reason]));
}

export function setFallbackFont(data: FallbackFontData): void { font = data; }
export const fallbackFontAvailable = (): boolean => font !== null;

/** Load the font into this process. Never throws; a later call tries again. */
export async function loadFallbackFont(): Promise<void> {
  if (font) return;
  try {
    font = (await import('./fallbackFontData')).FALLBACK_FONT;
  } catch (err) {
    warnFallbackFontMissing(err);
  }
}

/**
 * Call it before `buildReportPdf` in the browser, with what the report prints: it
 * loads the font when a text needs it, and does nothing otherwise. Never throws.
 */
export async function loadReportFonts(rows: unknown[], printed: Record<string, unknown>): Promise<void> {
  if (!font && needsFallbackFont(JSON.stringify([rows, printed]))) await loadFallbackFont();
}

/**
 * A text as the bundled font can write it: composed letters, plain spaces, and no
 * control or zero-width character, which it has no glyph for (pdfkit draws a box
 * there, jsPDF ends the line).
 */
export const textForFallbackFont = (text: string): string =>
  text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/[^\P{Cc}\n]/gu, '');

/** "?" for a letter that the bundled font has not (Greek, Chinese): jsPDF would leave it out without a word. */
function withoutUnknown(doc: jsPDF, text: string): string {
  const { metadata } = doc.getFont() as { metadata?: { characterToGlyph?: (code: number) => number } };
  if (typeof metadata?.characterToGlyph !== 'function') return text;
  return [...text].map((ch) => (ch === '\n' || metadata.characterToGlyph!(ch.codePointAt(0)!) ? ch : '?')).join('');
}

const FAMILY = 'Arimo';

/** Put one weight into the document on its first use. False when it cannot be used. */
function addWeight(doc: jsPDF, weight: 'normal' | 'bold', added: Map<string, boolean>): boolean {
  const known = added.get(weight);
  if (known !== undefined) return known;
  let usable = false;
  try {
    if (font) {
      const file = `${FAMILY}-${weight}.ttf`;
      doc.addFileToVFS(file, weight === 'bold' ? font.bold : font.regular);
      doc.addFont(file, FAMILY, weight);
      doc.setFont(FAMILY, weight);
      // jsPDF reports a file it cannot read to the console and goes on without letters.
      usable = Boolean((doc.getFont() as { metadata?: { cmap?: { unicode?: unknown } } }).metadata?.cmap?.unicode);
    }
    if (!usable) warnFallbackFontMissing();
  } catch (err) {
    warnFallbackFontMissing(err);
  }
  added.set(weight, usable);
  return usable;
}

/**
 * Make `doc` draw and measure a text that needs it in the bundled font, in the weight
 * that is set, and go back to the font that was set. All report code, and the table
 * plugin, writes through these four methods.
 */
export function useFallbackFont(doc: jsPDF): void {
  const added = new Map<string, boolean>();
  const methods = doc as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ['text', 'getTextWidth', 'getStringUnitWidth', 'splitTextToSize']) {
    const original = methods[method];
    if (typeof original !== 'function') continue; // a test's stand-in document
    methods[method] = (...args: unknown[]) => {
      const text = args[0] as string | string[];
      const lines = Array.isArray(text) ? text : [text];
      if (!lines.some((line) => typeof line === 'string' && needsFallbackFont(line))) return original.apply(doc, args);
      const { fontName, fontStyle } = doc.getFont();
      if (fontName === FAMILY) return original.apply(doc, args);
      const weight = /bold/.test(fontStyle) ? 'bold' : 'normal';
      try {
        if (!addWeight(doc, weight, added)) {
          doc.setFont(fontName, fontStyle);
          return original.apply(doc, args);
        }
        doc.setFont(FAMILY, weight);
        const write = (line: unknown) => (typeof line === 'string' ? withoutUnknown(doc, textForFallbackFont(line)) : line);
        const composed = Array.isArray(text) ? text.map(write) : write(text);
        return original.apply(doc, [composed, ...args.slice(1)]);
      } finally {
        doc.setFont(fontName, fontStyle);
      }
    };
  }
}
