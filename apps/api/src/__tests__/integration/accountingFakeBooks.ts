/**
 * Two small accounting systems at the fetch boundary, for the invoice outbox
 * suite. They keep state, so a test can ask how many invoices the books hold.
 *
 * They are unkind on purpose, in the ways the real ones are:
 *   - a create can be in the books before a search shows it (`lateToShow`);
 *   - a repeated create is recognised for a while only: 24 hours by QuickBooks
 *     (`requestid`), 6 minutes by Xero (`Idempotency-Key`), and Xero refuses the
 *     same key with other content. The answer is the ORIGINAL one;
 *   - other people's invoices can have our number, and a voided invoice keeps its own;
 *   - QuickBooks can be set to ignore the number we send (`customNumbers`);
 *   - both work out the tax themselves (`taxOff`), and prices can include it (`taxInclusive`).
 * `pass` moves the clock of the books.
 */
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const HOUR = 60 * 60 * 1000;
const QUICKBOOKS_REPLAY_MS = 24 * HOUR;
const XERO_REPLAY_MS = 6 * 60 * 1000;

export interface FakeInvoice {
  id: string; number: string | null; customer: string; date: string; currency: string; total: number; tax: number;
  version: number; voided: boolean; reference: string | null; hidden: boolean;
}
/**
 * What the next call to the books does.
 *   down          no service, and nobody knows whether a write landed
 *   lost          the write lands, the answer does not
 *   unclear       reads work; a write fails without a clear answer, and it did not land
 *   throttled, unauthorized, refused   a clear no: nothing was written
 */
type Mode = 'ok' | 'down' | 'lost' | 'unclear' | 'throttled' | 'unauthorized' | 'refused';

export class FakeBooks {
  invoices: FakeInvoice[] = [];
  creates = 0; updates = 0; voids = 0; calls: string[] = [];
  mode: Mode = 'ok';
  /** Loses the answer of the next create that lands. A refused create still answers. */
  loseNextCreate = false;
  /** New invoices are in the books, but no search shows them until `show()`. */
  lateToShow = false;
  /** The books refuse an invoice that comes without a number, for a reason of their own. */
  refuseWithoutNumber = false;
  /** Off: QuickBooks numbers every invoice itself and ignores ours. */
  customNumbers = true;
  /** What the books add to the tax that Breeze sent. */
  taxOff = 0;
  /** The books take the amounts we send as prices with tax in them. */
  taxInclusive = false;
  /** Runs while a create is on the wire: the books have the invoice, Breeze has no answer yet. */
  duringCreate: null | (() => Promise<void>) = null;
  private clock = 0;
  private replays = new Map<string, { at: number; content: string; answer: string }>();
  private next = 1;

