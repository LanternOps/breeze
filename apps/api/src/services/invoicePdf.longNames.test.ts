// A name, address, e-mail or tax number that needs more than one line must push
// what follows it down, for the sender (FROM) and the customer (BILL TO) alike.
import PDFDocument from 'pdfkit';
import { describe, expect, it, vi } from 'vitest';
import { renderInvoicePdfBuffer } from './invoicePdf';
import { renderQuotePdf } from './quotePdf';
import { fixtureBranding, goldenLines, makeFixtureInvoice } from '../testUtils/invoiceRenderFixtures';

const TWO_LINES = 'Example Holding for Regional Technical Services and Maintenance';
const UNBROKEN = 'abcdefghijklm'.repeat(10); // 130 letters, no space
const LONG_LINE = 'Building 14, Entrance C, Third Floor, 1200 Exceptionally Long Example Boulevard North';
const LONG_EMAIL = `${'accounts-receivable.'.repeat(3)}northern-districts@billing.example.com`;
const LONG_TAX = 'TAX-0000-1111-2222-3333-4444-5555-6666-7777-8888';

/** What the header draws, as it is drawn: where each text starts and where it ends. */
type Draw = { text: string; x: number; top: number; bottom: number };
async function drawsOf(render: () => Promise<Buffer>): Promise<Draw[]> {
  const draws: Draw[] = [];
  const original = PDFDocument.prototype.text;
  const spy = vi.spyOn(PDFDocument.prototype, 'text').mockImplementation(function (this: PDFKit.PDFDocument, ...args: unknown[]) {
    const result = (original as (...a: unknown[]) => PDFKit.PDFDocument).apply(this, args);
    if (typeof args[1] === 'number') draws.push({ text: String(args[0]), x: args[1], top: args[2] as number, bottom: this.y });
    return result;
  } as never);
  try { await render(); } finally { spy.mockRestore(); }
  return draws;
}
/** The FROM and BILL TO columns: everything between their labels and the line table. */
function columns(draws: Draw[]): Draw[][] {
  const from = draws.findIndex((d) => d.text === 'FROM');
  const block = draws.slice(from, draws.findIndex((d) => d.text === 'DESCRIPTION'));
  return [block.filter((d) => d.x === 50), block.filter((d) => d.x !== 50)];
}
/** How far the worst text of a column reaches into the one below it. */
const overlap = (column: Draw[]) => Math.max(...column.map((d, i) => (i === 0 ? 0 : column[i - 1]!.bottom - d.top)));

const address = (line1: string) => ({ line1, city: 'Springfield', region: 'IL', postalCode: '62704', country: 'US' });
const party = { name: 'Example MSP', address: address('1 Example Way'), phone: '+1 555 0100', email: 'billing@example.com', website: 'https://example.com' };

describe.each(['classic', 'condensed'] as const)('invoice PDF: FROM and BILL TO with long text (%s)', (documentTheme) => {
  it.each([
    ['a name of two lines', { name: TWO_LINES }],
    ['a name of 130 letters without a space', { name: UNBROKEN }],
    ['a long address line', { address: address(LONG_LINE) }],
    ['a long e-mail address', { email: LONG_EMAIL }],
    ['a long tax number', { taxId: LONG_TAX }],
  ])('%s', async (_what, long: { name?: string; address?: unknown; email?: string; taxId?: string }) => {
    const draws = await drawsOf(() => renderInvoicePdfBuffer(makeFixtureInvoice({
      documentTheme,
      sellerSnapshot: { ...party, ...long } as never,
      billToName: long.name ?? 'An hourly client',
      billToAddress: (long.address ?? address('1 Example Way')) as never,
      billToTaxId: long.taxId ?? 'TAX-99',
    }), goldenLines(), { ...fixtureBranding, billToEmailFallback: long.email ?? 'ap@example.com' }));
    const [from, billTo] = columns(draws);
    expect(from!.length).toBeGreaterThan(5);
    expect(billTo!.length).toBeGreaterThan(6);
    expect(overlap(from!)).toBeLessThan(1);
    expect(overlap(billTo!)).toBeLessThan(1);
  });
});

describe('the sender name at the top stays above the rule', () => {
  it.each([['invoice'], ['quote']])('%s', async (kind) => {
    const draw = (partnerName: string) => (kind === 'invoice'
      ? renderInvoicePdfBuffer(makeFixtureInvoice(), goldenLines(), { ...fixtureBranding, partnerName })
      : renderQuotePdf({ id: 'q-1', quoteNumber: 'Q-1' }, [], [], async () => null, { partnerName }));
    for (const name of [UNBROKEN, `${TWO_LINES} ${TWO_LINES}`]) {
      const head = (await drawsOf(() => draw(name))).find((d) => d.text === name)!;
      expect(head.top).toBe(50);
      expect(head.bottom).toBeLessThan(100);
    }
  });
});
