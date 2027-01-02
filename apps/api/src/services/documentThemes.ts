// Document theme registry for the proposal presentation system (Task 4).
//
// A "theme" controls which font family a rendered proposal/quote PDF uses.
// `classic` is the long-standing default and deliberately resolves to
// pdfkit's built-in Helvetica family — zero file I/O, zero registration —
// so existing renderers that don't opt into theming keep producing byte-for-
// byte the same output they do today.
//
// `condensed` is the new theme: Barlow Condensed for headings, DM Sans for
// body copy. Both are OFL-licensed and vendored under apps/api/assets/fonts
// (see that directory's OFL-*.txt files for license text). Only one heading
// weight (SemiBold) is vendored by design, so both the heading.regular and
// heading.bold slots resolve to the same registered face.
//
// registerThemeFonts THROWS if a condensed font file is missing rather than
// silently falling back to Helvetica — a silent fallback would ship a
// document that looks subtly wrong with no signal to anyone (spec §3).

import fs from 'node:fs';
import path from 'node:path';
import { explicitDocumentPageSize, resolvePartnerDocumentPageSize, type PartnerPageSizeInput } from '@breeze/shared/documents';
import { hasBundledLetter, needsFallbackFont, setFallbackFont, textForFallbackFont, warnFallbackFontMissing } from '@breeze/shared/reportPdf/fallbackFont';
import { FALLBACK_FONT } from '@breeze/shared/reportPdf/fallbackFontData';
import { breezeRegion } from '../config/env';

// The report PDFs of this process (buildReportPdf) use the same font. The bundle
// carries it, so there is no file for an image to miss.
setFallbackFont(FALLBACK_FONT);

export type DocumentThemeId = 'classic' | 'condensed';
export type DocumentPageSize = 'letter' | 'a4';

export interface PdfThemeFonts {
  heading: { regular: string; bold: string };
  body: { regular: string; bold: string; italic: string; boldItalic: string };
}

// Resolved once at module load. Primary path: `process.cwd()/assets/fonts` —
// the API runs with cwd() = apps/api (Dockerfile WORKDIR / package.json
// `start` script), so this covers both dev and production without touching
// __dirname at all. The __dirname-relative candidates are a fallback for run
// contexts where cwd isn't apps/api (e.g. a test runner invoked from repo
// root), and have to account for two different possible layouts because
// __dirname's meaning depends on how this module was loaded:
//   - bundled:   tsup inlines this file into apps/api/dist/index.cjs, so
//                __dirname = apps/api/dist and assets live one level up
//                (../assets/fonts).
//   - unbundled: running from src/services (e.g. ts-node/tsx/vitest without
//                going through the dist bundle), so assets live two levels
//                up (../../assets/fonts).
// __dirname is only defined under CJS — the production tsup build, and
// vitest (CJS-transpiled). Integration boot runs `tsx src/index.ts` in real
// ESM, where __dirname doesn't exist at all (not even as undefined — it's an
// unbound identifier), so it must be guarded rather than referenced directly.
// Deliberately not import.meta.dirname: that's ESM-only and would break the
// CJS tsup build. Under ESM/tsx the cwd candidate is correct anyway (dev
// servers run from apps/api), so dropping the __dirname candidates there
// loses nothing.
// If none of the candidates exist (e.g. a unit-test process with no fonts
// vendored at all), fall back to the cwd-based path anyway so
// registerThemeFonts still throws its loud per-file error instead of
// resolving to a nonsense path.
const FONT_DIR = resolveFontDir();

function resolveFontDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), 'assets/fonts');
  const moduleDir = typeof __dirname !== 'undefined' ? __dirname : null;
  const candidates = [
    cwdCandidate,
    ...(moduleDir
      ? [
          path.resolve(moduleDir, '../assets/fonts'), // bundled dist layout
          path.resolve(moduleDir, '../../assets/fonts'), // unbundled src layout
        ]
      : []),
  ];
  return candidates.find((dir) => fs.existsSync(dir)) ?? cwdCandidate;
}

export { FONT_DIR };

const CONDENSED_FONT_FILES = {
  'Doc-Heading': 'BarlowCondensed-SemiBold.ttf',
  'Doc-Body': 'DMSans-Regular.ttf',
  'Doc-Body-Bold': 'DMSans-Bold.ttf',
  'Doc-Body-Italic': 'DMSans-Italic.ttf',
  'Doc-Body-BoldItalic': 'DMSans-BoldItalic.ttf',
} as const;