  pass(ms: number) { this.clock += ms; }
  show() { this.lateToShow = false; for (const i of this.invoices) i.hidden = false; }
  live() { return this.invoices.filter((i) => !i.voided); }
  /** Somebody works in the books directly. */
  enter(partial: Partial<FakeInvoice>): FakeInvoice {
    const invoice: FakeInvoice = {
      id: `book-${this.next++}`, number: null, customer: 'cust-1', date: '2026-01-15', currency: 'USD', total: 0, tax: 0,
      version: 0, voided: false, reference: null, hidden: false, ...partial,
    };
    this.invoices.push(invoice);
    return invoice;
  }
  /** Lines without tax, and the tax that Breeze worked out, as the books record them. */
  private money(net: number, breezeTax: number): Pick<FakeInvoice, 'total' | 'tax'> {
    const tax = Math.round((breezeTax + this.taxOff) * 100) / 100;
    return { tax, total: Math.round((this.taxInclusive ? net : net + tax) * 100) / 100 };
  }
  private async create(
    key: string | null, windowMs: number, content: string, fresh: () => FakeInvoice | Response, answer: (i: FakeInvoice) => unknown,
  ): Promise<Response> {
    const known = key ? this.replays.get(key) : undefined;
    if (known && this.clock - known.at < windowMs) {
      if (windowMs === XERO_REPLAY_MS && known.content !== content) {
        return json({ Message: `Idempotency Key: ${key} is used with a different request.` }, 400);
      }
      return new Response(known.answer, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const made = fresh();
    if (made instanceof Response) return made;
    made.hidden = this.lateToShow;
    this.creates++;
    const body = JSON.stringify(answer(made));
    if (key) this.replays.set(key, { at: this.clock, content, answer: body });
    await this.duringCreate?.();
    if (this.loseNextCreate) { this.loseNextCreate = false; this.mode = 'down'; throw new TypeError('fetch failed'); }
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${url.pathname}`);
    if (this.mode === 'down' || (this.mode === 'unclear' && method !== 'GET')) return json({ Fault: { Error: [{ code: '10000', Message: 'Service unavailable' }] } }, 503);
    if (this.mode === 'throttled') return json({}, 429, { 'retry-after': '1' });
    if (this.mode === 'unauthorized') return json({ Fault: { Error: [{ code: '3200', Message: 'Authentication failed' }] } }, 401);
    if (this.mode === 'refused' && method !== 'GET') {
      return json({ Fault: { Error: [{ code: '6000', Message: 'A business validation error has occurred' }] }, Message: 'A validation exception occurred' }, 400);
    }
    const answer = url.hostname === 'api.xero.com' ? await this.xero(url, method, init) : await this.quickbooks(url, method, init);
    if (this.mode === 'lost' && method !== 'GET') { this.mode = 'ok'; throw new TypeError('fetch failed'); }
    return answer;
  };

  private qbo(i: FakeInvoice) {
    return {
      Id: i.id, SyncToken: String(i.version), DocNumber: i.number ?? undefined, CustomerRef: { value: i.customer }, TxnDate: i.date,
      CurrencyRef: { value: i.currency }, GlobalTaxCalculation: this.taxInclusive ? 'TaxInclusive' : 'TaxExcluded',
      TotalAmt: i.voided ? 0 : i.total, Balance: i.voided ? 0 : i.total, TxnTaxDetail: { TotalTax: i.voided ? 0 : i.tax },
      ...(i.voided ? { PrivateNote: 'Voided' } : {}),
    };
  }
  private async quickbooks(url: URL, method: string, init: RequestInit): Promise<Response> {
    if (url.pathname.endsWith('/query')) {
      const query = url.searchParams.get('query') ?? '';
      const value = (field: string) => new RegExp(`${field} = '((?:[^'\\\\]|\\\\.)*)'`).exec(query)?.[1];
      const [number, customer, date] = [value('DocNumber'), value('CustomerRef'), value('TxnDate')];
      if (number === undefined && customer === undefined) throw new Error(`The fake does not know this query: ${query}`);
      return json({ QueryResponse: { Invoice: this.invoices.filter((i) => !i.hidden && (number === undefined || i.number === number)
        && (customer === undefined || i.customer === customer) && (date === undefined || i.date === date)).map((i) => this.qbo(i)) } });
    }
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    if (method === 'POST' && url.searchParams.get('operation') === 'void') {
      const target = this.invoices.find((i) => i.id === body.Id);
      if (!target) return json({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }, 400);
      // Strict on purpose: Breeze must not depend on a second void being accepted.
      if (target.voided) return json({ Fault: { Error: [{ code: '6000', Message: 'A business validation error has occurred' }] } }, 400);
      if (body.SyncToken !== String(target.version)) return json({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }, 400);
      target.voided = true; target.version++; this.voids++;
      return json({ Invoice: this.qbo(target) });
    }
    if (method === 'POST' && body.Id) {
      const target = this.invoices.find((i) => i.id === body.Id)!;
      if (body.SyncToken !== String(target.version)) return json({ Fault: { Error: [{ code: '5010', Message: 'Stale Object Error' }] } }, 400);
      target.total = body.Line.reduce((s: number, l: any) => s + l.Amount, 0); target.version++; this.updates++;
      return json({ Invoice: this.qbo(target) });
    }
    if (method === 'POST') {
      return await this.create(url.searchParams.get('requestid'), QUICKBOOKS_REPLAY_MS, String(init.body), () => {
        if (this.refuseWithoutNumber && !body.DocNumber) return json({ Fault: { Error: [{ code: '6000', Message: 'A business validation error has occurred' }] } }, 400);
        const number = this.customNumbers ? body.DocNumber : undefined;
        if (number && this.invoices.some((i) => i.number === number)) {
          return json({ Fault: { Error: [{ code: '6140', Message: 'Duplicate Document Number Error', Detail: 'Duplicate Document Number' }] } }, 400);
        }
        return this.enter({
          number: number ?? `auto-${this.next}`, customer: body.CustomerRef.value, date: body.TxnDate,
          ...this.money(body.Line.reduce((s: number, l: any) => s + l.Amount, 0), body.TxnTaxDetail?.TotalTax ?? 0),
        });
      }, (i) => ({ Invoice: this.qbo(i) }));
    }
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    const found = this.invoices.find((i) => i.id === id);
    return found ? json({ Invoice: this.qbo(found) }) : json({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }, 400);
  }

  private xi(i: FakeInvoice) {
    return {
      InvoiceID: i.id, Type: 'ACCREC', InvoiceNumber: i.number ?? '', Reference: i.reference ?? '', Status: i.voided ? 'VOIDED' : 'AUTHORISED',
      Date: `/Date(${Date.parse(i.date)}+0000)/`, Contact: { ContactID: i.customer }, CurrencyCode: i.currency, SubTotal: i.total - i.tax, TotalTax: i.tax, Total: i.total, AmountPaid: 0, AmountCredited: 0,
      UpdatedDateUTC: `/Date(${1790000000000 + i.version}+0000)/`,
    };
  }
  private async xero(url: URL, method: string, init: RequestInit): Promise<Response> {
    const id = /\/Invoices\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === 'GET') {
      if (id) {
        const found = this.invoices.find((i) => i.id === decodeURIComponent(id));
        return found ? json({ Invoices: [this.xi(found)] }) : json({}, 404);
      }
      const reference = /Reference=="([^"]*)"/.exec(url.searchParams.get('where') ?? '')?.[1];
      const numbers = url.searchParams.get('InvoiceNumbers')?.split(',');
      return json({ Invoices: this.invoices.filter((i) => !i.hidden
        && (reference ? i.reference === reference : !!numbers?.includes(i.number ?? ''))).map((i) => this.xi(i)) });
    }
    const sent = (JSON.parse(String(init.body)) as { Invoices: Array<Record<string, any>> }).Invoices[0]!;
    if (id) {
      const target = this.invoices.find((i) => i.id === decodeURIComponent(id))!;
      if (sent.Status === 'VOIDED') { target.voided = true; this.voids++; } else {
        target.total = sent.LineItems.reduce((s: number, l: any) => s + l.Quantity * l.UnitAmount, 0); this.updates++;
      }
      target.version++;
      return json({ Invoices: [this.xi(target)] });
    }
    return await this.create(new Headers(init.headers).get('Idempotency-Key'), XERO_REPLAY_MS, String(init.body), () => {
      if (this.refuseWithoutNumber && !sent.InvoiceNumber) return json({ Message: 'A validation exception occurred' }, 400);
      if (sent.InvoiceNumber && this.invoices.some((i) => i.number === sent.InvoiceNumber)) {
        return json({ Elements: [{ ValidationErrors: [{ Message: 'Invoice # must be unique.' }] }], Message: 'A validation exception occurred' }, 400);
      }
      return this.enter({
        number: sent.InvoiceNumber ?? `XERO-${this.next}`, customer: sent.Contact.ContactID, reference: sent.Reference ?? null,
        date: sent.Date, currency: sent.CurrencyCode,
        ...this.money(sent.LineItems.reduce((s: number, l: any) => s + l.Quantity * l.UnitAmount, 0), sent.LineItems.reduce((s: number, l: any) => s + (l.TaxAmount ?? 0), 0)),
      });
    }, (i) => ({ Invoices: [this.xi(i)] }));
  }
}
