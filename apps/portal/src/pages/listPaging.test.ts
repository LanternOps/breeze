import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** What the server half of each list hands to the list (Astro pages are not rendered in unit tests). */
const page = (name: string) => readFileSync(new URL(`./${name}.astro`, import.meta.url), 'utf8');

describe('pages of the paged lists', () => {
  it.each([
    ['invoices/index', 'InvoiceList'],
    ['tickets/index', 'TicketList'],
    ['assets/index', 'AssetList'],
    ['devices/index', 'DevicesPage'],
    ['reports/index', 'ReportRunList'],
  ])('%s loads one page, hands over the real total, and is live in the browser', (name, component) => {
    const source = page(name);
    expect(source).toContain('{ page: 1, limit: PAGE_SIZE }');
    expect(source).toMatch(new RegExp(`<${component}[\\s\\S]*?total=\\{response\\.pagination\\?\\.total\\}[\\s\\S]*?/>`));
    expect(source).toMatch(new RegExp(`<${component}[\\s\\S]*?client:load[\\s\\S]*?/>`));
  });

  it('proposals hand over what the server says about its limit', () => {
    expect(page('quotes/index')).toMatch(/<QuoteList[\s\S]*?pagination=\{response\.pagination\}[\s\S]*?\/>/);
    expect(page('quotes/index')).toMatch(/<QuoteList[\s\S]*?client:load/);
  });
});

describe('agreements page', () => {
  it('reports each list’s failure on its own', () => {
    const source = page('agreements/index');
    expect(source).toContain('pendingError={pending.error}');
    expect(source).toContain('signedError={signed.error}');
  });
});

describe('pages that show the hardware lifecycle plan', () => {
  it.each(['devices/index', 'reports/lifecycle'])('%s: only "not generated" means that there is no plan', (name) => {
    expect(page(name)).toMatch(/esponse\.data && \w+\.code !== 'PORTAL_REPORT_NOT_GENERATED'/);
  });

  it('the Devices tab gets the contact', () => {
    expect(page('devices/index')).toContain('contact: lifecycleResponse.data?.contact ?? null');
  });
});
