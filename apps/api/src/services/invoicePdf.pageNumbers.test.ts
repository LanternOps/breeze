// Sheets that come apart must still say which invoice they belong to.
import { describe, expect, it } from 'vitest';
import { renderInvoicePdfBuffer } from './invoicePdf';
import { extractPositionedPdfText, fixtureBranding, goldenLines, makeFixtureInvoice, makeFixtureLine, pdfPageCount } from '../testUtils/invoiceRenderFixtures';

const sixtyLines = () => Array.from({ length: 60 }, (_, i) => makeFixtureLine({ name: `Service ${i + 1}`, description: '' }));
const footers = (pdf: Buffer) => extractPositionedPdfText(pdf).filter((f) => f.y > 800).map((f) => f.text);

describe('invoice PDF page footer', () => {
  it('every sheet of a longer invoice carries the sender, the number and the page', async () => {
    const pdf = await renderInvoicePdfBuffer(makeFixtureInvoice(), sixtyLines(), fixtureBranding);
    const count = pdfPageCount(pdf);
    expect(count).toBeGreaterThan(1);
    expect(footers(pdf)).toEqual(Array.from({ length: count }, (_, i) => ['Example MSP', `INV-2026-0042 · Page ${i + 1} of ${count}`]).flat());
  });

  it('a Portuguese invoice says it in Portuguese, a draft with the word its header has', async () => {
    const pdf = await renderInvoicePdfBuffer(makeFixtureInvoice({ documentLocale: 'pt-BR', invoiceNumber: null, status: 'draft' }), sixtyLines(), fixtureBranding);
    expect(footers(pdf)[1]).toMatch(/^Rascunho · Página 1 de \d+$/);
  });

  it('counts the sheets of the device appendix', async () => {
    const appendix = { lines: [{ lineId: 'l', description: 'Service', devices: [{ hostname: 'WS-1', deviceRole: 'workstation', countedAs: 'included' as const }] }], omitted: 0 };
    const pdf = await renderInvoicePdfBuffer(makeFixtureInvoice(), goldenLines(), fixtureBranding, appendix);
    expect(footers(pdf)).toContain('INV-2026-0042 · Page 2 of 2');
  });

  it('an invoice of one sheet has no footer, as before', async () => {
    const pdf = await renderInvoicePdfBuffer(makeFixtureInvoice(), goldenLines(), fixtureBranding);
    expect(pdfPageCount(pdf)).toBe(1);
    expect(footers(pdf)).toEqual([]);
  });
});
