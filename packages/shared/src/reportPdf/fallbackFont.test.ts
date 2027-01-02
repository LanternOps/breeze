import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsPDF } from 'jspdf';

const name = { polish: 'Przykładowa Spółka Łódź', turkish: 'Örnek Işık Şirketi', cyrillic: 'Пример Київ' };
const today = ['Beispiel Süd GmbH, Straße 1 – “Büro”', 'Œuvre Šance Žena €5 Ÿ ƒ', 'CPU ≥ 90 → alert', '日本', 'Ελλάδα', ''];
const opts = { reportType: 'device_inventory', generatedAt: 'Nov 9, 2026', timezone: 'UTC' };
const fonts = (doc: jsPDF) => [...new Set([...doc.output().matchAll(/\/BaseFont \/(\S*Arimo\S*)/g)].map((m) => m[1]))];
/** What a PDF holds, apart from its date and id. */
const bytes = (doc: jsPDF) => doc.output().replace(/\(D:[^)]*\)/g, '').replace(/\/ID \[[^\]]*\]/g, '');

// Each test starts as a fresh process does: no font loaded, no warning given.
let report: typeof import('./index');
beforeEach(async () => {
  vi.resetModules();
  vi.doUnmock('./fallbackFontData');
  report = await import('./index');
});
afterEach(() => { vi.restoreAllMocks(); });

describe('needsFallbackFont', () => {
  it.each(Object.values(name))('a name the built-in fonts cannot write: %s', (text) => {
    expect(report.needsFallbackFont(text)).toBe(true);
  });
  it('a letter stored as base and accent', () => expect(report.needsFallbackFont('S\u0327irket')).toBe(true));
  it.each(['500 ₺', '500 ₴', '500 ₽', '№ 5'])('a sign of a country that the font serves: %s', (text) => {
    expect(report.needsFallbackFont(text)).toBe(true);
  });
  it.each(today)('not a text of today: %s', (text) => expect(report.needsFallbackFont(text)).toBe(false));

  it('the font has every letter it is chosen for', async () => {
    const { FALLBACK_FONT } = await import('./fallbackFontData');
    for (const style of ['regular', 'bold'] as const) {
      const doc = new jsPDF();
      doc.addFileToVFS('f.ttf', FALLBACK_FONT[style]);
      doc.addFont('f.ttf', 'F', 'normal');
      doc.setFont('F', 'normal');
      const codeMap = (doc.getFont() as unknown as { metadata: { cmap: { unicode: { codeMap: Record<number, number> } } } }).metadata.cmap.unicode.codeMap;
      const missing = Array.from({ length: 0x2200 }, (_, code) => code)
        .filter((code) => report.needsFallbackFont(String.fromCharCode(code)) && !codeMap[code]);
      expect(missing).toEqual([]);
    }
  });
});

describe('report PDF with names outside Western Europe', () => {
  const rows = (text: string) => [{ hostname: 'WS-1', displayName: text }];

  it.each(Object.entries(name))('%s: the name is set in the bundled font', async (_language, text) => {
    await report.loadReportFonts(rows(text), {});
    expect(fonts(report.buildReportPdf(rows(text), opts))).toEqual(['Arimo']);
  });

  it.each([
    ['a letter that the font has not is a question mark, not a gap', 'Łódź Αθήνα', 'Łódź ?????'],
    ['thin and zero-width spaces', 'Łódź\u2009\u200bGmbH', 'Łódź GmbH'],
  ])('%s', async (_what, text, shown) => {
    await report.loadReportFonts(rows(text), {});
    expect(bytes(report.buildReportPdf(rows(text), opts))).toBe(bytes(report.buildReportPdf(rows(shown), opts)));
  });

  it('a bold name takes the bold weight', async () => {
    const branding = { name: name.polish, logoDataUrl: null, logoAspect: null };
    await report.loadReportFonts([], { branding });
    expect(report.buildReportPdf([], { ...opts, branding }).getFontList().Arimo!.sort()).toEqual(['bold', 'normal']);
  });

  it('keeps the accents and letters of a notable alert', async () => {
    const summary = {
      org: { id: 'o', name: 'Example' }, devices: { total: 1, online: 1 }, alerts: { total: 1, critical: 1 },
      notableAlerts: [{ severity: 'critical', title: `${name.polish} ≥ 5`, device: name.turkish, triggeredAt: '2026-11-09T12:00:00Z', status: 'active' }],
    } as never;
    await report.loadReportFonts([], { summary });
    const text = vi.spyOn(jsPDF.API as unknown as { getTextWidth: (text: string) => number }, 'getTextWidth');
    report.buildReportPdf([], { ...opts, reportType: 'executive_summary', summary });
    const measured = text.mock.calls.map((call) => call[0]);
    expect(measured).toContain(`${name.polish} >= 5`);
    expect(measured).toContain(name.turkish);
  });

  it('a report with none of these letters is the same bytes with and without the font', async () => {
    for (const text of today) {
      const before = bytes(report.buildReportPdf(rows(text), opts));
      await (await import('./fallbackFont')).loadFallbackFont();
      expect(bytes(report.buildReportPdf(rows(text), opts))).toBe(before);
    }
  });

  it('loads the font only for a report that needs it', async () => {
    const loaded = vi.fn();
    vi.doMock('./fallbackFontData', async (original) => { loaded(); return original(); });
    await report.loadReportFonts(rows('Köln'), { branding: { name: 'Example', logoDataUrl: null, logoAspect: null } });
    expect(loaded).not.toHaveBeenCalled();
    await report.loadReportFonts(rows(name.turkish), {});
    expect(loaded).toHaveBeenCalledTimes(1);
  });

  it('a font that does not arrive stops no report: text as before, one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.doMock('./fallbackFontData', () => { throw new Error('chunk is gone'); });
    await report.loadReportFonts(rows(name.polish), {});
    for (let i = 0; i < 3; i++) expect(fonts(report.buildReportPdf(rows(name.polish), opts))).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([['\t', 'a tab'], ['\u0007', 'a control character']])('%j (%s) cuts no text with such a letter', async (sign) => {
    const value = `${name.polish}${sign}42`;
    await report.loadReportFonts(rows(value), {});
    const doc = report.buildReportPdf([], opts);
    doc.setFont('helvetica', 'normal');
    expect(doc.getTextWidth(value)).toBeGreaterThan(doc.getTextWidth(name.polish) + doc.getTextWidth('42') - 0.01);
    const glyphs = (text: string) => {
      const page = report.buildReportPdf([], opts);
      page.text(text, 10, 10);
      const stream = (page.internal as unknown as { pages: string[][] }).pages[1]!.join('\n');
      return [...stream.matchAll(/<([0-9a-f]+)> Tj/gi)].at(-1)![1]!.length / 4;
    };
    expect(glyphs(value)).toBeGreaterThanOrEqual(glyphs(name.polish) + 2);
  });

  it('a damaged font stops no report either', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (await import('./fallbackFont')).setFallbackFont({ regular: 'AAAA', bold: 'AAAA' });
    for (let i = 0; i < 3; i++) expect(bytes(report.buildReportPdf(rows(name.polish), opts))).toMatch(/^%PDF-/);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
