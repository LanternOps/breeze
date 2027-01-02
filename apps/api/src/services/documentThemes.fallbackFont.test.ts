// Letters outside Western Europe on invoices, quotes and reports: a text that has
// one is set in the bundled font, and every other text stays as it was.
import { inflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_FONT } from '@breeze/shared/reportPdf/fallbackFontData';
import { registerThemeFonts } from './documentThemes';
import { renderInvoicePdfBuffer } from './invoicePdf';
import { renderQuotePdf } from './quotePdf';
import { fixtureBranding, makeFixtureInvoice, makeFixtureLine } from '../testUtils/invoiceRenderFixtures';

const NAMES = { polish: 'Przykładowa Spółka Łódź', turkish: 'Örnek Işık Şirketi Ağ', cyrillic: 'Пример Київ' };
const THEMES = ['classic', 'condensed'] as const;

/** Everything readable in a PDF made by pdfkit, its compressed streams opened. */
function opened(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  return raw.replace(/stream\r?\n([\s\S]*?)\r?\nendstream/g, (whole, body: string) => {
    try { return inflateSync(Buffer.from(body, 'latin1')).toString('latin1'); } catch { return whole; }
  });
}
const usesArimo = (pdf: Buffer, weight: string) => new RegExp(`/BaseFont /[A-Z]{6}\\+Arimo-${weight}`).test(opened(pdf));
/** The letters the embedded fonts say they draw (their ToUnicode tables). */
const letters = (pdf: Buffer) => new Set([...opened(pdf).matchAll(/beginbfrange([\s\S]*?)endbfrange/g)]
  .flatMap((m) => [...m[1]!.matchAll(/<([0-9a-f]{4})>/gi)].map((h) => String.fromCharCode(parseInt(h[1]!, 16)))));
const bytes = (pdf: Buffer) => pdf.toString('latin1').replace(/\(D:[^)]*\)/g, '').replace(/\/ID \[[^\]]*\]/g, '');

const invoice = (name: string, documentTheme: string) => renderInvoicePdfBuffer(
  makeFixtureInvoice({ billToName: name, documentTheme } as never), [makeFixtureLine({ name, description: 'x' })], fixtureBranding);
const quote = (name: string, theme: 'classic' | 'condensed') => renderQuotePdf(
  { id: 'q', quoteNumber: 'Q-1', billToName: name }, [{ id: 'b', blockType: 'rich_text', content: { html: `<p>Plain <em>${name}</em></p>` }, sortOrder: 0 }],
  [], async () => null, { partnerName: 'Example MSP', theme });

afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); vi.doUnmock('@breeze/shared/reportPdf/fallbackFontData'); });

describe.each(THEMES)('letters outside Western Europe (%s)', (theme) => {
  it.each(Object.entries(NAMES))('%s: every letter of the name is in a font of the invoice and the quote', async (_language, name) => {
    for (const pdf of [await invoice(name, theme), await quote(name, theme)]) {
      expect(usesArimo(pdf, 'Bold') || usesArimo(pdf, 'Regular')).toBe(true);
      const drawn = letters(pdf);
      expect([...name].filter((ch) => !drawn.has(ch) && ch.charCodeAt(0) > 0x7f && !(ch.charCodeAt(0) <= 0xff))).toEqual([]);
    }
  });

  it('a Western European document embeds no further font', async () => {
    for (const pdf of [await invoice('Müller-Straße “Büro”', theme), await quote('Müller-Straße', theme)]) {
      expect(opened(pdf)).not.toContain('Arimo');
    }
  });

  it('a name in the bundled font takes the line the built-in one takes, and the font goes back', () => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const fonts = registerThemeFonts(doc, theme);
    doc.font(fonts.body.bold).fontSize(12);
    const plain = doc.heightOfString('Lodz', { width: 200 });
    expect(doc.heightOfString('Łódź', { width: 200 })).toBe(plain);
    doc.text('Łódź', 50, 100, { width: 200 });
    expect(doc.y).toBe(100 + plain);
    const width = doc.widthOfString('Plain');
    doc.widthOfString('Київ');
    expect(doc.widthOfString('Plain')).toBe(width);
  });

  it('a letter stored as base and accent is measured as the one letter it is', () => {
    const doc = new PDFDocument();
    doc.font(registerThemeFonts(doc, theme).body.regular);
    expect(doc.widthOfString('S\u0327irket')).toBe(doc.widthOfString('\u015eirket'));
  });
});

describe('letters that only some fonts lack', () => {
  // Š and Ž are in the built-in fonts, but not in the condensed body font.
  it.each([['classic', false], ['condensed', true]] as const)('Š and Ž (%s)', async (theme, bundled) => {
    expect(opened(await invoice('Šance Žena', theme)).includes('Arimo')).toBe(bundled);
  });

  it('the condensed heading writes Polish itself', () => {
    const doc = new PDFDocument();
    const fonts = registerThemeFonts(doc, 'condensed');
    const registered = vi.spyOn(doc, 'registerFont');
    doc.font(fonts.heading.bold).widthOfString('Łódź');
    expect(registered).not.toHaveBeenCalled();
    doc.font(fonts.heading.bold).widthOfString('Київ');
    expect(registered).toHaveBeenCalledTimes(1);
  });
});

describe('without a usable font', () => {
  it('invoice, quote and report are made as before, with one warning', async () => {
    vi.resetModules();
    vi.doMock('@breeze/shared/reportPdf/fallbackFontData', () => ({ FALLBACK_FONT: { regular: 'AAAA', bold: 'AAAA' } }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = await import('./invoicePdf');
    const brokenQuote = await import('./quotePdf');
    const row = makeFixtureInvoice({ billToName: NAMES.polish });
    const pdfs = [
      await broken.renderInvoicePdfBuffer(row, [], fixtureBranding),
      await broken.renderInvoicePdfBuffer(row, [], fixtureBranding),
      await brokenQuote.renderQuotePdf({ id: 'q', billToName: NAMES.turkish }, [], [], async () => null, { partnerName: 'Example MSP' }),
    ];
    for (const pdf of pdfs) { expect(pdf.subarray(0, 5).toString()).toBe('%PDF-'); expect(opened(pdf)).not.toContain('Arimo'); }
    expect(bytes(pdfs[0]!)).toBe(bytes(pdfs[1]!));
    expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('[pdf]'))).toHaveLength(1);
  });
});

describe('report PDFs of the API', () => {
  it('have the font as soon as the document module is loaded', async () => {
    const { buildReportPdf } = await import('@breeze/shared/reportPdf');
    await import('./documentThemes');
    const doc = buildReportPdf([{ hostname: 'WS-1', displayName: NAMES.cyrillic }], { reportType: 'device_inventory', generatedAt: 'Nov 9, 2026', timezone: 'UTC' });
    expect(Object.keys(doc.getFontList())).toContain('Arimo');
    expect(FALLBACK_FONT.regular.length).toBeGreaterThan(1000);
  });
});