const CLASSIC_FONTS: PdfThemeFonts = {
  heading: { regular: 'Helvetica', bold: 'Helvetica-Bold' },
  body: {
    regular: 'Helvetica',
    bold: 'Helvetica-Bold',
    italic: 'Helvetica-Oblique',
    boldItalic: 'Helvetica-BoldOblique',
  },
};

// Only one heading weight (SemiBold) is vendored, so both heading slots point
// at the same registered face — see module doc comment.
const CONDENSED_FONTS: PdfThemeFonts = {
  heading: { regular: 'Doc-Heading', bold: 'Doc-Heading' },
  body: {
    regular: 'Doc-Body',
    bold: 'Doc-Body-Bold',
    italic: 'Doc-Body-Italic',
    boldItalic: 'Doc-Body-BoldItalic',
  },
};

export function resolveThemeId(raw: string | null | undefined): DocumentThemeId {
  return raw === 'condensed' ? 'condensed' : 'classic';
}

export function resolvePageSize(raw: string | null | undefined): DocumentPageSize {
  return raw === 'letter' ? 'letter' : 'a4';
}

/**
 * #12097: the page size a partner that has no country on file prints on —
 * A4 on the EU deployment, Letter elsewhere (the pre-#12097 column default).
 */
export function deploymentDefaultPageSize(): DocumentPageSize {
  return breezeRegion() === 'eu' ? 'a4' : 'letter';
}

/**
 * #12097: the partner's document page size — its explicit choice, else its
 * region default (billing letterhead country → company-details country →
 * deployment). Every reader of `partners.document_page_size` goes through
 * this; the column alone is NULL for a partner that never chose. Pass a row
 * carrying `documentPageSize`, `billingAddressCountry` and `settings`.
 */
export function resolvePartnerPageSize(partner: PartnerPageSizeInput | null | undefined): DocumentPageSize {
  return resolvePartnerDocumentPageSize(partner, deploymentDefaultPageSize()).pageSize;
}

/**
 * #12097: the page-size fields a partner-settings response carries.
 * `documentPageSize` stays the size documents print on (never null, so a
 * client that only reads it keeps working); `documentPageSizeChoice` is the
 * stored choice (null = follow the region default); `documentPageSizeFallback`
 * is the deployment default the Billing → Documents form needs to show the
 * region default live while the country is being edited.
 */
export function partnerPageSizeWire(partner: PartnerPageSizeInput): {
  documentPageSize: DocumentPageSize;
  documentPageSizeChoice: DocumentPageSize | null;
  documentPageSizeFallback: DocumentPageSize;
} {
  return {
    documentPageSize: resolvePartnerPageSize(partner),
    documentPageSizeChoice: explicitDocumentPageSize(partner.documentPageSize),
    documentPageSizeFallback: deploymentDefaultPageSize(),
  };
}

export function pdfPageSize(size: DocumentPageSize): 'LETTER' | 'A4' {
  return size === 'letter' ? 'LETTER' : 'A4';
}

/** The parts of a pdfkit document the fallback font needs and its types leave out. */
interface PdfkitFont {
  name: string;
  ascender: number;
  descender: number;
  lineGap: number;
  /** Embedded fonts only: the built-in ones have no such method. */
  font: { hasGlyphForCodePoint?: (code: number) => boolean };
}
interface FontState { _font: PdfkitFont; _fontSource: unknown; _fontFamily: unknown }
type AnyMethod = (...args: unknown[]) => unknown;

/** Does the font that is set lack a letter of `text` that the bundled font has? */
function lacksLetters(current: PdfkitFont, text: string): boolean {
  if (typeof current.font.hasGlyphForCodePoint !== 'function') return needsFallbackFont(text);
  return hasBundledLetter(text) && [...text].some((ch) => hasBundledLetter(ch) && !current.font.hasGlyphForCodePoint!(ch.codePointAt(0)!));
}

/**
 * Draw and measure a text whose letters the font in use does not have (Polish,
 * Turkish, Cyrillic...) in the bundled font, in the same weight, and go back to
 * the font in use. It takes over the line metrics of the font it stands in for,
 * so lines keep their height and their baseline. A document without such a text
 * never opens it and stays the same bytes.
 *
 * Call it once, right after the document is made. Not for the certificate of a
 * signed agreement: that is drawn anew for each download and must stay, byte for
 * byte, what it was (agreementCertificateVersion.ts).
 */
