/**
 * Two small accounting systems at the fetch boundary, for the invoice outbox
 * suite. They keep state, so a test can ask how many invoices the books hold.
 */
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export interface FakeInvoice {
  id: string; number: string | null; customer: string; total: number; tax: number; version: number; voided: boolean; reference: string | null;
}
/** What the next call to the books does. `lost`: the write lands, the answer does not. */
type Mode = 'ok' | 'down' | 'lost';

export class FakeBooks {
  invoices: FakeInvoice[] = [];
  creates = 0; updates = 0; voids = 0; calls: string[] = [];
  mode: Mode = 'ok';
  /** Loses the answer of the next create that lands. A refused create still answers. */
  loseNextCreate = false;
  /** Runs while a create is on the wire: the books have the invoice, Breeze has no answer yet. */
  duringCreate: null | (() => Promise<void>) = null;
  private replay = new Map<string, FakeInvoice>();
  private next = 1;

  /** The provider's replay window for a repeated create (24 h in QuickBooks) is over. */
  forgetReplays() { this.replay.clear(); }
  live() { return this.invoices.filter((i) => !i.voided); }
  /** Somebody works in the books directly. */
  enter(partial: Partial<FakeInvoice>): FakeInvoice {
    const invoice: FakeInvoice = {
      id: `book-${this.next++}`, number: null, customer: 'cust-1', total: 0, tax: 0, version: 0, voided: false, reference: null, ...partial,
    };
    this.invoices.push(invoice);
    return invoice;
  }
  private async create(key: string | null, fresh: () => FakeInvoice | Response): Promise<FakeInvoice | Response> {
    const known = key ? this.replay.get(key) : undefined;
    if (known) return known;
    const made = fresh();
    if (made instanceof Response) return made;
    this.creates++;
    if (key) this.replay.set(key, made);
    await this.duringCreate?.();
    if (this.loseNextCreate) { this.loseNextCreate = false; this.mode = 'down'; throw new TypeError('fetch failed'); }
    return made;
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${url.pathname}`);
    if (this.mode === 'down') return json({ Fault: { Error: [{ code: '10000', Message: 'Service unavailable' }] } }, 503);
    const answer = url.hostname === 'api.xero.com' ? await this.xero(url, method, init) : await this.quickbooks(url, method, init);
    if (this.mode === 'lost' && method !== 'GET') { this.mode = 'ok'; throw new TypeError('fetch failed'); }
    return answer;
  };

  private qbo(i: FakeInvoice) {
    return {
      Id: i.id, SyncToken: String(i.version), DocNumber: i.number ?? undefined, CustomerRef: { value: i.customer },
      TotalAmt: i.voided ? 0 : i.total, Balance: i.voided ? 0 : i.total, TxnTaxDetail: { TotalTax: i.voided ? 0 : i.tax },
      ...(i.voided ? { PrivateNote: 'Voided' } : {}),
    };
  }
  private async quickbooks(url: URL, method: string, init: RequestInit): Promise<Response> {
    if (url.pathname.endsWith('/query')) {
      const number = /DocNumber = '((?:[^'\\]|\\.)*)'/.exec(url.searchParams.get('query') ?? '')?.[1];
      return json({ QueryResponse: { Invoice: this.invoices.filter((i) => number !== undefined && i.number === number).map((i) => this.qbo(i)) } });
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
      const made = await this.create(url.searchParams.get('requestid'), () => {
        if (body.DocNumber && this.invoices.some((i) => i.number === body.DocNumber)) {
          return json({ Fault: { Error: [{ code: '6140', Message: 'Duplicate Document Number Error', Detail: 'Duplicate Document Number' }] } }, 400);
        }
        return this.enter({
          number: body.DocNumber ?? `auto-${this.next}`, customer: body.CustomerRef.value,
          total: body.Line.reduce((s: number, l: any) => s + l.Amount, 0), tax: 0,
        });
      });
      return made instanceof Response ? made : json({ Invoice: this.qbo(made) });
    }
    const id = decodeURIComponent(url.pathname.split('/').pop()!);
    const found = this.invoices.find((i) => i.id === id);
    return found ? json({ Invoice: this.qbo(found) }) : json({ Fault: { Error: [{ code: '610', Message: 'Object Not Found' }] } }, 400);
  }

  private xi(i: FakeInvoice) {
    return {
      InvoiceID: i.id, Type: 'ACCREC', InvoiceNumber: i.number ?? '', Reference: i.reference ?? '', Status: i.voided ? 'VOIDED' : 'AUTHORISED',
      Contact: { ContactID: i.customer }, CurrencyCode: 'USD', SubTotal: i.total - i.tax, TotalTax: i.tax, Total: i.total, AmountPaid: 0, AmountCredited: 0,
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
      return json({ Invoices: this.invoices.filter((i) => (reference ? i.reference === reference : !!numbers?.includes(i.number ?? ''))).map((i) => this.xi(i)) });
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
    const headers = new Headers(init.headers);
    const made = await this.create(headers.get('Idempotency-Key'), () => {
      if (sent.InvoiceNumber && this.live().some((i) => i.number === sent.InvoiceNumber)) {
        return json({ Elements: [{ ValidationErrors: [{ Message: 'Invoice # must be unique.' }] }], Message: 'A validation exception occurred' }, 400);
      }
      return this.enter({
        number: sent.InvoiceNumber ?? `XERO-${this.next}`, customer: sent.Contact.ContactID, reference: sent.Reference ?? null,
        total: sent.LineItems.reduce((s: number, l: any) => s + l.Quantity * l.UnitAmount, 0),
      });
    });
    return made instanceof Response ? made : json({ Invoices: [this.xi(made)] });
  }
}