export function useFallbackFont(doc: PDFKit.PDFDocument): void {
  const state = doc as unknown as FontState;
  const methods = doc as unknown as Record<string, AnyMethod>;
  const registered = new Set<string>();
  let usable = true;
  for (const method of ['text', 'widthOfString', 'heightOfString']) {
    const original = methods[method];
    if (!original) continue;
    methods[method] = (...args: unknown[]) => {
      const text = args[0];
      if (!usable || typeof text !== 'string' || !lacksLetters(state._font, text)) return original.apply(doc, args);
      const { _font, _fontSource, _fontFamily } = state;
      const bold = /bold/i.test(_font.name);
      const name = bold ? 'Doc-Fallback-Bold' : 'Doc-Fallback';
      try {
        if (!registered.has(name)) doc.registerFont(name, Buffer.from(bold ? FALLBACK_FONT.bold : FALLBACK_FONT.regular, 'base64'));
        registered.add(name);
        doc.font(name);
      } catch (err) {
        usable = false;
        warnFallbackFontMissing(err);
        Object.assign(state, { _font, _fontSource, _fontFamily });
        return original.apply(doc, args);
      }
      const { ascender, descender, lineGap } = _font;
      Object.assign(state._font, { ascender, descender, lineGap });
      try {
        return original.apply(doc, [textForFallbackFont(text), ...args.slice(1)]);
      } finally {
        Object.assign(state, { _font, _fontSource, _fontFamily });
      }
    };
  }
}

/**
 * Registers the theme's font files on `doc` (no-op for classic) and returns
 * the font-name table to draw with. THROWS if a font file is missing — a
 * silent Helvetica fallback would ship wrong documents (spec §3).
 */
export function registerThemeFonts(doc: PDFKit.PDFDocument, theme: DocumentThemeId): PdfThemeFonts {
  if (theme === 'classic') return CLASSIC_FONTS;

  for (const [fontName, fileName] of Object.entries(CONDENSED_FONT_FILES)) {
    const filePath = path.join(FONT_DIR, fileName);
    try {
      fs.accessSync(filePath, fs.constants.R_OK);
    } catch (err) {
      throw new Error(`document theme font missing: ${filePath}`, { cause: err });
    }
    doc.registerFont(fontName, filePath);
  }

  return CONDENSED_FONTS;
}

/**
 * The sender's name at the top left of an invoice or a quote: 20pt, smaller
 * only when it would otherwise run over the header rule at y = 100.
 */
export function drawHeaderWordmark(doc: PDFKit.PDFDocument, name: string, x: number, width: number, fonts: PdfThemeFonts): void {
  doc.fillColor('#111827').font(fonts.heading.bold);
  let size = 20;
  while (size > 8 && doc.fontSize(size).heightOfString(name, { width }) > 48) size -= 1;
  doc.fontSize(size).text(name, x, 50, { width });
}

/**
 * The footer band of every page: a name on the left, the document's number and
 * "Page X of Y" on the right. Call it after all content, on a document made
 * with `bufferPages`, so the page count is final. The bottom margin is zeroed
 * while stamping: pdfkit adds a page when text lands inside the margin band,
 * which would otherwise spawn a blank trailing page per footer.
 */
export function drawPageFooters(
  doc: PDFKit.PDFDocument,
  fonts: PdfThemeFonts,
  { left, number, pageOf = (page, count) => `Page ${page} of ${count}` }:
  { left: string; number: string; pageOf?: (page: number, count: number) => string },
): void {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const fLeft = doc.page.margins.left;
    const fRight = doc.page.width - doc.page.margins.right;
    const fWidth = fRight - fLeft;
    const ruleY = doc.page.height - 38;
    doc.moveTo(fLeft, ruleY).lineTo(fRight, ruleY).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
    doc.fillColor('#9ca3af').fontSize(7.5).font(fonts.body.regular);
    doc.text(left, fLeft, ruleY + 7, { width: fWidth * 0.68, height: 10, lineBreak: false, ellipsis: true });
    doc.text(`${number} · ${pageOf(i + 1, range.count)}`, fLeft, ruleY + 7, { width: fWidth, align: 'right', lineBreak: false });
    doc.page.margins.bottom = savedBottom;
  }
}
